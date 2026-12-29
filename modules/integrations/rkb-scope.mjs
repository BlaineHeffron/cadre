import { spawn } from 'node:child_process';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RKB_SLUG = /^[a-z][a-z0-9_-]{0,63}$/;
/** `rkb` reads one project; `rkb-write` also writes to it. A session has at most one of them. */
export const isRkbServer = (id) => id === 'rkb' || id === 'rkb-write';
/** Used as written: absolute, never trimmed or resolved against a cwd. */
export const isTrustedPath = (path) => typeof path === 'string' && isAbsolute(path);
const LAUNCHER = fileURLToPath(new URL('../../scripts/rkb-mcp-launch.mjs', import.meta.url));

// Messages reach users and logs: never add a path, a slug or a parser error to them.
export function rkbError(code, message, statusCode = 503) {
  return Object.assign(new Error(message), { code, statusCode });
}

/**
 * [the main repository's .git directory, this checkout's own git directory] for a checkout or one of its registered
 * linked worktrees, else []. A .git file can name any repository, so it counts only when that repository's own worktree entry points back.
 */
async function trustedGitDirs(workDir) {
  for (let dir = await realpath(workDir); ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git');
    const info = await lstat(dotGit).catch(() => null);
    if (info?.isDirectory()) return [dotGit, dotGit];
    if (info) {
      if (!info.isFile()) return [];
      const pointer = (await readFile(dotGit, 'utf8')).match(/^gitdir: (.+?)\n?$/)?.[1] || '';
      const entry = await realpath(resolve(dir, pointer));
      const read = async (name) => realpath(resolve(entry, (await readFile(join(entry, name), 'utf8')).trim()));
      const [common, back] = await Promise.all([read('commondir'), read('gitdir')]);
      return dirname(entry) === join(common, 'worktrees') && back === dotGit ? [common, entry] : [];
    }
    if (dirname(dir) === dir) return [];
  }
}

/**
 * Map file, private to the operator: {"version":1,"projects":{"<slug>":<entry>}}. An entry is ["/absolute/main/checkout", ...]
 * to read the store directly, or {"checkouts":[...],"socket":"/absolute/queue.sock"} to go through that RKB queue only.
 */
async function readProjectMap(path) {
  const info = await stat(path);
  if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077) throw new Error('map is not private');
  const map = JSON.parse(await readFile(path, 'utf8'));
  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(map) || !isObject(map.projects)) throw new Error('map is malformed');
  const projects = Object.entries(map.projects).map(([slug, entry]) => {
    const direct = Array.isArray(entry);
    const { checkouts, socket, ...rest } = direct ? { checkouts: entry } : entry;
    if (!RKB_SLUG.test(slug) || !Array.isArray(checkouts) || !checkouts.every(isTrustedPath)
      || !(direct || isTrustedPath(socket)) || Object.keys(rest).length) throw new Error('map is malformed');
    return { slug, checkouts, socket };
  });
  if (map.version !== 1) throw new Error('map is malformed');
  return projects;
}

/** The workDir's one project: its slug and, if it uses a queue, the socket. */
export async function resolveRkbProject(mapFile, workDir) {
  const invalid = () => rkbError('rkb_project_map_invalid', 'The RKB project map is missing, malformed, ambiguous or not private to the operator');
  const projects = await readProjectMap(mapFile).catch(() => { throw invalid(); });
  const [gitDir] = await trustedGitDirs(workDir).catch(() => []);
  const matches = [];
  for (const { slug, checkouts, socket } of gitDir ? projects : []) {
    const gitDirs = await Promise.all(checkouts.map((root) => realpath(root).then((path) => join(path, '.git'), () => '')));
    if (gitDirs.includes(gitDir)) matches.push({ slug, socket });
  }
  if (matches.length > 1) throw invalid();
  if (!matches.length) throw rkbError('rkb_project_unmapped', 'No RKB project is mapped to this session\'s repository; call ensure_rkb_project on the dueno MCP server with its workDir, ask the operator to map it, or start without RKB');
  return matches[0];
}

/** The main checkout to map for this workDir. Unlike a lookup, this needs a complete repository that is not a link to another one. */
export async function rkbMainCheckout(workDir) {
  const info = (path) => lstat(path).catch(() => null);
  const hasHead = async (dir) => (await info(join(dir, 'HEAD')))?.isFile()
    && /^(ref:\s*refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\s*$/.test(await readFile(join(dir, 'HEAD'), 'utf8').catch(() => ''));
  const [gitDir = '', ownGitDir] = await trustedGitDirs(workDir).catch(() => []);
  if (basename(gitDir) !== '.git' || !await stat(workDir).then((dir) => dir.isDirectory(), () => false)
    || !await hasHead(gitDir) || !await hasHead(ownGitDir) || !(await info(join(gitDir, 'objects')))?.isDirectory()
    || !(await info(join(gitDir, 'refs')))?.isDirectory() || await info(join(gitDir, 'commondir'))) {
    throw rkbError('rkb_repository_invalid', 'workDir is not in a Git main checkout or one of its registered worktrees', 400);
  }
  return dirname(gitDir);
}

/** Runs the operator's helper, which creates the project and its map entry. Its output is dropped; only exit 0 counts. */
export async function runRkbProvisioner({ provisionerPath, projectMapFile }, checkout, timeout) {
  const inherited = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].filter((key) => process.env[key]);
  const code = await new Promise((done, reject) => {
    spawn(provisionerPath, ['--map', projectMapFile, '--checkout', checkout], {
      cwd: '/', stdio: 'ignore', signal: AbortSignal.timeout(timeout), killSignal: 'SIGKILL',
      env: { PATH: '/usr/bin:/bin', HOME: homedir(), LANG: 'C.UTF-8', ...Object.fromEntries(inherited.map((key) => [key, process.env[key]])) },
    }).on('error', reject).on('exit', done);
  }).catch(() => null);
  if (code !== 0) throw rkbError('rkb_setup_failed', 'RKB project setup failed or timed out; ask the operator to check the RKB helper');
}

/** Stdio server for this workDir's one project. The launcher verifies the adapter's scope each time it starts. */
export async function rkbServerForWorkDir({ mcpPath, home, projectMapFile } = {}, workDir, { write = false } = {}) {
  const unconfigured = () => rkbError('rkb_not_configured', 'RKB needs absolute CADRE_RKB_MCP_PATH, CADRE_RKB_PROJECT_MAP_FILE and, without a queue, CADRE_RKB_HOME');
  if (![mcpPath, projectMapFile].every(isTrustedPath)) throw unconfigured();
  const { slug, socket } = await resolveRkbProject(projectMapFile, workDir);
  if (write && !socket) throw rkbError('rkb_write_needs_queue', 'This repository\'s RKB project has no queue, so it is read-only; pick a read-only RKB profile, or ask the operator to add a queue');
  if (!socket && !isTrustedPath(home)) throw unconfigured();
  if (!socket && !await stat(home).then((info) => info.isDirectory(), () => false)) {
    throw rkbError('rkb_store_missing', 'The configured RKB store does not exist');
  }
  return {
    command: process.execPath,
    args: [LAUNCHER, slug, ...(write ? ['--allow-write'] : [])],
    env: { CADRE_RKB_MCP_PATH: mcpPath, CADRE_RKB_PROJECT_MAP_FILE: projectMapFile, CADRE_RKB_WORK_DIR: resolve(workDir),
      ...(socket ? { CADRE_RKB_SOCKET: socket } : { CADRE_RKB_HOME: home }) },
  };
}
