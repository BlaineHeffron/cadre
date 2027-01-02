import { html } from 'htm/preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../app/api.mjs';
import { addToast } from '../app/state.mjs';
import { transcribeBlob } from './voice-input.mjs';
import { loadTurnModel, PAUSE_MS, takeTurns } from '../lib/voice-turn.mjs';

const VAD_DIST = '/vendor/npm/@ricky0123/vad-web/dist/';
const ORT_DIST = '/vendor/npm/onnxruntime-web/dist/';
const TURN_MODEL = '/models/smart-turn-v3.2-cpu.onnx';
export const PATIENCE_KEY = 'cadre_voice_patience';
export const DEFAULT_PATIENCE_S = 4;

function patienceMs() {
  let seconds;
  try { seconds = Number(localStorage.getItem(PATIENCE_KEY)); } catch { /* storage may be blocked */ }
  return (seconds || DEFAULT_PATIENCE_S) * 1000;
}
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The voice loop: MicVAD and the turn model cut the microphone into turns, which are transcribed and passed to onText in order.
// speak() queues a reply; talking over a reply that is playing drops it. onStatus gets { stage, paused, problem, silent,
// hearing, waiting, transcribing, speaking } changes.
function openVoice({ onText, onStatus, onError }) {
  const context = new AudioContext();
  let mic;
  let judge;
  let turns;
  let stream;
  let closed = false;
  let playing = false;
  let replies = new AbortController();
  let utterances = Promise.resolve();
  let speech = Promise.resolve();
  let quiet = Promise.resolve();
  let endHearing = null;
  let step;
  let watch;
  let frames = 0;
  let soundAt;

  // Another device's clip can hold the server's one transcriber; an utterance waits its turn.
  const transcribe = (blob) => transcribeBlob(blob).catch(async (error) => {
    if (error.statusCode !== 429 || closed) throw error;
    await sleep(1000);
    return transcribe(blob);
  });
  const stopSpeaking = () => {
    if (!playing) return;
    replies.abort();
    replies = new AbortController();
  };
  const fetchPart = async (text, part) => {
    const { audio, parts: total } = await api.post('/audio/speech', { text, part });
    return { total, buffer: await context.decodeAudioData(await (await fetch(audio)).arrayBuffer()) };
  };
  const play = (buffer, signal) => new Promise((resolve) => {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = resolve;
    // Resolved here too: a source stopped while the audio is paused does not end until it resumes.
    signal.addEventListener('abort', () => { source.stop(); resolve(); });
    source.start();
  });
  // Nobody may be looking at the screen, so a reply that cannot be spoken is heard to fail.
  const failureTone = () => {
    const tone = context.createOscillator();
    tone.frequency.value = 220;
    tone.connect(context.destination);
    tone.start();
    tone.stop(context.currentTime + 0.5);
  };
  const speak = (text) => {
    const { signal } = replies;
    speech = speech.then(async () => {
      // A reply that arrives during setup waits: only then is it known whether the audio runs.
      if (!await ready.then(() => true, () => false)) return;
      if (signal.aborted) return; // Stopped while it was queued, so it is never synthesized.
      onStatus({ preparing: true });
      const parts = [fetchPart(text, 0)];
      for (let part = 0; part < parts.length; part += 1) {
        const { buffer, total } = await parts[part];
        // Two parts ahead, so a slow synthesis does not leave a gap.
        while (parts.length < Math.min(total, part + 3)) {
          parts.push(fetchPart(text, parts.length));
          parts.at(-1).catch(() => {}); // Reported when its turn to play comes.
        }
        await quiet;
        if (signal.aborted) return;
        playing = true;
        onStatus({ preparing: false, speaking: true });
        await play(buffer, signal);
        if (signal.aborted) return;
      }
    }).catch((error) => {
      if (signal.aborted) return; // Stopped or ended, so its failure is not news.
      failureTone();
      onError(error);
    }).finally(() => {
      playing = false;
      onStatus({ preparing: false, speaking: false });
    });
  };
  // Replies wait while a turn is open, however often speech resumes within it.
  const setHearing = (hearing) => {
    if (!hearing) {
      endHearing?.();
      endHearing = null;
    } else if (!endHearing) quiet = new Promise((resolve) => { endHearing = resolve; });
    onStatus({ hearing, waiting: false });
  };

  const report = (error) => { if (!closed) onError(error); }; // An ended session's failure is not news.
  const releaseMicrophone = () => stream?.getTracks().forEach((track) => track.stop());
  const send = (samples, utils) => {
    setHearing(false);
    utterances = utterances.then(async () => {
      if (closed) return;
      onStatus({ transcribing: true });
      const text = await transcribe(new Blob([utils.encodeWAV(samples, 1, 16000, 1, 16)], { type: 'audio/wav' }));
      if (text && !closed) await onText(text);
    }).catch(report).finally(() => onStatus({ transcribing: false }));
  };

  // A frozen or silent microphone looks like listening, so say which it is.
  const watchMicrophone = () => {
    soundAt = Date.now();
    let seen = frames;
    let missed = 0; // Looks without a new frame. Counted, so a thread that was only busy does not look like a lost one.
    const look = () => {
      const paused = context.state !== 'running';
      missed = paused || frames !== seen ? 0 : missed + 1;
      seen = frames;
      if (paused) soundAt = Date.now(); // Paused time is not silence.
      const lost = missed > 3;
      // No frames, no end of turn: drop it, so it neither holds replies back nor is sent when frames return.
      if (lost) {
        turns.drop();
        mic.frameProcessor.reset();
        setHearing(false);
      }
      let problem = '';
      if (paused) problem = 'Audio is paused; press Resume';
      else if (lost) problem = 'No audio is arriving from the microphone; unmute or allow it';
      onStatus({ paused, problem, silent: !problem && Date.now() - soundAt > 8000 });
    };
    look();
    watch = setInterval(look, 1000);
  };
  const stage = (name) => { step = name; onStatus({ stage: name }); };

  const ready = (async () => {
    stage('Loading the voice detector, up to a minute');
    await import(`${VAD_DIST}bundle.min.js`); // UMD: sets window.vad
    if (closed) return; // Checked after each load, so an ended voice mode never asks for the microphone.
    const { MicVAD, utils } = window.vad;
    let ort; // The voice detector's runtime, which runs the turn model too.
    mic = await MicVAD.new({
      startOnLoad: false,
      ortConfig: (runtime) => { ort = runtime; ort.env.logLevel = 'error'; },
      model: 'v6',
      baseAssetPath: VAD_DIST,
      onnxWASMBasePath: ORT_DIST,
      audioContext: context,
      // Opened here, because a MicVAD that fails to start keeps the stream it opened.
      getStream: async () => {
        stage('Waiting for the microphone');
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, autoGainControl: true, noiseSuppression: true } });
        if (closed) {
          releaseMicrophone();
          throw new Error('Voice mode ended'); // Nothing more is set up for a late grant.
        }
        stage('Starting audio');
        return stream;
      },
      redemptionMs: PAUSE_MS,
      minSpeechMs: 250,
      onFrameProcessed: (_probs, frame) => {
        frames += 1;
        if (frame.some(Boolean)) soundAt = Date.now();
        turns.frame(frame);
      },
      onSpeechStart: () => { turns.speechStart(); setHearing(true); },
      onSpeechRealStart: stopSpeaking,
      onVADMisfire: () => {
        if (!turns.misfire()) setHearing(false);
        else onStatus({ waiting: true });
      },
      onSpeechEnd: () => { onStatus({ waiting: true }); turns.pause(); },
    });
    if (closed) return;
    stage('Loading the turn model');
    judge = await loadTurnModel(ort, TURN_MODEL);
    if (closed) return;
    turns = takeTurns({ judge, patienceMs: patienceMs(), onEnd: (samples) => send(samples, utils), onError: report });
    await mic.start();
    if (closed) return;
    // A browser may leave this pending, so it is not waited for long. The watch reports that.
    await Promise.race([context.resume().catch(report), sleep(500)]);
    if (!closed) watchMicrophone();
  })().catch((error) => { throw new Error(`${step} failed: ${error?.message ?? String(error)}`); });

  return {
    ready,
    speak,
    stopSpeaking,
    // From a tap, which a browser that paused the audio may require.
    resume: () => context.resume().catch(report),
    close() {
      closed = true;
      clearInterval(watch);
      replies.abort();
      endHearing?.();
      releaseMicrophone();
      // A start still under way finishes first, so its model is released too.
      // MicVAD.destroy() throws before releasing the model of one that never started.
      ready.catch(() => {}).then(() => Promise.all([mic?.destroy().catch(() => mic.model.release()), judge?.release()])).catch(() => {}).finally(() => context.close());
    },
  };
}

export const BUSY = ['working', 'thinking', 'awaiting_response'];
// Follows each spoken message to the session, and so only while voice mode is on.
const VOICE_NOTE = '(Voice mode: answer briefly before using tools; hand long work to subagents or background tasks.)';
const replyKey = (reply) => (reply ? `${reply.timestamp} ${reply.text}` : '');

const writtenAt = (message) => new Date(message?.timestamp ?? 0).getTime();

// How VoiceMode reads a session: the messages in its log after `last`, oldest first; without one, the end of the log.
export const sessionVoice = (apiBase, id) => ({
  loadMessages: async (last) => {
    const page = (before = '') => api.get(`${apiBase}/sessions/${id}/transcript?limit=20${before && `&before=${before}`}`);
    let { messages = [], start } = await page().catch((error) => {
      if (error.code === 'transcript_not_found') return {}; // No log yet, so no messages.
      throw error;
    });
    if (!last) return messages;
    const seen = () => messages.findLastIndex((message) => replyKey(message) === replyKey(last));
    // Back a page at a time to `last`. In a log that replaced its own, older times end the search, so no history is replayed.
    while (seen() < 0 && start > 0 && writtenAt(messages[0]) >= writtenAt(last)) {
      const older = await page(start);
      messages = [...older.messages, ...messages];
      start = older.start;
    }
    return seen() < 0 ? messages.filter((message) => writtenAt(message) > writtenAt(last)) : messages.slice(seen() + 1);
  },
});

// Hands-free conversation with a session while mounted. loadMessages() is sessionVoice's. Each assistant message that
// appears is read out, mid-turn or not; those there at the start are not.
export function VoiceMode({ status, loadMessages, onText, onEnd, onActivity }) {
  const [activity, setActivity] = useState({ starting: true, stage: 'Starting' });
  const [heard, setHeard] = useState('');
  const voice = useRef(null);
  const props = useRef({});
  props.current = { onText, onEnd };

  useEffect(() => {
    const onStatus = (change) => setActivity((current) => ({ ...current, ...change }));
    const onError = (error) => addToast(`Voice mode: ${error?.message ?? String(error)}`, 'error');
    const session = openVoice({
      onStatus,
      onError,
      onText: (text) => { setHeard(text); return props.current.onText(`${text}\n\n${VOICE_NOTE}`); },
    });
    voice.current = session;
    api.post('/audio/speech', { warm: true }).catch(() => {}); // A reply reports its own failure.
    session.ready.then(() => onStatus({ starting: false }), (error) => {
      if (voice.current !== session) return; // Ended already; a newer start may be running.
      onError(error);
      props.current.onEnd();
    });
    // Hands-free means nobody taps the phone to keep it awake.
    const awake = navigator.wakeLock?.request('screen').catch(() => null);
    // The session log, not the pushed status, says what is new: it has each message as soon as the session writes it.
    (async () => {
      let last; // The newest message read. Unset until the log is read once: a failed read must not make old ones look new.
      for (; voice.current === session; await sleep(1000)) {
        try {
          const messages = await loadMessages(last);
          if (voice.current !== session) return;
          if (last) for (const { role, text } of messages) if (role === 'assistant') session.speak(text);
          last = messages.at(-1) ?? last ?? {}; // {} is before everything.
        } catch { /* A failed read: the next look retries. */ }
      }
    })();
    return () => {
      voice.current = null;
      session.close();
      awake?.then((lock) => lock?.release());
    };
  }, []);

  useEffect(() => { onActivity?.(activity); }, [activity]);

  useEffect(() => {
    if (status === 'blocked') voice.current.speak('The session needs your answer on screen.');
  }, [status]);

  // The first start downloads and compiles about 22 MB of models, most of a minute on a phone.
  const active = activity.waiting ? 'Waiting for you to finish…'
    : activity.hearing ? 'Hearing you…'
      : activity.speaking ? 'Speaking — talk to interrupt'
        : activity.preparing ? 'Preparing speech…'
          : activity.transcribing ? 'Transcribing…'
            : status === 'blocked' ? 'Needs your answer'
              : BUSY.includes(status) ? 'Working — still listening' : '';
  // Silence is expected while a turn or reply is under way, so only an idle session reports it.
  // Paused audio plays and hears nothing, so no stage is under way.
  const label = activity.starting ? `${activity.stage}…`
    : [activity.paused ? '' : active, activity.problem].filter(Boolean).join(' · ')
      || (activity.silent ? 'The microphone is silent; check that it is not muted or blocked' : 'Listening');
  return html`
    <div class="control-row voice-mode">
      <span class="voice-mode-status" role="status">${label}</span>
      <span class="voice-mode-heard">${activity.speaking ? '' : heard}</span>
      ${activity.speaking && !activity.paused ? html`<button type="button" class="ctrl-btn ctrl-default" aria-label="Stop speaking" onclick=${() => voice.current.stopSpeaking()}>Stop</button>` : null}
      ${activity.paused ? html`<button type="button" class="ctrl-btn ctrl-default" onclick=${() => voice.current.resume()}>Resume</button>` : null}
      <button type="button" class="ctrl-btn ctrl-default" onclick=${onEnd}>End voice</button>
    </div>
  `;
}
