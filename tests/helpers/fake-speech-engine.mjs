// Stands in for `uv run --script scripts/kokoro-tts.py`: the same stdin/stdout protocol, speaking a recording.
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Puts a fake `uv` into `dir` (add it to PATH). Like the engine it takes requests in turn. Text containing
// "unspeakable" fails, "slow" takes 800 ms, and "unanswered" wedges the process, whose id goes to `dir`/wedged.
export async function fakeSpeechEngine(dir, recording) {
  const log = join(dir, 'spoken');
  await writeFile(log, '');
  await writeFile(join(dir, 'uv'), `#!${process.execPath}
const { appendFileSync, writeFileSync } = require('node:fs');
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const { execFileSync } = require('node:child_process');
const reply = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
if (process.argv.includes('--version')) process.exit(0);
reply({ ready: true });
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, text, voice, out } = JSON.parse(line);
  if (text.includes('unanswered')) { writeFileSync(${JSON.stringify(join(dir, 'wedged'))}, String(process.pid)); return block(600000); }
  if (text.includes('slow')) block(800);
  if (text.includes('unspeakable')) return reply({ id, error: 'no phonemes' });
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ text, voice }) + '\\n');
  try {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', ${JSON.stringify(recording)}, out], { stdio: 'ignore' });
    reply({ id });
  } catch (error) { reply({ id, error: error.message }); } // The caller may be gone, and its directory with it.
});
`);
  await chmod(join(dir, 'uv'), 0o755);
  // The requests it answered, oldest first.
  return async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
