// Stands in for `uv run --script scripts/kokoro-tts.py`: the same stdin/stdout protocol, speaking a recording.
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Puts a fake `uv` into `dir` (add it to PATH). Text containing "unspeakable" fails and "unanswered" gets no reply.
export async function fakeSpeechEngine(dir, recording) {
  const log = join(dir, 'spoken');
  await writeFile(log, '');
  await writeFile(join(dir, 'uv'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const reply = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
if (process.argv.includes('--version')) process.exit(0);
reply({ ready: true });
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, text, voice, out } = JSON.parse(line);
  if (text.includes('unanswered')) return;
  if (text.includes('unspeakable')) return reply({ id, error: 'no phonemes' });
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ text, voice }) + '\\n');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', ${JSON.stringify(recording)}, out]);
  reply({ id });
});
`);
  await chmod(join(dir, 'uv'), 0o755);
  // The requests it answered, oldest first.
  return async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
