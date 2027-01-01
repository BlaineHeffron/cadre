// Resume through the real session routes, credential store and MCP launch check, with fake tmux and
// CLI binaries at the process boundary, so no real session is touched.
import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const coverageEnv = process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {};
const moduleUrl = (path) => JSON.stringify(pathToFileURL(resolve(path)).href);
const tempDirs = [];
afterEach(async () => { while (tempDirs.length) await rm(tempDirs.pop(), { recursive: true, force: true }); });

// One file per live tmux session. new-session runs the pane command, as tmux does. While "hold" exists, the
// next has-session looks before the session starts and answers only after it has.
const TMUX = `#!/bin/bash
case "$1" in
  has-session)
    if mv "$TMUX_DIR/hold" "$TMUX_DIR/held" 2>/dev/null; then
      for _ in $(seq 30); do [ -f "$TMUX_DIR/live/$3" ] && break; sleep 0.05; done
      echo "can't find session: $3" >&2; exit 1
    fi
    [ -f "$TMUX_DIR/live/$3" ] && exit 0; echo "can't find session: $3" >&2; exit 1 ;;
  new-session)
    printf '%s\\n' "$@" > "$TMUX_DIR/args"; touch "$TMUX_DIR/live/$4"; cd "$6"; shift 6; "$@" >/dev/null 2>&1 & ;;
  list-sessions) for f in "$TMUX_DIR"/live/*; do printf '%s\\t1\\t0\\t999999999\\t/\\n' "$(basename "$f")"; done ;;
esac
exit 0
`;
// Codex starts its rollout with the conversation id, the originator it was launched with and its cwd.
const CODEX = `#!/bin/bash
case " $* " in *" resume "*) exit 0 ;; esac
dir="$HOME/.codex/sessions/$(date +%Y/%m/%d)"; mkdir -p "$dir"
printf '{"type":"session_meta","payload":{"id":"conv-1","session_id":"conv-1","cwd":"%s","originator":"%s"}}\\n' "$PWD" "$CODEX_INTERNAL_ORIGINATOR_OVERRIDE" > "$dir/rollout-1-conv-1.jsonl"
`;
const PI = '#!/bin/sh\ncase "$1" in\n --version) echo "pi 0.84.0" ;;\n --list-models) printf "provider  model  name\\nxai  grok-4.3  Grok 4.3\\n" ;;\nesac\n';
const AGY = '#!/bin/sh\n[ "$1" = models ] && printf "gemini-4-argon-high\\tGemini 4 Argon (High)\\n"\nexit 0\n';
const HARNESSES = {
  claude: { binary: '#!/bin/sh\n', meta: { provider: 'anthropic', model: 'claude-opus-5-5', cliSessionId: 'conv-1' } },
  codex: { binary: CODEX, meta: { provider: 'codex', model: 'gpt-5.5', cliSessionId: 'conv-1' } },
  pi: { binary: PI, meta: { provider: 'xai', model: 'grok-4.3', cliSessionId: '11111111-2222-4333-8444-555555555555' } },
  agy: { binary: AGY, meta: { provider: 'agy', model: 'gemini-4-argon-high', cliSessionId: 'conv-1' } },
};

// Runs body in a child process that serves the harness's session routes and a Cadre MCP endpoint, which accepts
// only a token that is still valid once onLaunchCheck returns.
async function run(kind, body, { ended = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cadre-resume-'));
  tempDirs.push(root);
  const binDir = join(root, 'bin');
  await mkdir(join(root, '.git'));
  await mkdir(binDir);
  await mkdir(join(root, 'tmux', 'live'), { recursive: true });
  await writeFile(join(root, 'tmux', 'live', 'unrelated'), '');
  for (const [name, content] of [['tmux', TMUX], [kind, HARNESSES[kind].binary]]) {
    await writeFile(join(binDir, name), content);
    await chmod(join(binDir, name), 0o755);
  }
  await writeFile(join(root, `.${kind}_sessions.json`), JSON.stringify(ended.map((id) => ({
    id, tmuxSession: `${kind}-${id}`, source: 'dashboard', workDir: root, created: Date.now(), runtime: kind, ...HARNESSES[kind].meta,
    mcpCapabilities: { profileId: 'default', serverIds: ['dueno'], catalogVersion: 1, provider: kind === 'pi' ? 'xai' : kind, runtime: kind },
  }))));
  const script = `
    import { createServer } from 'node:http';
    import { execFileSync } from 'node:child_process';
    import { constants } from 'node:fs';
    import { access, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
    import Fastify from ${moduleUrl('node_modules/fastify/fastify.js')};
    process.chdir(${JSON.stringify(root)});
    const until = async (check) => { for (let i = 0; i < 200; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out'); };
    const exists = (path) => access(path).then(() => true, () => false);
    let onLaunchCheck = async () => {};
    let store;
    const mcp = createServer(async (req, res) => {
      await onLaunchCheck();
      const auth = await store.authenticate(req.headers.authorization.slice('Bearer '.length));
      res.writeHead(auth.ok ? 200 : 401, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise((r) => mcp.listen(0, '127.0.0.1', r));
    process.env.AGENT_BUS_MCP_HTTP_PORT = String(mcp.address().port);
    const { getAgentSessionsProvider } = await import(${moduleUrl('modules/sessions/index.mjs')});
    const { AgentBusCredentialStore } = await import(${moduleUrl('modules/agent-bus/mcp-auth.mjs')});
    let saved = null;
    store = new AgentBusCredentialStore({ mode: 'issue_only', store: { mode: 'memory', async load() { return saved; }, async save(next) { saved = structuredClone(next); }, async close() {} } });
    const app = Fastify();
    await app.register(getAgentSessionsProvider('${kind}').plugin, { wsManager: { broadcast() {}, onChannel() {}, channels: new Map() }, credentialStore: store });
    await app.ready();
    const call = async (method, path = '', payload) => { const r = await app.inject({ method, url: '/api/${kind}/sessions' + path, payload }); return { status: r.statusCode, body: r.json() }; };
    // A change to another session makes Cadre list this harness's sessions again.
    const relist = async () => { await call('PUT', '/bbbbbbbb', { displayName: 'other' }); await call('GET'); };
    const outcome = async (resumed) => ({ status: resumed.status, code: resumed.body.code,
      credential: Boolean(store.credentialFor({ type: 'agent', kind: '${kind}', sessionId: 'aaaaaaaa' })),
      config: (await readdir('.dueno/state/mcp_client_configs').catch(() => [])).some((name) => name.includes('aaaaaaaa')) });
    let result;
    ${body}
    await app.close();
    mcp.close();
    mcp.closeAllConnections();
    console.log(JSON.stringify(result));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: resolve('.'),
    env: {
      ...coverageEnv, ...(process.env.CHROMIUM_BIN ? { CHROMIUM_BIN: process.env.CHROMIUM_BIN } : {}), NODE_TEST_CONTEXT: '1', HOME: root, TMUX_DIR: join(root, 'tmux'), PATH: `${binDir}:/usr/bin:/bin:${dirname(process.execPath)}`,
      LOG_LEVEL: 'error', APP_STATE_STORAGE: 'file', [`${kind.toUpperCase()}_SESSIONS_STORAGE`]: 'file', DATABASE_URL: '',
      PI_MODEL_CATALOG_STORAGE: 'file', PI_MODEL_CATALOG_CACHE_FILE: join(root, 'pi-model-cache.json'),
      CADRE_AGENT_CGROUP_ISOLATION: '0', CADRE_DISABLE_SIDE_EFFECTS: '1',
    },
  });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

const RESUMED = { status: 200, credential: true, config: true };

for (const kind of Object.keys(HARNESSES)) {
  it(`listing sessions while a ${kind} session resumes keeps its new credential and MCP config`, async () => {
    assert.deepEqual(await run(kind, `
      onLaunchCheck = relist;
      result = await outcome(await call('POST', '/aaaaaaaa/resume'));
    `, { ended: ['aaaaaaaa', 'bbbbbbbb'] }), RESUMED);
  });
}

it('cleanup of the ended attempt that is already running finishes before a resume issues its credential', async () => {
  assert.deepEqual(await run('claude', `
    const revoke = store.revoke.bind(store);
    let started = false, release, finished;
    const released = new Promise((r) => { release = r; });
    store.revoke = (options) => {
      if (options.reason !== 'attempt_process_ended' || options.principal.sessionId !== 'aaaaaaaa' || started) return revoke(options);
      started = true;
      return finished = released.then(() => revoke(options));
    };
    const listed = relist();
    await until(() => started);
    onLaunchCheck = async () => { release(); await finished; };
    setTimeout(release, 500);
    const resumed = await call('POST', '/aaaaaaaa/resume');
    await listed;
    result = await outcome(resumed);
  `, { ended: ['aaaaaaaa', 'bbbbbbbb'] }), RESUMED);
});

it('a tmux answer from before the resume does not clean up the resumed attempt', async () => {
  assert.deepEqual(await run('claude', `
    await writeFile('tmux/hold', '');
    const listed = relist();
    await until(() => exists('tmux/held'));
    const resumed = await call('POST', '/aaaaaaaa/resume');
    await listed;
    result = await outcome(resumed);
  `, { ended: ['aaaaaaaa', 'bbbbbbbb'] }), RESUMED);
});

it('listing sessions while a resume looks up the Codex conversation does not lose the id it finds', async () => {
  assert.deepEqual(await run('codex', `
    await mkdir('.codex/sessions', { recursive: true });
    await writeFile('.codex/sessions/rollout-conv-2.jsonl', JSON.stringify({ type: 'session_meta', payload: { id: 'conv-2', session_id: 'conv-2', cwd: process.cwd(), originator: 'dueno-aaaaaaaa' } }) + '\\n');
    // The lookup reads this FIFO until the writer closes; only its own read is held, because the path is removed before the listing.
    const hookState = '.agent_bus/hooks/state/codex-aaaaaaaa.json';
    await mkdir('.agent_bus/hooks/state', { recursive: true });
    execFileSync('mkfifo', [hookState]);
    const resuming = call('POST', '/aaaaaaaa/resume');
    let writer;
    await until(async () => (writer = await open(hookState, constants.O_WRONLY | constants.O_NONBLOCK).catch(() => null)));
    await rm(hookState);
    await relist();
    await writer.close();
    const resumed = await resuming;
    result = { status: resumed.status, resumed: resumed.body.cliSessionId, launched: (await readFile('tmux/args', 'utf8')).includes("'resume' 'conv-2'") };
  `, { ended: ['aaaaaaaa', 'bbbbbbbb'] }), { status: 200, resumed: 'conv-2', launched: true });
});

it('stops the session browser once tmux confirms the session is gone', { skip: !process.env.CHROMIUM_BIN, timeout: 60000 }, async () => {
  assert.deepEqual(await run('claude', `
    const { existsSync } = await import('node:fs');
    process.env.CADRE_BROWSER_HEADLESS = '1';
    const { prepareBrowser } = await import(${moduleUrl('modules/sessions/agent-browser.mjs')});
    await writeFile('tmux/live/claude-aaaaaaaa', '');
    const browser = await prepareBrowser('chromium', 'claude');
    const socket = browser.notice.match(/--unix-socket ([^ ]+)/)[1];
    await browser.bind('claude', 'aaaaaaaa');
    await relist();
    const running = existsSync(socket);
    await rm('tmux/live/claude-aaaaaaaa');
    await relist();
    await until(() => !existsSync(socket));
    result = { running, profileKept: await exists('.dueno/state/browser/claude-aaaaaaaa/profile-chromium') };
  `, { ended: ['aaaaaaaa', 'bbbbbbbb'] }), { running: true, profileKept: true });
});

it('a new Codex session records its conversation id before its first turn ends, and resumes with it', async () => {
  const result = await run('codex', `
    const { body: { id, sessionName } } = await call('POST', '', { workDir: process.cwd(), model: 'gpt-5.5' });
    const day = async () => (await readdir('.codex/sessions', { recursive: true }).catch(() => [])).find((path) => path.endsWith('conv-1.jsonl'));
    await until(day);
    const dir = '.codex/sessions/' + (await day()).split('/').slice(0, -1).join('/');
    // Newer rollouts: another session in the same workDir, and a subagent of this one, which names its parent as session_id.
    const rollout = (id, session_id, originator) => writeFile(dir + '/rollout-2-' + id + '.jsonl', JSON.stringify({ type: 'session_meta', payload: { id, session_id, cwd: process.cwd(), originator } }) + '\\n');
    await rollout('conv-other', 'conv-other', 'dueno-ffffffff');
    await rollout('conv-sub', 'conv-1', 'dueno-' + id);
    await call('PUT', '/' + id, { displayName: 'renamed' });
    const find = async () => (await call('GET')).body.sessions.find((session) => session.id === id);
    const live = await find();
    const stored = JSON.parse(await readFile('.dueno/state/codex_sessions.json', 'utf8')).find((session) => session.id === id);
    await rm('tmux/live/' + sessionName);
    await call('PUT', '/' + id, { displayName: 'ended' });
    const ended = await find();
    // /new inside Codex starts another conversation under the same launch.
    await rollout('conv-2', 'conv-2', 'dueno-' + id);
    const resumed = await call('POST', '/' + id + '/resume');
    result = { live: live.cliSessionId, stored: stored.cliSessionId, ended: [ended.sessionEnded, ended.canResume], status: resumed.status, resumed: resumed.body.cliSessionId, args: await readFile('tmux/args', 'utf8') };
  `);
  const { args, ...rest } = result;
  assert.deepEqual(rest, { live: 'conv-1', stored: 'conv-1', ended: [true, true], status: 200, resumed: 'conv-2' });
  assert.match(args, /'resume' 'conv-2'/);
});
