#!/usr/bin/env node
// Runs the RKB adapter pinned to one project and passes MCP traffic only after that same process confirms the scope.
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { isTrustedPath, resolveRkbProject, RKB_SLUG } from '../modules/integrations/rkb-scope.mjs';

const MAX_LINE_BYTES = 64 * 1024;
const VERIFY_TIMEOUT_MS = 10_000;
const PROTOCOL_VERSION = '2025-06-18';
const [slug = '', ...flags] = process.argv.slice(2);
const write = isDeepStrictEqual(flags, ['--allow-write']);
const { CADRE_RKB_MCP_PATH, CADRE_RKB_HOME, CADRE_RKB_SOCKET, CADRE_RKB_PROJECT_MAP_FILE, CADRE_RKB_WORK_DIR } = process.env;
// Set only for a project with a queue. Such a session never opens the store directly.
const queued = CADRE_RKB_SOCKET !== undefined;
let child = null;

function fail() {
  child?.kill('SIGKILL');
  process.stderr.write('RKB adapter did not confirm its project scope\n');
  process.exit(1);
}

/** One bounded line; whatever follows it stays in the stream. */
function readLine(stream) {
  return new Promise((done, reject) => {
    let buffer = Buffer.alloc(0);
    stream.once('end', reject);
    stream.on('data', function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end < 0 && buffer.length <= MAX_LINE_BYTES) return;
      stream.off('data', onData);
      stream.off('end', reject);
      stream.pause();
      if (end < 0 || end > MAX_LINE_BYTES) return reject();
      if (end + 1 < buffer.length) stream.unshift(buffer.subarray(end + 1));
      done(buffer.subarray(0, end).toString('utf8'));
    });
  });
}

if (!RKB_SLUG.test(slug) || (flags.length && !write) || (write && !queued)
  || ![CADRE_RKB_MCP_PATH, CADRE_RKB_PROJECT_MAP_FILE, CADRE_RKB_WORK_DIR, queued ? CADRE_RKB_SOCKET : CADRE_RKB_HOME].every(isTrustedPath)) fail();

// The client's own request id carries the check, so no id is used twice on the adapter's session.
const request = await readLine(process.stdin).then(JSON.parse).catch(fail);
const id = request?.id;
if (request?.jsonrpc !== '2.0' || request.method !== 'initialize' || !(typeof id === 'string' || Number.isSafeInteger(id))) fail();

// Resolved again at every start: the repository must still map to this project, and the project to this socket, or still to none.
const project = await resolveRkbProject(CADRE_RKB_PROJECT_MAP_FILE, CADRE_RKB_WORK_DIR).catch(fail);
if (project.slug !== slug || project.socket !== CADRE_RKB_SOCKET) fail();

// Nothing from the session's environment or cwd reaches the adapter; its stderr may name private paths, so it is dropped.
child = spawn(CADRE_RKB_MCP_PATH, [...(queued ? ['--socket', CADRE_RKB_SOCKET] : []), '--project', slug, ...flags], {
  cwd: '/', env: { PATH: '/usr/bin', HOME: '/nonexistent', ...(queued ? {} : { RKB_HOME: CADRE_RKB_HOME }) }, stdio: ['pipe', 'pipe', 'ignore'],
});
child.on('error', fail);
child.stdin.on('error', () => {});
process.stdout.on('error', () => child.kill());
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { child.kill('SIGKILL'); process.exit(0); });

const timer = setTimeout(fail, VERIFY_TIMEOUT_MS);
child.stdin.write(`${JSON.stringify({
  jsonrpc: '2.0', id, method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'launcher', version: '1' } },
})}\n`);
const confirmation = await readLine(child.stdout).then(JSON.parse).catch(fail);
const result = confirmation?.result;
if (confirmation?.jsonrpc !== '2.0' || confirmation.id !== id || Object.hasOwn(confirmation, 'error')
  || result?.protocolVersion !== PROTOCOL_VERSION
  || !isDeepStrictEqual(result.capabilities?.experimental?.['rkb/project-scope'],
    write ? { version: 2, project: slug, access: 'write' } : { version: 1, project: slug })) fail();
clearTimeout(timer);
child.on('close', (code) => process.exit(code ?? 1));

// The verified version is the only one the adapter speaks, whatever the client offered. No free-form adapter fields pass.
process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {
  protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: write ? 'rkb-write' : 'rkb', version: '1' },
} })}\n`);
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
