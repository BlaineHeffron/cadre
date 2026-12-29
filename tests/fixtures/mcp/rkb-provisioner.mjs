// Synthetic RKB setup helper. <root>/provisioner-mode picks a fault; <root>/provisioned records each run.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [root, ...argv] = process.argv.slice(2);
const mode = existsSync(join(root, 'provisioner-mode')) ? readFileSync(join(root, 'provisioner-mode'), 'utf8') : '';
appendFileSync(join(root, 'provisioned'), `${JSON.stringify({ argv, env: process.env, cwd: process.cwd(), stdin: readFileSync(0, 'utf8') })}\n`);
process.stdout.write(`PRIVATE-STDOUT ${root}\n`);
process.stderr.write(`PRIVATE-STDERR ${root}\n`);
if (mode === 'fail') process.exit(3);
if (mode === 'hang') await new Promise((done) => setTimeout(done, 60_000));
if (mode === 'nothing') process.exit(0);

const [, mapFile, , checkout] = argv;
const home = join(root, 'private-store');
const socket = join(home, 'queue.sock');
const lock = join(root, 'provisioner-lock');
for (;;) {
  try { mkdirSync(lock); break; } catch { await new Promise((done) => setTimeout(done, 10)); }
}
const map = JSON.parse(readFileSync(mapFile, 'utf8'));
const mapped = Object.values(map.projects).some((entry) => (entry.checkouts || entry).includes(checkout));
if (!mapped) {
  const slug = `new-${Object.keys(map.projects).length}`;
  map.projects[slug] = mode === 'direct' ? [checkout] : { checkouts: [checkout], socket };
  writeFileSync(join(home, `${slug}.txt`), `${slug}-note`);
  const access = existsSync(socket) ? JSON.parse(readFileSync(socket, 'utf8')) : {};
  writeFileSync(socket, JSON.stringify({ ...access, ...(mode === 'held' ? {} : { [slug]: mode === 'read' ? 'read' : 'write' }) }));
  writeFileSync(`${mapFile}.new`, JSON.stringify(map), { mode: 0o600 });
  renameSync(`${mapFile}.new`, mapFile);
}
rmdirSync(lock);
if (mode === 'map-then-fail') process.exit(3);
if (mode === 'map-then-hang') await new Promise((done) => setTimeout(done, 60_000));
