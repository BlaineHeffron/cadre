// Make chattable: an idle Claude session turned into a Claude Remote Control session.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import { agentInterfacePlugin } from '../modules/agent/interface.mjs';
import { buildMonitorMcpServer } from '../modules/platform/monitor-mcp.mjs';

const execFileAsync = promisify(execFile);
const coverageEnv = process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {};
const TOKEN = 'remote-control-test-token';
process.env.AUTH_TOKEN = TOKEN;
process.env.INTERNAL_BYPASS_TOKEN = TOKEN;
const roots = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));
// A real Claude 2.1.353 footer once Remote Control is on: its /rc link (session id scrubbed).
const RC_PANE = await readFile(new URL('./fixtures/session-state/panes/claude-795ad3c7-osc-rc-footer.pane', import.meta.url), 'utf8');

// The real agent interface over stub Claude/Codex session routes, as the handoff tests use.
async function buildApp({ kind = 'claude', status = 'ready', codeMode = false, remoteControl = '' } = {}) {
  const app = Fastify({ logger: false });
  const calls = [];
  const fake = { content: remoteControl ? RC_PANE : '● Done.' };
  for (const each of ['claude', 'codex', 'pi', 'agy']) {
    app.get(`/api/${each}/sessions`, async () => ({ sessions: each === kind ? [{ id: 's1' }] : [] }));
  }
  app.get(`/api/${kind}/sessions/:id`, async () => ({ id: 's1', displayName: 'Login fix', state: { status }, codeMode, remoteControl, content: fake.content }));
  for (const [method, url] of [['POST', '/input'], ['POST', '/restart'], ['PUT', '']]) {
    app.route({ method, url: `/api/${kind}/sessions/:id${url}`, handler: async (req) => {
      calls.push({ method, url, body: req.body });
      fake.content = RC_PANE;
      return { ok: true };
    } });
  }
  await app.register(agentInterfacePlugin, {
    idempotencyStore: { async get() { return null; }, async set() {}, async close() {} },
    getPreferences: async () => ({ claudeEnabled: true, codexEnabled: true, preferredSingleProvider: 'claude' }),
  });
  await app.ready();
  const makeChattable = () => app.inject({ method: 'POST', url: '/api/agents/sessions/s1/remote-control', headers: { authorization: `Bearer ${TOKEN}` } });
  return { app, calls, makeChattable };
}

describe('POST /api/agents/sessions/:id/remote-control', () => {
  it('turns Remote Control on in place for a live session without Code Mode and reports what to open', async () => {
    const { app, calls, makeChattable } = await buildApp();
    try {
      const res = await makeChattable();
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(calls, [
        { method: 'POST', url: '/input', body: { text: '/remote-control Login fix', enter: true } },
        { method: 'PUT', url: '', body: { remoteControl: 'Login fix' } },
      ]);
      assert.deepEqual(res.json(), {
        id: 's1', name: 'Login fix', url: 'https://claude.ai/code/session_00000000', relaunched: false,
        instructions: 'Open the Claude app → Code → Login fix (or https://claude.ai/code/session_00000000).',
      });
    } finally { await app.close(); }
  });

  it('only reports the link for a session already chattable, typing nothing into its pane', async () => {
    const { app, calls, makeChattable } = await buildApp({ remoteControl: 'Login fix' });
    try {
      const res = await makeChattable();
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(calls, []);
      assert.deepEqual([res.json().name, res.json().url], ['Login fix', 'https://claude.ai/code/session_00000000']);
    } finally { await app.close(); }
  });

  it('relaunches a Code Mode session with Remote Control instead of typing into it', async () => {
    const { app, calls, makeChattable } = await buildApp({ codeMode: true });
    try {
      const res = await makeChattable();
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(calls, [{ method: 'POST', url: '/restart', body: { remoteControl: 'Login fix' } }]);
      assert.equal(res.json().relaunched, true);
      assert.equal(res.json().url, 'https://claude.ai/code/session_00000000');
    } finally { await app.close(); }
  });

  it('refuses a mid-turn session and a non-Claude one, and changes nothing', async () => {
    for (const [options, statusCode, code, error] of [
      [{ status: 'working' }, 409, 'handoff_source_busy', /mid-turn \(working\)/],
      [{ kind: 'codex' }, 400, 'remote_control_unsupported', /Telegram voice line/],
    ]) {
      const { app, calls, makeChattable } = await buildApp(options);
      try {
        const res = await makeChattable();
        assert.deepEqual([res.statusCode, res.json().code], [statusCode, code]);
        assert.match(res.json().error, error);
        assert.deepEqual(calls, []);
      } finally { await app.close(); }
    }
  });

  it('is the monitor_make_session_chattable MCP tool', async () => {
    const calls = [];
    const monitor = buildMonitorMcpServer({ requestImpl: async (path, opts) => { calls.push({ path, opts }); return { id: 's1', name: 'Login fix' }; } });
    assert.ok(monitor.listTools().some((tool) => tool.name === 'monitor_make_session_chattable'));
    await monitor.handleToolCall('monitor_make_session_chattable', { session_id: ' s1 ' });
    assert.deepEqual(calls, [{ path: '/api/agents/sessions/s1/remote-control', opts: { method: 'POST', body: {} } }]);
  });
});

// The real Claude sessions plugin over a fake tmux that records each launch.
it('a Code Mode session restarted chattable launches with --remote-control and without Code Mode, and resumes so', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cadre-rc-'));
  roots.push(root);
  const binDir = join(root, 'bin');
  const workDir = join(root, 'work');
  const stateFile = join(root, '.dueno', 'state', 'claude_sessions.json');
  await mkdir(join(workDir, '.git'), { recursive: true });
  await mkdir(binDir);
  const script = async (name, lines) => { await writeFile(join(binDir, name), ['#!/bin/sh', ...lines, ''].join('\n')); await chmod(join(binDir, name), 0o755); };
  await script('claude', ['echo "2.1.353 (Claude Code)"']);
  await script('tmux', [
    'cmd="$1"; shift',
    'case "$cmd" in',
    '  has-session) [ -f "$TMUX_MARKER" ] && exit 0; echo "can\'t find session: x" >&2; exit 1 ;;',
    '  new-session) printf "%s\\n" "$@" >> "$TMUX_LAUNCHES"; echo "=====" >> "$TMUX_LAUNCHES"; touch "$TMUX_MARKER"; exit 0 ;;',
    '  kill-session) rm -f "$TMUX_MARKER"; exit 0 ;;',
    // A dead pane: the CLI has already exited, so restart has no process to stop.
    '  list-panes) printf "999999\\t1\\n"; exit 0 ;;',
    'esac',
    'exit 0',
  ]);
  await writeFile(join(root, 'tmux-session-live'), '');
  await writeFile(join(root, '.claude_sessions.json'), JSON.stringify([{
    id: 'rc1', tmuxSession: 'claude-rc1', source: 'dashboard', workDir, created: Date.now(), provider: 'anthropic', runtime: 'claude',
    cliSessionId: '11111111-2222-4333-8444-555555555555', codeMode: true, displayName: 'Login fix',
  }]));
  const wrapped = `
    import Fastify from ${JSON.stringify(pathToFileURL(resolve('node_modules/fastify/fastify.js')).href)};
    import { readFile, rm } from 'node:fs/promises';
    process.chdir(${JSON.stringify(root)});
    const { claudeSessionsPlugin } = await import(${JSON.stringify(pathToFileURL(resolve('modules/sessions/claude-sessions.mjs')).href)});
    const app = Fastify();
    await app.register(claudeSessionsPlugin, { wsManager: { broadcast() {}, onChannel() {}, channels: new Map() } });
    await app.ready();
    const out = {};
    const restart = await app.inject({ method: 'POST', url: '/api/claude/sessions/rc1/restart', payload: { remoteControl: 'Login fix' } });
    out.restart = [restart.statusCode, restart.body];
    out.persisted = JSON.parse(await readFile(${JSON.stringify(stateFile)}, 'utf8')).find((s) => s.id === 'rc1');
    await rm(process.env.TMUX_MARKER, { force: true });
    const resume = await app.inject({ method: 'POST', url: '/api/claude/sessions/rc1/resume' });
    out.resume = [resume.statusCode, resume.body];
    out.detail = (await app.inject({ url: '/api/claude/sessions/rc1' })).json();
    await app.close();
    console.log(JSON.stringify(out));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '--eval', wrapped], {
    cwd: resolve('.'),
    env: {
      ...coverageEnv, NODE_TEST_CONTEXT: '1', HOME: root, PATH: `${binDir}:/usr/bin:/bin:${dirname(process.execPath)}`,
      TMUX_MARKER: join(root, 'tmux-session-live'), TMUX_LAUNCHES: join(root, 'launches.txt'),
      LOG_LEVEL: 'error', APP_STATE_STORAGE: 'file', CLAUDE_SESSIONS_STORAGE: 'file', DATABASE_URL: '',
      CADRE_AGENT_CGROUP_ISOLATION: '0', CLAUDE_REMOTE_CONTROL_ENABLED: '0',
    },
  });
  const out = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.equal(out.restart[0], 200, out.restart[1]);
  assert.equal(out.resume[0], 200, out.resume[1]);
  assert.equal(out.persisted.codeMode, false);
  assert.equal(out.persisted.remoteControl, 'Login fix');
  assert.equal(out.detail.remoteControl, 'Login fix');
  const launches = (await readFile(join(root, 'launches.txt'), 'utf8')).split('=====\n').filter(Boolean);
  assert.equal(launches.length, 2, 'the restart and the later resume');
  for (const launch of launches) {
    assert.match(launch, /'--remote-control' 'Login fix'/);
    assert.match(launch, /'--resume' '11111111-2222-4333-8444-555555555555'/);
    assert.doesNotMatch(launch, /CLAUDE_CODE_EXPERIMENTAL_CODE_MODE/);
  }
});
