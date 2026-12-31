// A speech engine kept loaded between requests. It reads {"id", ...} lines on stdin, prints {"ready": true}
// once its model is loaded and answers each request in turn with {"id", ...} or {"id", "error"}.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function engineWorker(name, command, args) {
  let worker = null;

  function stop(engine = worker) {
    if (!engine) return;
    if (worker === engine) worker = null;
    try { process.kill(-engine.child.pid, 'SIGKILL'); } catch { /* already gone */ }
  }

  // Returns the running engine, or starts one. `ready` rejects if it does not come up.
  function start(startMs = 60000) {
    if (worker) return worker;
    // Its own process group: the command is a parent of the engine, and a stuck engine must go too.
    const child = spawn(command, args, { detached: true });
    // Requests the engine has not answered, oldest first, each with how long it may take once its turn comes.
    const pending = new Map();
    const current = { child, pending, sequence: 0 };
    let log = '';
    const giveUp = (reason) => {
      log += `\n${reason}`;
      stop(current);
    };
    const startLimit = setTimeout(giveUp, startMs, 'did not start in time');
    current.ready = new Promise((resolve, reject) => {
      const fail = (reason) => {
        clearTimeout(startLimit);
        clearTimeout(current.watchdog);
        if (worker === current) worker = null;
        const error = new Error(`${name} stopped: ${log.trim().split('\n').at(-1) || reason}`);
        reject(error);
        for (const request of pending.values()) request.reject(error);
        pending.clear();
      };
      child.on('error', (error) => fail(error.message));
      child.on('close', (code, signal) => fail(signal || code));
      createInterface({ input: child.stdout }).on('line', (line) => {
        let reply;
        try { reply = JSON.parse(line); } catch { /* A launcher may print before the engine takes stdout. */ }
        if (reply?.ready) { clearTimeout(startLimit); resolve(); }
        const request = pending.get(reply?.id);
        if (!request) return;
        pending.delete(reply.id);
        watch(current);
        if (reply.error) request.reject(new Error(reply.error));
        else request.resolve(reply);
      });
    });
    current.ready.catch(() => {}); // Each request reports it.
    // Replaces an engine that stops answering. A caller giving up says nothing about that: it may still be queued.
    current.stall = () => giveUp('stopped answering');
    child.stderr.on('data', (chunk) => { log = `${log}${chunk}`.slice(-2000); });
    child.stdin.on('error', () => {}); // `close` reports a dead engine.
    // Only the timers above, while something waits, keep the process alive. An idle engine exits when its stdin closes.
    for (const handle of [child, child.stdin, child.stdout, child.stderr]) handle.unref();
    worker = current;
    return current;
  }

  function watch(engine) {
    clearTimeout(engine.watchdog);
    const [next] = engine.pending.values();
    if (next) engine.watchdog = setTimeout(engine.stall, next.stallMs);
  }

  // Sends one request to a ready engine and resolves with its reply.
  function send(engine, request, stallMs) {
    const id = ++engine.sequence;
    return new Promise((resolve, reject) => {
      engine.pending.set(id, { resolve, reject, stallMs });
      if (engine.pending.size === 1) watch(engine);
      engine.child.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
    });
  }

  // A busy engine does not notice its stdin closing, and a restart must not leave it holding the GPU.
  process.on('exit', () => stop());

  return { start, send, stop: () => stop() };
}
