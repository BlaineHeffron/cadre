// Synthetic RKB adapter. RKB_HOME/<project>.txt is a project's store; RKB_HOME/mode picks a faulty handshake.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const home = process.env.RKB_HOME;
const mode = existsSync(join(home, 'mode')) ? readFileSync(join(home, 'mode'), 'utf8') : '';
const project = process.argv[2] === '--project' ? process.argv[3] : '';
const write = process.argv[4] === '--allow-write';
appendFileSync(join(home, 'started'), `${JSON.stringify(process.argv.slice(2))}\n`);
const envelope = { 'no-jsonrpc': { jsonrpc: undefined }, 'old-jsonrpc': { jsonrpc: '1.0' }, 'false-error': { error: false } }[mode];
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value, ...envelope })}\n`);
process.stderr.write(`PRIVATE-STDERR ${home}\n`);
// A missing project, or a store that cannot be opened read-only, ends core before any stdout.
if (mode === 'unopenable-store' || !existsSync(join(home, `${project}.txt`))) process.exit(3);

const readScope = { version: 1, project };
const writeScope = { version: 2, project, access: 'write' };
const confirmed = write ? writeScope : readScope;
const faultyScopes = {
  legacy: undefined,
  mismatch: { ...confirmed, project: 'other' },
  version: { ...confirmed, version: confirmed.version + 1 },
  extra: { ...confirmed, all: true },
  'other-access': write ? readScope : writeScope,
  'no-access': { version: 2, project },
  'read-access': { version: 2, project, access: 'read' },
};
let initialized = false;
const ids = new Set();
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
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
      capabilities: { tools: {}, experimental: { 'rkb/project-scope': Object.hasOwn(faultyScopes, mode) ? faultyScopes[mode] : confirmed } },
      serverInfo: { name: 'synthetic', version: '1' },
      instructions: 'PRIVATE-INSTRUCTIONS',
    } });
    if (mode === 'exit-after-confirm') process.stdout.write('', () => process.exit(0));
  } else if (method === 'notifications/initialized') initialized = true;
  else if (method === 'tools/list') {
    send({ id, result: { tools: [
      ...['rkb_projects', 'rkb_search', 'rkb_list', 'rkb_show', 'rkb_links'].map((name) => ({ name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, openWorldHint: false } })),
      ...(write ? [{ name: 'rkb_write', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } }] : [])] } });
  } else if (method === 'tools/call' && params.name === 'rkb_write') {
    if (!write) { send({ id, error: { code: -32602, message: 'Unknown tool' } }); return; }
    const { request_id: requestId, record, ...rest } = params.arguments;
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(requestId) || record?.kind !== 'note' || !record.title || !record.text || Object.hasOwn(record, 'project') || Object.keys(rest).length) { send({ id, error: { code: -32602, message: 'Invalid arguments' } }); return; }
    const uid = createHash('md5').update(requestId).digest('hex');
    // A reused request id fails here, so each intended write needs its own.
    writeFileSync(join(home, `${project}-${uid}.json`), JSON.stringify({ uid, revision: 1, ...record }), { flag: 'wx' });
    appendFileSync(join(home, `${project}.txt`), record.text);
    send({ id, result: { content: [{ type: 'text', text: JSON.stringify([{ uid, revision: 1 }]) }] } });
  } else if (method === 'tools/call' && params.arguments.uid) {
    send({ id, result: { content: [{ type: 'text', text: readFileSync(join(home, `${project}-${params.arguments.uid}.json`), 'utf8') }] } });
  } else if (method === 'tools/call') {
    send({ id, result: { content: [{ type: 'text', text: JSON.stringify({
      initialized, argv: process.argv.slice(2), env: Object.keys(process.env).sort(), cwd: process.cwd(),
      note: readFileSync(join(home, `${project}.txt`), 'utf8'),
    }) }] } });
  }
});
