// End of turn by how the speech sounds: Pipecat's Smart Turn model (BSD-2-Clause) judges each pause.

export const PAUSE_MS = 500; // Silence after which the model is asked.
const SEND_MS = 700; // Silence after which a turn it calls finished is sent; the gap covers its running time.
const FINISHED = 0.9; // The probability above which it calls the turn finished.

const RATE = 16000;
const N_FFT = 400;
const HOP = 160;
const BINS = N_FFT / 2 + 1;
const MELS = 80;
const WINDOW_SAMPLES = 8 * RATE; // What the model hears: the last 8 seconds.
const FRAMES = WINDOW_SAMPLES / HOP;

// Slaney mel scale: linear to 1 kHz, logarithmic above.
const toMel = (hz) => (hz < 1000 ? (3 * hz) / 200 : 15 + Math.log(hz / 1000) / (Math.log(6.4) / 27));
const toHz = (mel) => (mel < 15 ? (200 * mel) / 3 : 1000 * Math.exp((mel - 15) * (Math.log(6.4) / 27)));
const edges = Array.from({ length: MELS + 2 }, (_, i) => toHz((toMel(RATE / 2) * i) / (MELS + 1)));
const filters = Array.from({ length: MELS }, (_, m) => Float64Array.from({ length: BINS }, (_, bin) => {
  const hz = (bin * RATE) / N_FFT;
  const [low, mid, high] = edges.slice(m, m + 3);
  return Math.max(0, Math.min((hz - low) / (mid - low), (high - hz) / (high - mid))) * (2 / (high - low));
}));
const hann = Float64Array.from({ length: N_FFT }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT));
const cos = Float64Array.from({ length: N_FFT }, (_, i) => Math.cos((2 * Math.PI * i) / N_FFT));
const sin = Float64Array.from({ length: N_FFT }, (_, i) => Math.sin((2 * Math.PI * i) / N_FFT));

// Real input of length N_FFT / stride: split in halves while even, then a plain DFT of the odd rest.
function fft(input, offset = 0, stride = 1) {
  const n = N_FFT / stride;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  if (n % 2) {
    for (let k = 0; k < n; k += 1) {
      for (let j = 0; j < n; j += 1) {
        const angle = ((j * k) % n) * stride;
        re[k] += input[offset + j * stride] * cos[angle];
        im[k] -= input[offset + j * stride] * sin[angle];
      }
    }
    return [re, im];
  }
  const [evenRe, evenIm] = fft(input, offset, stride * 2);
  const [oddRe, oddIm] = fft(input, offset + stride, stride * 2);
  for (let k = 0; k < n; k += 1) {
    const half = k % (n / 2);
    const c = cos[k * stride];
    const s = sin[k * stride];
    re[k] = evenRe[half] + oddRe[half] * c + oddIm[half] * s;
    im[k] = evenIm[half] + oddIm[half] * c - oddRe[half] * s;
  }
  return [re, im];
}

// Whisper's log-mel spectrogram of the last 8 seconds (silence in front when shorter), as the model was trained on it.
export function turnFeatures(samples) {
  const audio = new Float64Array(WINDOW_SAMPLES);
  const tail = samples.subarray(Math.max(0, samples.length - WINDOW_SAMPLES));
  audio.set(tail, WINDOW_SAMPLES - tail.length);
  const mean = audio.reduce((sum, x) => sum + x, 0) / audio.length;
  const scale = Math.sqrt(audio.reduce((sum, x) => sum + (x - mean) ** 2, 0) / audio.length + 1e-7);
  // Frames are centred on their hop, the ends reflected.
  const at = (i) => (audio[i < 0 ? -i : i >= audio.length ? 2 * audio.length - 2 - i : i] - mean) / scale;
  const features = new Float32Array(MELS * FRAMES);
  const frame = new Float64Array(N_FFT);
  let max = -Infinity;
  for (let t = 0; t < FRAMES; t += 1) {
    for (let i = 0; i < N_FFT; i += 1) frame[i] = at(t * HOP - N_FFT / 2 + i) * hann[i];
    const [re, im] = fft(frame);
    for (let m = 0; m < MELS; m += 1) {
      let energy = 0;
      for (let bin = 0; bin < BINS; bin += 1) energy += filters[m][bin] * (re[bin] ** 2 + im[bin] ** 2);
      const value = Math.log10(Math.max(energy, 1e-10));
      features[m * FRAMES + t] = value;
      max = Math.max(max, value);
    }
  }
  return features.map((value) => (Math.max(value, max - 8) + 4) / 4);
}

// Resolves to judge(samples): the probability that the speaker of this 16 kHz audio has finished.
export async function loadTurnModel(ort, model) {
  const session = await ort.InferenceSession.create(model);
  const judge = async (samples) => {
    const input = new ort.Tensor('float32', turnFeatures(samples), [1, MELS, FRAMES]);
    const outputs = await session.run({ input_features: input });
    return outputs[session.outputNames[0]].data[0];
  };
  judge.release = () => session.release();
  return judge;
}

const join = (frames) => {
  const audio = new Float32Array(frames.reduce((length, frame) => length + frame.length, 0));
  frames.reduce((offset, frame) => { audio.set(frame, offset); return offset + frame.length; }, 0);
  return audio;
};

// Gathers the voice detector's frames and speech events into turns. A turn the model calls finished ends after 60% of
// patienceMs of silence (at least sendMs), since the model can be wrong about a pause; any other after patienceMs.
// onEnd gets the whole turn, pauses included.
export function takeTurns({ judge, patienceMs, pauseMs = PAUSE_MS, sendMs = SEND_MS, onEnd, onError }) {
  let lead = []; // The 800 ms before speech.
  let turn = null;
  let silentMs = null; // Since the last speech; null until some speech of the turn has been heard out.
  let speaking = false;
  let finished = false;
  let generation = 0;
  const reset = () => {
    turn = null;
    silentMs = null;
    speaking = false;
    finished = false;
    generation += 1;
  };
  const endIfDue = () => {
    if (!turn || speaking || silentMs === null || silentMs < (finished ? Math.max(sendMs, patienceMs * 0.6) : patienceMs)) return;
    const audio = join(turn);
    reset();
    lead = [];
    onEnd(audio);
  };
  return {
    // Forgets the turn under way, unsent.
    drop() {
      reset();
      lead = [];
    },
    frame(frame) {
      if (!turn) {
        lead.push(frame);
        if (lead.length > 25) lead.shift();
        return;
      }
      turn.push(frame);
      if (silentMs === null) return;
      silentMs += frame.length / 16;
      endIfDue();
    },
    speechStart() {
      turn ||= [...lead];
      speaking = true;
    },
    // The voice detector reports a pause pauseMs after the speech stopped.
    pause() {
      speaking = false;
      finished = false;
      silentMs = pauseMs;
      const asked = generation += 1;
      // The model hears the silence there will be by the time its answer is used.
      judge(join([...turn, new Float32Array((sendMs - pauseMs) * 16)])).then((probability) => {
        if (asked !== generation) return;
        finished = probability > FINISHED;
        endIfDue();
      }).catch(onError);
    },
    // A sound too short to be speech leaves the pause, its verdict and its deadline as they were.
    misfire() {
      speaking = false;
      if (silentMs === null) {
        reset();
        return false;
      }
      endIfDue();
      return turn !== null; // Whether a turn is still waiting.
    },
  };
}
