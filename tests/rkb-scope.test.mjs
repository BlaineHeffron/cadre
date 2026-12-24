import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AgentBusCredentialStore } from '../modules/agent-bus/mcp-auth.mjs';
import { resolveMcpCapabilities } from '../modules/integrations/mcp-capability-resolver.mjs';
import { prepareMcpCapabilityLaunch, sanitizedMcpSnapshot } from '../modules/integrations/mcp-launch-preflight.mjs';
import { buildMcpCapabilityCatalog } from '../modules/integrations/mcp-server-catalog.mjs';
import { rkbServerForWorkDir } from '../modules/integrations/rkb-scope.mjs';
import { createRkbFixture, git } from './helpers/rkb-fixture.mjs';

const RUNTIMES = [['codex', 'codex'], ['claude', 'claude'], ['pi', 'xai']];
const originalStateDir = process.env.CADRE_STATE_DIR;
let fixture;
let paperSearchPath;

beforeEach(async () => {
  fixture = await createRkbFixture();
  process.env.CADRE_STATE_DIR = join(fixture.root, 'state');
  paperSearchPath = join(fixture.root, 'paper-search');
  await writeFile(paperSearchPath, '');
});
afterEach(async () => {
  if (originalStateDir === undefined) delete process.env.CADRE_STATE_DIR;
  else process.env.CADRE_STATE_DIR = originalStateDir;
  await fixture.cleanup();
});

const sourceConfig = () => ({
  agentBusMcpHttp: { host: '127.0.0.1', port: 9876, path: '/mcp' },
  researchWorkbench: { paperSearchPath },
  rkb: fixture.rkb,
});
const select = (request, runtime = 'codex', provider = runtime) => resolveMcpCapabilities({
  request, runtime, provider, catalog: buildMcpCapabilityCatalog({ sourceConfig: sourceConfig() }),
});
const launch = (workDir, { backendType = 'codex', resolved = select({ mcpServers: { add: ['rkb'] } }) } = {}) => prepareMcpCapabilityLaunch({
  resolved, backendType, sessionId: `rkb-${backendType}`, workDir, sourceConfig: sourceConfig(), stdioEnv: {},
  credentialStore: new AgentBusCredentialStore({
    mode: 'issue_only', store: { mode: 'memory', load: async () => null, save: async () => {}, close: async () => {} },
  }),
});

/** The rkb server exactly as the rendered launch hands it to the agent. */
async function renderedServer(backendType, { prepared, codexEnv }) {
  if (backendType !== 'codex') {
    const path = backendType === 'claude' ? prepared.claudeConfigPath : prepared.piConfigPath;
    return JSON.parse(await readFile(path, 'utf8')).mcpServers.rkb;
  }
  const value = (key) => JSON.parse(prepared.codexArgs.find((arg) => arg.startsWith(`mcp_servers.rkb.${key}=`)).split('=').slice(1).join('='));
  return { command: value('command'), args: value('args'), env: Object.fromEntries(value('env_vars').map((key) => [key, codexEnv[key]])) };
}

async function withClient({ command, args, env }, run) {
  const client = new Client({ name: 'agent', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command, args, env: { ...env, RKB_HOME: '/session/override', RKB_PROJECT: 'beta' }, stderr: 'ignore',
    }));
    return await run(client);
  } finally { await client.close(); }
}
const show = (server) => withClient(server, async (client) => JSON.parse((await client.callTool({ name: 'rkb_show', arguments: {} })).content[0].text));

const PRIVATE = /PRIVATE|private-store|projects\.json|cadre-rkb-|alpha|beta/;
async function refused(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.deepEqual([error.code, error.statusCode], [code, 503]);
    assert.doesNotMatch(`${error.stack.split('\n    at ')[0]} ${error.cause || ''}`, PRIVATE);
    return true;
  });
}

describe('project-scoped RKB', () => {
  it('serves only the mapped project to every supported runtime, beside paper-search without Zotero or Nodus', async () => {
    const workDir = await fixture.repo('one');
    await fixture.map({ alpha: [workDir], beta: [await fixture.repo('two')] });
    for (const [backendType, provider] of RUNTIMES) {
      const resolved = select({ mcpProfile: 'papers-rkb' }, backendType, provider);
      assert.deepEqual(resolved.serverIds, ['paper-search', 'rkb']);
      const result = await launch(workDir, { backendType, resolved });
      assert.deepEqual(result.preflight, { 'paper-search': { state: 'ready' }, rkb: { state: 'ready', toolCount: 1 } });
      assert.doesNotMatch(JSON.stringify(sanitizedMcpSnapshot(resolved, result.preflight)), PRIVATE);
      const args = result.prepared.codexArgs.join(' ');
      assert.doesNotMatch(args, /zotero|nodus|plugins\.|private-store|projects\.json/);

      const server = await renderedServer(backendType, result);
      const seen = await show(server);
      assert.deepEqual([seen.note, seen.argv, seen.cwd, seen.initialized], ['alpha-note', ['--project', 'alpha'], '/', true]);
      // PWD and friends come from the fixture's sh wrapper.
      assert.deepEqual(seen.env.filter((key) => !['PWD', 'OLDPWD', 'SHLVL', '_'].includes(key)), ['HOME', 'PATH', 'RKB_HOME']);
      await withClient(server, async (client) => {
        assert.equal(client.getInstructions(), undefined);
        assert.deepEqual(client.getServerCapabilities(), { tools: {} });
      });
    }
  });

  it('leaves the Codex research plugin and existing profiles as they were', async () => {
    const workDir = await fixture.repo('one');
    await fixture.map({});
    const plugin = 'plugins."research-workbench".enabled=true';
    const paperOnly = await launch(workDir, { resolved: select({ mcpServers: { add: ['paper-search'] } }) });
    assert.equal(paperOnly.prepared.codexArgs.includes(plugin), true);
    const removed = await launch(workDir, { resolved: select({ mcpProfile: 'papers-rkb', mcpServers: { remove: ['rkb'] } }) });
    assert.deepEqual(Object.keys(removed.preflight), ['paper-search']);
    assert.equal(removed.prepared.codexArgs.includes(plugin), false);
    const { profiles, catalogVersion } = buildMcpCapabilityCatalog({ sourceConfig: {} });
    assert.equal(catalogVersion, 1);
    assert.deepEqual(profiles.filter(({ serverIds }) => serverIds.includes('rkb')).map(({ id }) => id), ['papers-rkb']);
    assert.deepEqual(profiles.find(({ id }) => id === 'research').serverIds, ['nodus', 'zotero', 'paper-search']);
  });

  it('is opt-in, removable, and refused for unsupported runtimes, missing setup, and session-supplied settings', async () => {
    assert.deepEqual(select({}).serverIds, []);
    assert.throws(() => select({ mcpServers: { add: ['rkb'] } }), { code: 'mcp_server_unconfigured' });
    await fixture.map({});
    assert.deepEqual(select({ mcpProfile: 'papers-rkb', mcpServers: { remove: ['rkb'] } }).serverIds, ['paper-search']);
    for (const runtime of ['deepseek', 'agy']) {
      assert.throws(() => select({ mcpServers: { add: ['rkb'] } }, runtime), { code: 'mcp_provider_unsupported' });
    }
    assert.throws(() => select({ mcpServers: { add: ['rkb'], project: 'beta' } }), { code: 'mcp_selection_unknown_field' });
  });

  it('resolves shared repositories, aliases, subdirectories and linked worktrees, and nothing that only looks like them', async () => {
    const one = await fixture.repo('one');
    const two = await fixture.repo('two');
    const three = await fixture.repo('three');
    const alias = join(fixture.root, 'alias');
    await symlink(one, alias);
    await mkdir(join(one, 'src'));
    await git(one, 'worktree', 'add', '-q', join(fixture.root, 'linked'));
    await git(two, 'worktree', 'add', '-q', join(fixture.root, 'linked-two'));
    await fixture.map({ alpha: [alias, two, join(fixture.root, 'gone')], beta: [three] });
    const note = async (workDir) => (await show(await rkbServerForWorkDir(fixture.rkb, workDir))).note;
    for (const dir of [one, two, alias, join(one, 'src'), join(fixture.root, 'linked'), join(fixture.root, 'linked-two')]) {
      assert.equal(await note(dir), 'alpha-note', dir);
    }
    assert.equal(await note(three), 'beta-note');

    const sameName = await fixture.repo('elsewhere/one');
    const nested = await fixture.repo('one/vendored');
    const copied = join(fixture.root, 'copied');
    await cp(join(fixture.root, 'linked'), copied, { recursive: true });
    const pointer = join(fixture.root, 'pointer');
    await mkdir(pointer);
    await writeFile(join(pointer, '.git'), `gitdir: ${join(one, '.git')}\n`);
    const forged = join(fixture.root, 'forged');
    await mkdir(join(forged, 'entry'), { recursive: true });
    await writeFile(join(forged, '.git'), 'gitdir: entry\n');
    await writeFile(join(forged, 'entry', 'commondir'), join(one, '.git'));
    await writeFile(join(forged, 'entry', 'gitdir'), join(forged, '.git'));
    const linkedGit = join(fixture.root, 'linked-git');
    await mkdir(linkedGit);
    await symlink(join(one, '.git'), join(linkedGit, '.git'));
    for (const dir of [sameName, nested, copied, pointer, forged, linkedGit, fixture.root, join(fixture.root, 'gone')]) {
      await refused(launch(dir), 'rkb_project_unmapped');
    }
  });

  it('refuses a map that is missing, readable by others, malformed or ambiguous, and a missing store', async () => {
    const workDir = await fixture.repo('one');
    const server = () => rkbServerForWorkDir(fixture.rkb, workDir);
    await refused(server(), 'rkb_project_map_invalid');
    for (const projects of [{ alpha: [workDir], beta: [workDir] }, { '--all': [workDir] }, { Alpha: [workDir] }, { alpha: ['one'] }, { alpha: workDir },
      { alpha: [` ${workDir}`] }, [], '', 123, true, null]) {
      await fixture.map(projects);
      await refused(server(), 'rkb_project_map_invalid');
    }
    for (const text of ['PRIVATE not json', '[]', '""', '123', 'true', 'null']) {
      await writeFile(fixture.rkb.projectMapFile, text);
      await refused(server(), 'rkb_project_map_invalid');
    }
    await fixture.map({ alpha: [workDir] });
    await chmod(fixture.rkb.projectMapFile, 0o644);
    await refused(server(), 'rkb_project_map_invalid');
    for (const key of ['mcpPath', 'home', 'projectMapFile']) {
      for (const path of ['', 'relative', ` ${fixture.rkb[key]}`]) {
        const rkb = { ...fixture.rkb, [key]: path };
        await refused(rkbServerForWorkDir(rkb, workDir), 'rkb_not_configured');
        const { servers } = buildMcpCapabilityCatalog({ sourceConfig: { rkb } });
        assert.equal(servers.find(({ id }) => id === 'rkb').availability.state, 'unconfigured');
      }
    }
    await rm(fixture.rkb.home, { recursive: true });
    await refused(server(), 'rkb_store_missing');
  });

  it('refuses an adapter that does not confirm exactly this scope, without showing its output', async () => {
    const workDir = await fixture.repo('one');
    await fixture.map({ alpha: [workDir] });
    for (const mode of ['legacy', 'mismatch', 'version', 'extra', 'id', 'protocol', 'no-jsonrpc', 'old-jsonrpc', 'false-error', 'error', 'garbage', 'huge', 'silent', 'unopenable-store', 'id-type', 'exit-after-confirm']) {
      await fixture.mode(mode);
      await refused(launch(workDir), 'rkb_scope_unverified');
    }
    await fixture.mode('');
    await fixture.map({ unknown: [workDir] });
    await refused(launch(workDir), 'rkb_scope_unverified');
    await fixture.map({ alpha: [workDir] });
    await chmod(fixture.rkb.mcpPath, 0o600);
    await refused(launch(workDir), 'rkb_scope_unverified');
  });

  it('verifies the serving process again after a passing preflight', async () => {
    const workDir = await fixture.repo('one');
    await fixture.map({ alpha: [workDir] });
    const server = await renderedServer('codex', await launch(workDir));
    assert.equal((await show(server)).note, 'alpha-note');
    await fixture.mode('legacy');
    await assert.rejects(show(server), /Connection closed/);
  });

  describe('launcher', () => {
    const initialize = (id, extra) => ({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } }, ...extra });
    const list = (id) => ({ jsonrpc: '2.0', id, method: 'tools/list' });
    /** Writes every line at once, as an eager client may, and returns the replies and what the adapter received. */
    async function exchange(lines, { replies = 0, env = {}, slug = 'alpha' } = {}) {
      await rm(join(fixture.rkb.home, 'received'), { force: true });
      const launcher = spawn(process.execPath, [new URL('../scripts/rkb-mcp-launch.mjs', import.meta.url).pathname, slug], {
        env: { CADRE_RKB_MCP_PATH: fixture.rkb.mcpPath, CADRE_RKB_HOME: fixture.rkb.home, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = ''; let err = '';
      launcher.stderr.on('data', (chunk) => { err += chunk; });
      launcher.stdin.on('error', () => {});
      const closed = new Promise((done) => launcher.on('close', done));
      launcher.stdout.on('data', (chunk) => {
        out += chunk;
        if (replies && out.split('\n').length > replies) launcher.stdin.end();
      });
      launcher.stdin.write(lines.map((line) => `${typeof line === 'string' ? line : JSON.stringify(line)}\n`).join(''));
      const code = await closed;
      const received = await readFile(join(fixture.rkb.home, 'received'), 'utf8').catch(() => '');
      return { code, err, replies: out.trim() ? out.trim().split('\n').map((line) => JSON.parse(line)) : [], received: received.trim().split('\n').filter(Boolean) };
    }

    it('uses only the client\'s request ids, for numbers and strings, and keeps early traffic in order', async () => {
      for (const [first, second] of [[0, 1], [1, 2], ['0', 0], ['init', 'init-2']]) {
        const seen = await exchange([initialize(first), { jsonrpc: '2.0', method: 'notifications/initialized' }, list(second)], { replies: 2 });
        assert.deepEqual(seen.replies.map(({ id }) => id), [first, second]);
        assert.deepEqual(seen.replies[0].result, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'rkb', version: '1' } });
        assert.equal(seen.replies[1].result.tools[0].name, 'rkb_show');
        assert.deepEqual(seen.received, [`${JSON.stringify(first)} initialize`, 'undefined notifications/initialized', `${JSON.stringify(second)} tools/list`]);
      }
    });

    it('sends an unverified adapter nothing but the check', async () => {
      for (const [mode, id] of [['legacy', 0], ['id-type', 0], ['id-type', '5'], ['false-error', 'init']]) {
        await fixture.mode(mode);
        const seen = await exchange([initialize(id), { jsonrpc: '2.0', method: 'notifications/initialized' }, list(1)]);
        assert.deepEqual([seen.code, seen.replies, seen.received], [1, [], [`${JSON.stringify(id)} initialize`]], mode);
        assert.equal(seen.err, 'RKB adapter did not confirm its project scope\n');
      }
    });

    it('starts no adapter for a malformed first message or an untrusted setting', async () => {
      const first = ['not json', 'null', '[]', list(0), initialize(null), initialize(undefined), initialize(1.5), initialize({}), initialize(0, { jsonrpc: '1.0' }), 'x'.repeat(70_000)];
      for (const line of first) {
        const seen = await exchange([line]);
        assert.deepEqual([seen.code, seen.replies, seen.received], [1, [], []], String(line).slice(0, 40));
      }
      for (const options of [{ slug: '--all' }, { env: { CADRE_RKB_HOME: 'store' } }, { env: { CADRE_RKB_MCP_PATH: ` ${fixture.rkb.mcpPath}` } }]) {
        const seen = await exchange([initialize(0)], options);
        assert.deepEqual([seen.code, seen.replies, seen.received], [1, [], []]);
      }
    });
  });

  it('serves the mapped project through the Pi MCP extension', async (t) => {
    const workDir = await fixture.repo('one');
    await fixture.map({ alpha: [workDir] });
    const { prepared } = await launch(workDir, { backendType: 'pi', resolved: select({ mcpServers: { add: ['rkb'] } }, 'pi', 'xai') });
    const env = { CADRE_PI_MCP_CONFIG: prepared.piConfigPath, RKB_HOME: '/session/override' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    const tools = new Map(); const handlers = {};
    t.after(async () => {
      await handlers.session_shutdown?.();
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    });
    Object.assign(process.env, env);
    const { default: extension } = await import(prepared.piExtensionPath);
    await extension({ registerTool: (tool) => tools.set(tool.name, tool), on: (name, handler) => { handlers[name] = handler; } });
    const result = await tools.get('mcp_call').execute('call', { server: 'rkb', tool: 'rkb_show', args: {} });
    assert.equal(JSON.parse(result.content[0].text).note, 'alpha-note');
  });
});
