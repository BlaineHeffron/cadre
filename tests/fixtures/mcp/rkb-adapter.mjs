// Synthetic RKB adapter. RKB_HOME/<project>.txt is a project's store; RKB_HOME/mode picks a faulty handshake.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const home = process.env.RKB_HOME;
const mode = existsSync(join(home, 'mode')) ? readFileSync(join(home, 'mode'), 'utf8') : '';
const project = process.argv[2] === '--project' ? process.argv[3] : '';
const envelope = { 'no-jsonrpc': { jsonrpc: undefined }, 'old-jsonrpc': { jsonrpc: '1.0' }, 'false-error': { error: false } }[mode];
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value, ...envelope })}\n`);
process.stderr.write(`PRIVATE-STDERR ${home}\n`);
// A missing project, or a store that cannot be opened read-only, ends core before any stdout.
if (mode === 'unopenable-store' || !existsSync(join(home, `${project}.txt`))) process.exit(3);

const scope = {
  legacy: undefined,
  mismatch: { version: 1, project: 'other' },
  version: { version: 2, project },
  extra: { version: 1, project, all: true },
}[mode];
let initialized = false;
const ids = new Set();
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  appendFileSync(join(home, 'received'), `${JSON.stringify(id)} ${method}\n`);
  // As strict as JSON-RPC allows: a request id is never used twice.
  if (id !== undefined && ids.has(id)) process.exit(4);
  ids.add(id);
  if (method === 'initialize') {
    if (mode === 'silent') return;
    if (mode === 'garbage') { process.stdout.write('PRIVATE-STDOUT not json\n'); return; }
    if (mode === 'huge') { process.stdout.write('x'.repeat(200_000)); return; }
    if (mode === 'error') { send({ id, error: { code: -32000, message: `PRIVATE-ERROR ${home}` } }); return; }
    send({ id: mode === 'id' ? 7 : mode === 'id-type' ? (typeof id === 'string' ? Number(id) : String(id)) : id, result: {
      protocolVersion: mode === 'protocol' ? '2025-03-26' : '2025-06-18',
      capabilities: { tools: {}, experimental: { 'rkb/project-scope': Object.hasOwn({ legacy: 1, mismatch: 1, version: 1, extra: 1 }, mode) ? scope : { version: 1, project } } },
      serverInfo: { name: 'synthetic', version: '1' },
      instructions: 'PRIVATE-INSTRUCTIONS',
    } });
    if (mode === 'exit-after-confirm') process.stdout.write('', () => process.exit(0));
  } else if (method === 'notifications/initialized') initialized = true;
  else if (method === 'tools/list') {
    send({ id, result: { tools: [{ name: 'rkb_show', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] } });
  } else if (method === 'tools/call') {
    send({ id, result: { content: [{ type: 'text', text: JSON.stringify({
      initialized, argv: process.argv.slice(2), env: Object.keys(process.env).sort(), cwd: process.cwd(),
      note: readFileSync(join(home, `${project}.txt`), 'utf8'),
    }) }] } });
  }
});
