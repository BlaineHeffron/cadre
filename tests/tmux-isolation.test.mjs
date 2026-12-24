import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify from 'fastify';

const run = promisify(execFile);

// Runs as the agent: records which tmux variables it has (names only, never the environment) and which server a plain
// `tmux` command picks. The lookup selects the server `tmux kill-server` would kill, without killing anything.
const FAKE_AGENT = `#!/bin/sh
case "$1" in --version) echo '9.9.9 (Claude Code)'; exit 0 ;; esac
out="$TEST_OUT/$(basename "$0")"
echo "\${TMUX+TMUX }\${TMUX_PANE+TMUX_PANE }\${CADRE_TMUX_SOCKET+CADRE_TMUX_SOCKET}" > "$out.vars"
tmux display-message -p '#{socket_path}' > "$out.server" 2>&1
echo agent-ready
exec cat
`;

async function eventually(check) {
  for (let i = 0; ; i += 1) {
    try { return await check(); } catch (error) { if (i >= 100) throw error; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test('agents run on Cadre\'s own tmux server and cannot select it, while Cadre can still drive them', async (t) => {
  if (!await run('tmux', ['-V']).then(() => true, () => false)) return t.skip('tmux is not installed');
  const dir = await mkdtemp(join(tmpdir(), 'cadre-tmux-iso-'));
  const [bin, work, socket] = [join(dir, 'bin'), join(dir, 'work'), join(dir, 'cadre.sock')];
  await mkdir(bin);
  await mkdir(work);
  for (const name of ['claude', 'codex']) await writeFile(join(bin, name), FAKE_AGENT, { mode: 0o755 });
  const clean = { ...process.env, TMUX_TMPDIR: dir };
  delete clean.TMUX;
  const tmux = (path, ...args) => run('tmux', ['-S', path, ...args], { env: clean });

  // The user's default server, which plain tmux commands should reach instead of Cadre's.
  await run('tmux', ['new-session', '-d', '-s', 'users-own', 'sleep 120'], { env: clean });
  const defaultSocket = join(dir, `tmux-${process.getuid()}`, 'default');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    for (const path of [socket, defaultSocket]) await tmux(path, 'kill-server').catch(() => {});
    // Shells the server just ended may still be writing their history to HOME.
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  });

  const runtimeDir = `/run/user/${process.getuid()}`;
  const scopes = process.platform === 'linux' && await run('systemctl', ['--user', 'show', '--property=Version'],
    { env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir } }).then(() => true, () => false);
  Object.assign(process.env, {
    HOME: dir, TMUX_TMPDIR: dir, TEST_OUT: dir, PATH: `${bin}:${process.env.PATH}`, CADRE_TMUX_SOCKET: socket,
    CADRE_DISABLE_SIDE_EFFECTS: '1', APP_STATE_STORAGE: 'file', LOG_LEVEL: 'error', DATABASE_URL: '',
    ...(scopes ? { XDG_RUNTIME_DIR: runtimeDir, CADRE_AGENT_CGROUP_ISOLATION: '1' } : {}),
  });
  const { buildAttachCommand, resolveTmuxSocketPath, tmuxPlugin } = await import('../modules/platform/tmux.mjs');
  const { createAgentSessionsProvider } = await import('../modules/sessions/index.mjs');
  const wsManager = { channels: new Map(), broadcast() {}, onChannel() {} };
  await app.register(tmuxPlugin, { wsManager });
  for (const kind of ['claude', 'codex']) await app.register(createAgentSessionsProvider(kind).plugin, { wsManager });
  await app.ready();

  // With no server to ask, attach commands still name Cadre's socket.
  assert.equal(await resolveTmuxSocketPath(), socket);
  assert.equal(buildAttachCommand('claude-ended'), `tmux -S ${socket} attach -t 'claude-ended'`);

  for (const kind of ['claude', 'codex']) {
    const created = await app.inject({ method: 'POST', url: `/api/${kind}/sessions`, payload: { workDir: work, mcpServers: { remove: ['dueno'] } } });
    assert.equal(created.statusCode, 200, created.body);
    const name = `${kind}-${created.json().id}`;
    await tmux(socket, 'has-session', '-t', name);

    const picked = await eventually(async () => {
      const text = (await readFile(join(dir, `${kind}.server`), 'utf8')).trim();
      assert.ok(text);
      return text;
    });
    assert.equal(picked, defaultSocket);
    assert.equal((await readFile(join(dir, `${kind}.vars`), 'utf8')).trim(), '');

    const sent = await app.inject({ method: 'POST', url: `/api/tmux/pane/${name}/input`, payload: { text: `hello ${kind}`, enter: true } });
    assert.equal(sent.statusCode, 200, sent.body);
    await eventually(async () => {
      const pane = await app.inject({ method: 'GET', url: `/api/tmux/pane/${name}` });
      assert.match(pane.json().content, new RegExp(`hello ${kind}\\s+hello ${kind}`));
    });
    const { sessions } = (await app.inject({ method: 'GET', url: '/api/tmux/sessions' })).json();
    assert.equal(sessions.find((session) => session.name === name).attachCommand, `tmux -S ${socket} attach -t '${name}'`);
  }

  // A shell opened from the Tmux page is on Cadre's server too.
  assert.equal((await app.inject({ method: 'POST', url: '/api/tmux/sessions', payload: { name: 'shell' } })).statusCode, 200);
  await app.inject({ method: 'POST', url: '/api/tmux/pane/shell/input', payload: { text: 'echo "tmux=[$TMUX]"', enter: true } });
  await eventually(async () => {
    assert.match((await app.inject({ method: 'GET', url: '/api/tmux/pane/shell' })).json().content, /tmux=\[\]/);
  });

  if (!scopes) return t.diagnostic('no systemd user manager: the server scope is not checked');
  const { stdout: pid } = await tmux(socket, 'display-message', '-p', '#{pid}');
  assert.match(await readFile(`/proc/${pid.trim()}/cgroup`, 'utf8'), /\/run-[^/]+\.scope$/m);
});
