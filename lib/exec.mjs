import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { readEnv } from '../modules/platform/cadre-env.mjs';

// The socket of Cadre's own tmux server; unset means tmux's default server.
// To switch a running instance: docs/production-controls-runbook.md#tmux-server.
export const tmuxSocket = () => process.env.CADRE_TMUX_SOCKET || '';

// systemd-run --user needs the user bus; without it (an `env -i` start) the command exits at once.
export function userScopesEnabled(env = process.env, platform = process.platform) {
  return platform === 'linux'
    && !['0', 'false', 'off', 'disabled'].includes(String(readEnv('DUENO_AGENT_CGROUP_ISOLATION', env) ?? '1').trim().toLowerCase())
    && Boolean(env.XDG_RUNTIME_DIR || env.DBUS_SESSION_BUS_ADDRESS);
}

export function commandEnvironment(cmd, overrides = {}) {
  const env = { ...process.env, ...overrides };
  // A tmux server passes its environment to every pane; a Cadre started in one must not pick production's server.
  delete env.CADRE_TMUX_SOCKET;
  if (basename(String(cmd)) === 'tmux') {
    // An inherited TMUX value can point at another server, or at a dead one
    // even while its socket file still exists.
    delete env.TMUX;
    delete env.TMUX_PANE;
  }
  return env;
}

/**
 * Execute a command safely using execFile (not shell interpolation).
 * @param {string} cmd — the executable path
 * @param {string[]} args — arguments array
 * @param {object} [opts] — options: timeout (ms), cwd, env, input
 * @returns {Promise<{stdout: string, stderr: string, code: number}>}
 */
export function exec(cmd, args = [], opts = {}) {
  const env = commandEnvironment(cmd, opts.env);
  if (basename(String(cmd)) === 'tmux') {
    // new-session starts the server when none runs; its own scope keeps it out of the service's cgroup and memory limits.
    const scope = args[0] === 'new-session' && userScopesEnabled(env) ? ['systemd-run', '--user', '--scope', '--quiet', '--collect'] : [];
    [cmd, ...args] = [...scope, cmd, ...(tmuxSocket() ? ['-S', tmuxSocket()] : []), ...args];
  }
  return new Promise((resolve, reject) => {
    const timeout = opts.timeout ?? 30000;
    const child = execFile(cmd, args, {
      timeout,
      maxBuffer: 1024 * 1024, // 1MB
      cwd: opts.cwd,
      env,
    }, (error, stdout, stderr) => {
      if (error && error.killed) {
        reject(new Error(`Command timed out after ${timeout}ms: ${cmd}`));
        return;
      }
      resolve({
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        code: error ? error.code ?? 1 : 0,
      });
    });
    if (opts.input !== undefined) {
      try {
        if (!child.stdin) throw new Error(`Command stdin is unavailable: ${cmd}`);
        // A command may exit before consuming stdin; its exit code reports the failure.
        child.stdin.on('error', () => {});
        child.stdin.end(opts.input);
      } catch (error) {
        reject(error);
      }
    }
  });
}
