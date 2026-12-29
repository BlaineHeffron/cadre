import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { config } from '../config.mjs';
import { buildInProcessAgentBusMcpServer, buildInProcessFastifyRequest } from '../modules/agent-bus/in-process-mcp.mjs';
import { AGENT_BUS_AGENT_TOOL_SCOPES, AgentBusCredentialStore } from '../modules/agent-bus/mcp-auth.mjs';
import { startAgentBusMcpHttpServer } from '../modules/agent-bus/mcp-http.mjs';
import { agentInterfacePlugin, buildAgentSessionIdempotencyStore } from '../modules/agent/interface.mjs';
import { resolveMcpCapabilities } from '../modules/integrations/mcp-capability-resolver.mjs';
import { ensureRkbProject, prepareMcpCapabilityLaunch } from '../modules/integrations/mcp-launch-preflight.mjs';
import { buildMcpCapabilityCatalog } from '../modules/integrations/mcp-server-catalog.mjs';
import { authPlugin, buildInternalBypassHeaders } from '../modules/platform/auth.mjs';
import { buildMonitorMcpServer } from '../modules/platform/monitor-mcp.mjs';
import { createRkbFixture, git } from './helpers/rkb-fixture.mjs';

const TOOL = 'ensure_rkb_project';
const memory = () => { let saved = null; return { mode: 'memory', load: async () => saved, save: async (next) => { saved = structuredClone(next); }, close: async () => {} }; };
const DESKTOP = { XDG_CONFIG_HOME: '/x/config', XDG_DATA_HOME: '/x/data', XDG_RUNTIME_DIR: '/x/run', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x/bus' };
let fixture; let app; let http; let credentials; let restore;

beforeEach(async () => {
  fixture = await createRkbFixture();
  await fixture.map({});
  const previous = { rkb: config.rkb, auth: { ...config.auth }, env: Object.fromEntries([...Object.keys(DESKTOP), 'CADRE_STATE_DIR', 'PRIVATE_TOKEN'].map((key) => [key, process.env[key]])) };
  restore = () => {
    config.rkb = previous.rkb;
    Object.assign(config.auth, previous.auth);
    for (const [key, value] of Object.entries(previous.env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  };
  config.rkb = fixture.rkb;
  Object.assign(config.auth, { token: 'setup-token', internalBypassToken: 'setup-bypass' });
  Object.assign(process.env, DESKTOP, { CADRE_STATE_DIR: join(fixture.root, 'state'), PRIVATE_TOKEN: 'PRIVATE' });
  credentials = new AgentBusCredentialStore({ mode: 'issue_only', store: memory() });
  app = Fastify();
  await app.register(authPlugin, { token: 'setup-token', internalBypassToken: 'setup-bypass' });
  await app.register(agentInterfacePlugin, { idempotencyStore: buildAgentSessionIdempotencyStore({ stateStore: memory() }) });
  const requestImpl = buildInProcessFastifyRequest({ app, buildHeaders: () => buildInternalBypassHeaders({ authToken: 'setup-token', bypassToken: 'setup-bypass' }) });
  http = startAgentBusMcpHttpServer({ port: 0, credentialStore: credentials, log: { info() {}, error() {} },
    serverFactory: buildInProcessAgentBusMcpServer({ requestImpl, monitorMcp: buildMonitorMcpServer({ requestImpl }), credentialStore: credentials }) });
  await once(http, 'listening');
});
afterEach(async () => {
  await new Promise((done) => http.close(done));
  await app.close();
  restore();
  await fixture.cleanup();
});

async function rpc(token, method, params = {}) {
  const response = await fetch(`http://127.0.0.1:${http.address().port}/mcp`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  assert.equal(response.status, 200);
  return response.json();
}
let agents = 0;
const agent = async (options = {}) => (await credentials.issue({ principal: { type: 'agent', kind: 'codex', sessionId: `setup-${agents += 1}` },
  attemptGeneration: 1, toolScopes: AGENT_BUS_AGENT_TOOL_SCOPES, ...options })).token;
const tools = async (token) => (await rpc(token, 'tools/list')).result.tools;
/** The tool's status, or its error code. Neither ever carries a path, a slug or helper output. */
async function ensure(workDir, token, extra = {}) {
  const { result, error } = await rpc(token ?? await agent(), 'tools/call', { name: TOOL, arguments: { workDir, ...extra } });
  assert.doesNotMatch(JSON.stringify({ result, error }), /PRIVATE|private-store|projects\.json|cadre-rkb-|new-\d|alpha|beta/);
  return error ? error.data.reason || error.data.code : result.structuredContent;
}
const READY = { status: 'ready' };
const MAPPED = { status: 'already_mapped' };
const runs = () => fixture.provisioned();
const mode = (value) => writeFile(join(fixture.root, 'provisioner-mode'), value);
const projects = async () => JSON.parse(await readFile(fixture.rkb.projectMapFile, 'utf8')).projects;
const launch = (workDir, request) => {
  const sourceConfig = { agentBusMcpHttp: config.agentBusMcpHttp, researchWorkbench: {}, rkb: fixture.rkb };
  const resolved = resolveMcpCapabilities({ request, runtime: 'claude', provider: 'claude', catalog: buildMcpCapabilityCatalog({ sourceConfig }) });
  return prepareMcpCapabilityLaunch({ resolved, backendType: 'claude', sessionId: 'later', workDir, sourceConfig, stdioEnv: {}, credentialStore: credentials });
};
const policy = (...projectRoots) => ({ version: 1, policyId: 'p', scheduleId: 's', repository: 'o/r', projectRoots });

describe(TOOL, () => {
  it('sets up an unmapped repository from a linked worktree subdirectory, for later sessions that select RKB', async () => {
    const [main, other] = [await fixture.repo('one'), await fixture.repo('two')];
    const linked = join(fixture.root, 'linked');
    await git(main, 'worktree', 'add', '-q', linked);
    await mkdir(join(linked, 'src'));
    const token = await agent();
    const { inputSchema } = (await tools(token)).find(({ name }) => name === TOOL);
    assert.deepEqual([Object.keys(inputSchema.properties), inputSchema.required, inputSchema.additionalProperties], [['workDir'], ['workDir'], false]);
    await assert.rejects(launch(linked, { mcpServers: { add: ['rkb-write'] } }), { code: 'rkb_project_unmapped', message: /call ensure_rkb_project/ });
    assert.deepEqual(await runs(), [], 'a launch never sets up a project');

    assert.deepEqual(await ensure(join(linked, 'src'), token), READY);
    const [run] = await runs();
    assert.deepEqual(run.argv, ['--map', fixture.rkb.projectMapFile, '--checkout', main]);
    for (const key of ['PWD', 'OLDPWD', 'SHLVL', '_']) delete run.env[key]; // From the fixture's sh wrapper.
    assert.deepEqual(run.env, { PATH: '/usr/bin:/bin', HOME: homedir(), LANG: 'C.UTF-8', ...DESKTOP });
    assert.deepEqual([run.cwd, run.stdin], ['/', '']);

    for (const dir of [main, linked]) assert.deepEqual(await ensure(dir, token), MAPPED);
    assert.equal((await runs()).length, 1);
    for (const id of ['rkb', 'rkb-write']) assert.equal((await launch(linked, { mcpServers: { add: [id] } })).preflight[id].state, 'ready');
    assert.deepEqual((await launch(main, {})).preflight, {}, 'access stays opt-in');
    await assert.rejects(launch(other, { mcpServers: { add: ['rkb'] } }), { code: 'rkb_project_unmapped' });
  });

  it('leaves a mapped repository alone, whatever the state of its project', async () => {
    const [queued, direct] = [await fixture.repo('one'), await fixture.repo('two')];
    await fixture.map({ alpha: { checkouts: [queued], socket: fixture.socket }, beta: [direct] });
    const before = await readFile(fixture.rkb.projectMapFile, 'utf8');
    const grants = () => readFile(fixture.socket, 'utf8').catch(() => null);
    for (const access of [{ alpha: 'write' }, { alpha: 'read' }, {}, null]) {
      if (access) await fixture.serve(access); else await rm(fixture.socket);
      for (const dir of [queued, direct]) assert.deepEqual(await ensure(dir), MAPPED);
      assert.equal(await grants(), access && JSON.stringify(access), 'no new grant');
    }
    fixture.rkb.provisionerPath = '';
    assert.deepEqual(await ensure(queued), MAPPED);
    assert.deepEqual([await runs(), await readFile(fixture.rkb.projectMapFile, 'utf8')], [[], before]);
  });

  it('refuses anything but a real main checkout or registered worktree, other input, and a bad map', async () => {
    const main = await fixture.repo('one');
    const linked = join(fixture.root, 'linked');
    await git(main, 'worktree', 'add', '-q', linked);
    const dirs = Object.fromEntries(await Promise.all(['plain', 'empty', 'malformed', 'pointer', 'symlinked', 'shared', 'copied'].map(async (name) => {
      const dir = join(fixture.root, name);
      if (name === 'copied') await cp(linked, dir, { recursive: true }); else await mkdir(dir);
      return [name, dir];
    })));
    await mkdir(join(dirs.empty, '.git'));
    await writeFile(join(dirs.malformed, '.git'), 'not a pointer\n');
    await writeFile(join(dirs.pointer, '.git'), `gitdir: ${join(main, '.git')}\n`);
    await symlink(join(main, '.git'), join(dirs.symlinked, '.git'));
    await cp(join(main, '.git'), join(dirs.shared, '.git'), { recursive: true });
    await writeFile(join(dirs.shared, '.git', 'commondir'), join(main, '.git'));
    const file = join(main, 'file');
    await writeFile(file, '');
    for (const dir of [...Object.values(dirs), file, join(fixture.root, 'gone')]) assert.equal(await ensure(dir), 'rkb_repository_invalid', dir);
    for (const name of ['objects', 'refs']) await mkdir(join(dirs.empty, '.git', name));
    for (const head of ['', 'PRIVATE\n', 'ref: elsewhere\n']) {
      await writeFile(join(dirs.empty, '.git', 'HEAD'), head);
      assert.equal(await ensure(dirs.empty), 'rkb_repository_invalid', head);
    }
    await rm(join(main, '.git', 'worktrees', 'linked', 'HEAD'));
    assert.equal(await ensure(linked), 'rkb_repository_invalid', 'a registered worktree without its own HEAD');
    for (const dir of ['one', '', '~/one', ` ${main}`]) assert.equal(await ensure(dir), 'rkb_workdir_invalid', dir);
    for (const extra of [{ slug: 'alpha' }, { project: 'alpha' }, { access: 'write' }, { socket: '/s' }, { map: '/m' }]) {
      assert.equal(await ensure(main, undefined, extra), 'mcp_invalid_arguments');
    }
    for (const value of [undefined, 1, [main]]) assert.equal(await ensure(value), 'mcp_invalid_arguments');

    await fixture.map({ alpha: [main], beta: [main] });
    assert.equal(await ensure(main), 'rkb_project_map_invalid');
    await fixture.map({});
    await chmod(fixture.rkb.projectMapFile, 0o644);
    assert.equal(await ensure(main), 'rkb_project_map_invalid');
    await rm(fixture.rkb.projectMapFile);
    assert.equal(await ensure(main), 'rkb_project_map_invalid');
    assert.deepEqual(await runs(), []);
  });

  it('is only for credentials that grant it, within a coordinator\'s project roots', async () => {
    const main = await fixture.repo('one');
    const linked = join(fixture.root, 'trees', 'linked');
    await git(main, 'worktree', 'add', '-q', linked);
    const restricted = await agent({ toolScopes: AGENT_BUS_AGENT_TOOL_SCOPES.filter((name) => name !== TOOL) });
    for (const [token, reason] of [[restricted, 'scope_missing'], ['', 'child_session_credential_required']]) {
      assert.equal((await tools(token)).some(({ name }) => name === TOOL), false);
      assert.equal(await ensure(main, token), reason);
    }
    const body = { method: 'POST', url: '/api/agents/rkb-project', payload: { workDir: main } };
    assert.equal((await app.inject(body)).statusCode, 401);

    const outside = await agent({ coordinatorPolicy: policy(join(fixture.root, 'trees')) });
    assert.equal(await ensure(main, outside), 'coordinator_cross_project_denied');
    assert.equal(await ensure(linked, outside), 'coordinator_cross_project_denied', 'the main checkout is what gets mapped');

    // The policy check trims: it would approve "one" for a request that names, or belongs to, the other repository "one ".
    const spaced = await fixture.repo('one ');
    const spacedTree = join(fixture.root, 'trees', 'spaced');
    await git(spaced, 'worktree', 'add', '-q', spacedTree);
    const trimmed = await agent({ coordinatorPolicy: policy(main, join(fixture.root, 'trees')) });
    for (const dir of [spaced, spacedTree]) assert.equal(await ensure(dir, trimmed), 'mcp_forbidden', dir);
    assert.deepEqual(await runs(), []);
    assert.deepEqual(await ensure(linked, await agent({ coordinatorPolicy: policy(fixture.root) })), READY);
  });

  it('never reports ready when setup is off, fails, hangs or does not give working access', async () => {
    const main = await fixture.repo('one');
    const { provisionerPath } = fixture.rkb;
    for (const path of ['', 'rkb-setup']) {
      fixture.rkb.provisionerPath = path;
      assert.equal(await ensure(main), 'rkb_setup_disabled');
    }
    fixture.rkb.provisionerPath = join(fixture.root, 'gone');
    assert.equal(await ensure(main), 'rkb_setup_failed');
    fixture.rkb.provisionerPath = provisionerPath;
    assert.deepEqual(await runs(), []);
    await mode('fail');
    assert.equal(await ensure(main), 'rkb_setup_failed');
    await mode('hang');
    await assert.rejects(ensureRkbProject(main, { timeoutMs: 1000 }), { code: 'rkb_setup_failed' });
    assert.equal((await runs()).length, 2);
    for (const fault of ['nothing', 'held', 'read', 'direct']) {
      await mode(fault);
      await fixture.map({});
      assert.equal(await ensure(main), 'rkb_setup_unverified', fault);
    }
  });

  it('does not set up a second project when the helper failed or hung after mapping', async () => {
    for (const [index, fault] of ['map-then-fail', 'map-then-hang'].entries()) {
      const main = await fixture.repo(fault);
      await mode(fault);
      await assert.rejects(ensureRkbProject(main, { timeoutMs: 2000 }), { code: 'rkb_setup_failed' });
      assert.deepEqual(await ensure(main), MAPPED);
      assert.deepEqual([(await runs()).length, Object.keys(await projects()).length], [index + 1, index + 1]);
    }
  });

  it('gives concurrent callers of one repository one project, and other repositories their own', async () => {
    const [one, two] = [await fixture.repo('one'), await fixture.repo('two')];
    const linked = join(fixture.root, 'linked');
    await git(one, 'worktree', 'add', '-q', linked);
    // A caller that starts after the first one finished sees its mapping.
    for (const status of await Promise.all([one, linked, one, two].map((dir) => ensure(dir)))) assert.match(status.status, /^(ready|already_mapped)$/);
    const entries = Object.values(await projects());
    assert.deepEqual(entries.map(({ checkouts }) => checkouts).sort(), [[one], [two]]);
  });
});
