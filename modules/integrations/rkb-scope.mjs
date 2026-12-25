import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RKB_SLUG = /^[a-z][a-z0-9_-]{0,63}$/;
/** `rkb` reads one project; `rkb-write` also writes to it. A session has at most one of them. */
export const isRkbServer = (id) => id === 'rkb' || id === 'rkb-write';
/** Used as written: absolute, never trimmed or resolved against a cwd. */
export const isTrustedPath = (path) => typeof path === 'string' && isAbsolute(path);
const LAUNCHER = fileURLToPath(new URL('../../scripts/rkb-mcp-launch.mjs', import.meta.url));

// Messages reach users and logs: never add a path, a slug or a parser error to them.
function rkbError(code, message) {
  return Object.assign(new Error(message), { code, statusCode: 503 });
}

/**
 * The main repository's .git directory for a checkout or one of its registered linked worktrees, else ''.
 * A .git file can name any repository, so it counts only when that repository's own worktree entry points back.
 */
async function trustedGitDir(workDir) {
  for (let dir = await realpath(workDir); ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git');
    const info = await lstat(dotGit).catch(() => null);
    if (info?.isDirectory()) return dotGit;
    if (info) {
      if (!info.isFile()) return '';
      const pointer = (await readFile(dotGit, 'utf8')).match(/^gitdir: (.+?)\n?$/)?.[1] || '';
      const entry = await realpath(resolve(dir, pointer));
      const read = async (name) => realpath(resolve(entry, (await readFile(join(entry, name), 'utf8')).trim()));
      const [common, back] = await Promise.all([read('commondir'), read('gitdir')]);
      return dirname(entry) === join(common, 'worktrees') && back === dotGit ? common : '';
    }
    if (dirname(dir) === dir) return '';
  }
}

/**
 * Map file: {"version":1,"projects":{"<slug>":["/absolute/main/checkout", ...]},"writeProjects":["<slug>", ...]},
 * private to the operator. Without the optional writeProjects no project is writable.
 */
async function readProjectMap(path) {
  const info = await stat(path);
  if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077) throw new Error('map is not private');
  const map = JSON.parse(await readFile(path, 'utf8'));
  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(map) || !isObject(map.projects)) throw new Error('map is malformed');
  const entries = Object.entries(map.projects);
  if (map.version !== 1 || !entries.every(([slug, roots]) => RKB_SLUG.test(slug)
    && Array.isArray(roots) && roots.every(isTrustedPath))) throw new Error('map is malformed');
  const { writeProjects = [] } = map;
  const slugs = entries.map(([slug]) => slug);
  if (!Array.isArray(writeProjects) || !writeProjects.every((slug) => slugs.includes(slug))
    || new Set(writeProjects).size !== writeProjects.length) throw new Error('map is malformed');
  return { entries, writeProjects };
}

/** The workDir's one project. With write, the same map read must also grant that project write access. */
export async function resolveRkbProject(mapFile, workDir, write) {
  const invalid = () => rkbError('rkb_project_map_invalid', 'The RKB project map is missing, malformed, ambiguous or not private to the operator');
  const { entries, writeProjects } = await readProjectMap(mapFile).catch(() => { throw invalid(); });
  const gitDir = await trustedGitDir(workDir).catch(() => '');
  const matches = [];
  for (const [slug, roots] of gitDir ? entries : []) {
    const gitDirs = await Promise.all(roots.map((root) => realpath(root).then((path) => join(path, '.git'), () => '')));
    if (gitDirs.includes(gitDir)) matches.push(slug);
  }
  if (matches.length > 1) throw invalid();
  if (!matches.length) throw rkbError('rkb_project_unmapped', 'No RKB project is mapped to this session\'s repository');
  if (write && !writeProjects.includes(matches[0])) {
    throw rkbError('rkb_write_not_granted', 'The operator has not granted write access to this repository\'s RKB project');
  }
  return matches[0];
}

/** Stdio server for this workDir's one project. The launcher verifies the adapter's scope each time it starts. */
export async function rkbServerForWorkDir({ mcpPath, home, projectMapFile } = {}, workDir, { write = false } = {}) {
  if (![mcpPath, home, projectMapFile].every(isTrustedPath)) {
    throw rkbError('rkb_not_configured', 'RKB needs absolute CADRE_RKB_MCP_PATH, CADRE_RKB_HOME and CADRE_RKB_PROJECT_MAP_FILE');
  }
  if (!await stat(home).then((info) => info.isDirectory(), () => false)) {
    throw rkbError('rkb_store_missing', 'The configured RKB store does not exist');
  }
  const slug = await resolveRkbProject(projectMapFile, workDir, write);
  return {
    command: process.execPath,
    args: [LAUNCHER, slug, ...(write ? ['--allow-write'] : [])],
    env: { CADRE_RKB_MCP_PATH: mcpPath, CADRE_RKB_HOME: home, ...(write ? { CADRE_RKB_PROJECT_MAP_FILE: projectMapFile, CADRE_RKB_WORK_DIR: resolve(workDir) } : {}) },
  };
}
