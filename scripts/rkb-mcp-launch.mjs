#!/usr/bin/env node
// Runs the RKB adapter pinned to one project and passes MCP traffic only after that same process confirms the scope.
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { RKB_SLUG } from '../modules/integrations/rkb-scope.mjs';

const MAX_LINE_BYTES = 64 * 1024;
const VERIFY_TIMEOUT_MS = 10_000;
const PROTOCOL_VERSION = '2025-06-18';
const slug = process.argv[2] || '';
const { CADRE_RKB_MCP_PATH, CADRE_RKB_HOME } = process.env;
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

if (!RKB_SLUG.test(slug) || !CADRE_RKB_MCP_PATH || !CADRE_RKB_HOME) fail();
// Nothing from the session's environment or cwd reaches the adapter; its stderr may name private paths, so it is dropped.
child = spawn(CADRE_RKB_MCP_PATH, ['--project', slug], {
  cwd: '/',
  env: { PATH: '/usr/bin', HOME: '/nonexistent', RKB_HOME: CADRE_RKB_HOME }, stdio: ['pipe', 'pipe', 'ignore'],
});
child.on('error', fail);
child.stdin.on('error', () => {});
process.stdout.on('error', () => child.kill());
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { child.kill('SIGKILL'); process.exit(0); });

const timer = setTimeout(fail, VERIFY_TIMEOUT_MS);
child.stdin.write(`${JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'launcher', version: '1' } },
})}\n`);
const confirmation = await readLine(child.stdout).then(JSON.parse).catch(fail);
const { jsonrpc, id, result } = confirmation || {};
if (jsonrpc !== '2.0' || id !== 1 || Object.hasOwn(confirmation, 'error') || result?.protocolVersion !== PROTOCOL_VERSION
  || !isDeepStrictEqual(result.capabilities?.experimental?.['rkb/project-scope'], { version: 1, project: slug })) fail();
clearTimeout(timer);
child.on('close', (code) => process.exit(code ?? 1));

// The adapter is already initialized, so Cadre answers the client's own initialize, without the adapter's free-form fields.
const request = await readLine(process.stdin).then(JSON.parse).catch(() => null);
if (request?.method !== 'initialize') fail();
process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
  protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'rkb', version: '1' },
} })}\n`);
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
