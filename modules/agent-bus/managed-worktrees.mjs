import { cp, lstat, mkdir, readFile, readdir, realpath, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { exec } from '../../lib/exec.mjs';
import { safeWorktreeName, resolveOriginBaseRef } from '../fleet/git-worktree.mjs';

export const managedWorktreeBase = resolve(homedir(), '.cadre', 'worktrees', 'collab');
export const worktreeSchema = { type: 'object', required: ['repo', 'branch'], additionalProperties: false,
  properties: { repo: { type: 'string', minLength: 1 }, branch: { type: 'string', minLength: 1 }, base: { type: 'string', minLength: 1 } } };
const inside = (root, path) => { const rel = relative(resolve(root), resolve(path)); return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'); };
async function git(repo, args, input) {
  const result = await exec('git', ['-C', repo, ...args], { input });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed`);
  return result.stdout.replace(/\n$/, '');
}
// Reads the base commit, not the possibly stale local checkout; creation records its cleanup policy for later cleanup.
async function configFor(repo, ref) {
  if (!await git(repo, ['ls-tree', '--name-only', ref, '--', '.cadre/worktree.json'])) return null;
  const text = await git(repo, ['show', `${ref}:.cadre/worktree.json`]);
  const config = JSON.parse(text);
  const paths = (list) => list === undefined || (Array.isArray(list) && list.every((file) => typeof file === 'string' && file && !isAbsolute(file) && inside(repo, resolve(repo, file))));
  if (!config || !['off', 'on-merge'].includes(config.cleanup ?? 'off') || (config.merge !== undefined && !['operator', 'reviewer'].includes(config.merge))
    || (config.setup !== undefined && typeof config.setup !== 'string')
    || !paths(config.copy) || !paths(config.disposable)
    // Entries become `:(exclude,glob)` pathspecs: magic prefixes and trailing slashes would silently match nothing.
    || config.disposable?.some((glob) => glob.startsWith(':') || glob.endsWith('/'))) throw new Error('invalid worktree config');
  return config;
}
async function ignored(path, exclusions = []) {
  const files = (await git(path, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', '.', ':(exclude)node_modules', ...exclusions])).split('\0').filter(Boolean);
  const nodeModules = resolve(path, 'node_modules');
  const info = await lstat(nodeModules).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  if (info && !await git(path, ['ls-files', '--', 'node_modules'])
    && (await exec('git', ['-C', path, 'check-ignore', '--', 'node_modules'])).code === 0) files.push('node_modules');
  else if (info?.isSymbolicLink() && !inside(path, await realpath(nodeModules))) files.push('node_modules');
  return files;
}
const markerPath = async (path) => resolve(path, await git(path, ['rev-parse', '--git-dir']), 'cadre-room.json');

export async function createManagedWorktree({ repo, branch, base, roomId, baseDir = managedWorktreeBase, setupTimeoutMs = 120000 }) {
  repo = await git(repo, ['rev-parse', '--show-toplevel']);
  if (!roomId || !branch || branch.startsWith('-') || base?.startsWith('-')) throw new Error('invalid worktree arguments');
  await git(repo, ['check-ref-format', '--branch', branch]);
  await git(repo, ['fetch', 'origin']);
  base ||= (await resolveOriginBaseRef(repo)).baseRef;
  const baseHead = await git(repo, ['rev-parse', '--verify', `${base}^{commit}`]);
  const config = await configFor(repo, baseHead);
  if (!config) throw new Error(`${repo} has no .cadre/worktree.json at ${base}; managed worktrees require the repo to opt in`);
  const path = resolve(baseDir, roomId, safeWorktreeName(repo));
  if (!inside(baseDir, path) || !inside(resolve(baseDir, roomId), path)) throw new Error('invalid room id');
  await mkdir(dirname(path), { recursive: true });
  await git(repo, ['worktree', 'add', '--lock', '--reason', `cadre room ${roomId}`, '-b', branch, path, baseHead]);
  const metadata = { path, repo, branch, base, baseHead, roomId, cleanup: config.cleanup ?? 'off', merge: config.merge ?? 'operator',
    disposable: config.disposable ?? [] };
  try {
    await writeFile(await markerPath(path), JSON.stringify(metadata));
    for (const file of config.copy || []) {
      await git(repo, ['check-ignore', '--', file]);
      const source = resolve(repo, file), target = resolve(path, file);
      await mkdir(dirname(target), { recursive: true });
      if (!inside(repo, await realpath(source)) || !inside(path, await realpath(dirname(target)))) throw new Error('copy path escapes repository');
      await cp(source, target, { recursive: true, dereference: false });
    }
    if (config.setup) {
      const setup = await exec('timeout', ['-k', '5s', `${setupTimeoutMs / 1000}s`, 'bash', '-c', config.setup], { cwd: path, timeout: setupTimeoutMs + 10000,
        env: { CADRE_WORKTREE_PATH: path, CADRE_REPO_ROOT: repo } });
      if (setup.code !== 0) {
        const reason = setup.code === 124 ? `timed out after ${setupTimeoutMs / 1000}s` : `exited ${setup.code}`;
        throw new Error(`worktree setup failed: ${reason}${setup.stderr.trim() ? `: ${setup.stderr.trim().slice(-500)}` : ''}`);
      }
    }
    metadata.ignoredBaseline = await ignored(path);
    await writeFile(await markerPath(path), JSON.stringify(metadata));
    return metadata;
  } catch (error) {
    try { await rollbackManagedWorktree({ repo, path, branch, baseHead }); }
    catch (rollbackError) { error.rollbackError = rollbackError.message; }
    throw error;
  }
}

async function rollbackManagedWorktree({ repo, path, branch, baseHead }) {
  // Only fresh worktrees with no launched participants use force: setup may leave files.
  await git(repo, ['worktree', 'unlock', path]);
  await unlinkExternalLinks(path);
  await git(repo, ['worktree', 'remove', '--force', path]);
  await git(repo, ['update-ref', '-d', `refs/heads/${branch}`, baseHead]);
  await git(repo, ['worktree', 'prune']);
  await removeEmptyParent(path);
}

async function removeEmptyParent(path) {
  await rmdir(dirname(path)).catch((error) => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  });
}

export async function cleanupManagedWorktree(metadata, { rooms = [], sessions = [], baseDir = managedWorktreeBase, spawnFailed = false } = {}) {
  const keep = (reason) => ({ removed: false, reason, report: `worktree: kept (${reason})` });
  const keepFiles = (reason, files) => keep(`${reason}: ${files.slice(0, 3).join(', ')}${files.length > 3 ? `, ... +${files.length - 3} more` : ''}`);
  try {
    const { path, repo, branch, baseHead, roomId, ignoredBaseline, cleanup, disposable } = metadata || {};
    const missing = ['path', 'repo', 'branch', 'baseHead', 'roomId'].find((key) => !metadata?.[key]) || (!Array.isArray(ignoredBaseline) && 'ignoredBaseline');
    if (missing) return keep(`metadata missing ${missing}`);
    if (!inside(baseDir, path)) return keep('path outside managed base');
    const marker = JSON.parse(await readFile(await markerPath(path), 'utf8').catch((error) => { throw error.code === 'ENOENT' ? new Error('marker missing') : error; }));
    const mismatch = ['path', 'repo', 'branch', 'roomId', 'cleanup', 'baseHead', 'ignoredBaseline', 'disposable'].find((key) => JSON.stringify(marker[key]) !== JSON.stringify(metadata[key]));
    if (mismatch) return keep(`marker mismatch: ${mismatch}`);
    // Undoing an untouched failed spawn is independent of the policy recorded at creation; legacy metadata has none and is kept.
    if (!spawnFailed && cleanup !== 'on-merge') return keep(cleanup ? 'cleanup off' : 'cleanup policy not recorded');
    if (spawnFailed) {
      if (await git(path, ['rev-parse', 'HEAD']) !== baseHead) return keep('local commits after failed spawn');
    } else {
      // Any branch may be checked out; every commit reachable from HEAD must be on some remote-tracking ref.
      await git(repo, ['fetch', '--no-prune', 'origin']);
      if (await git(path, ['log', '--format=%H', 'HEAD', '--not', '--remotes'])) return keep('unpushed commits');
    }
    const busDir = await lstat(resolve(path, '.agent_bus')).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    const ownedBus = (!busDir || (busDir.isDirectory() && !busDir.isSymbolicLink())) && !await git(path, ['ls-files', '--', '.agent_bus']);
    const exclusions = ownedBus ? [':(exclude).agent_bus/hooks', ':(exclude).agent_bus/state'] : [];
    // --no-renames keeps one path per -z entry.
    const status = (await git(path, ['-c', 'status.showUntrackedFiles=all', 'status', '--porcelain', '--untracked-files=all', '--no-renames', '-z', '--', '.', ...exclusions])).split('\0').filter(Boolean);
    const dirty = [];
    for (const entry of status) {
      if (entry === '?? node_modules' && ignoredBaseline.includes('node_modules')
        && (await lstat(resolve(path, 'node_modules'))).isSymbolicLink()
        && !inside(path, await realpath(resolve(path, 'node_modules')))) continue;
      dirty.push(entry.slice(3));
    }
    if (dirty.length) return keepFiles('dirty or untracked files', dirty);
    // Cadre's own state and the disposable globs recorded at creation never block; worktree removal deletes them.
    const disposables = [...(ownedBus ? [':(exclude).agent_bus'] : []), ...(disposable || []).map((glob) => `:(exclude,glob)${glob}`)];
    const newIgnored = (await ignored(path, disposables)).filter((file) => !ignoredBaseline.includes(file));
    if (newIgnored.length) return keepFiles('new ignored files', newIgnored);
    const canonicalPath = await realpath(path);
    const canonicalDir = async (dir) => {
      try { return await realpath(dir); }
      catch (error) { if (error.code !== 'ENOENT') throw error; return resolve(dir); }
    };
    const dirs = [...rooms.filter((room) => room.id !== roomId && room.status === 'open').flatMap((room) =>
      [room.metadata?.worktree?.path, room.projectKey, ...(room.participants || []).map((p) => p.workDir)]),
      ...sessions.filter((session) => session.lifecycle !== 'ended').map((session) => session.workDir)].filter(Boolean);
    for (const dir of dirs) if (inside(canonicalPath, await canonicalDir(dir))) return keep('shared with another room or live session');
    await git(repo, ['worktree', 'unlock', path]);
    try {
      await unlinkExternalLinks(path);
      if (ownedBus) for (const dir of ['hooks', 'state']) await rm(resolve(path, '.agent_bus', dir), { recursive: true, force: true });
      await git(repo, ['worktree', 'remove', path]);
    } catch (error) {
      await git(repo, ['worktree', 'lock', '--reason', `cadre room ${roomId}`, path]);
      throw error;
    }
    // The recorded branch is deleted only at the tip verified to be fully on a remote (or the untouched base after a failed spawn),
    // and never while another worktree has it checked out.
    const tip = spawnFailed ? baseHead : (await exec('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])).stdout.trim();
    const local = spawnFailed || !tip ? { code: 0, stdout: '' } : await exec('git', ['-C', repo, 'log', '--format=%H', tip, '--not', '--remotes']);
    const worktrees = await exec('git', ['-C', repo, 'worktree', 'list', '--porcelain']);
    const kept = !tip ? 'branch missing' : local.code !== 0 || worktrees.code !== 0 ? 'git check failed' : local.stdout ? 'unpushed commits'
      : worktrees.stdout.split('\n').includes(`branch refs/heads/${branch}`) ? 'checked out in another worktree' : '';
    const deletion = kept ? { code: 1, stderr: kept } : await exec('git', ['-C', repo, 'update-ref', '-d', `refs/heads/${branch}`, tip]);
    await git(repo, ['worktree', 'prune']);
    await removeEmptyParent(path);
    return { removed: true, branchKept: deletion.code !== 0, report: `worktree: removed${deletion.code !== 0 ? ` (branch kept: ${deletion.stderr.trim()})` : ''}` };
  } catch (error) { return keep(error.message); }
}

// A failed launch with nothing to resume is history, not a live session in its working directory.
export const isFailedLaunch = (session) => Boolean(session?.launchError) && !session.canResume;

export async function sweepManagedWorktrees({ baseDir = managedWorktreeBase, getRoom, cleanup, log }) {
  let entries;
  try { entries = await readdir(baseDir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const room of entries.filter((entry) => entry.isDirectory())) {
    let repos;
    try { repos = await readdir(resolve(baseDir, room.name), { withFileTypes: true }); }
    catch (error) { log?.warn?.({ room: room.name, error: error.message }, 'Managed worktree orphan kept'); continue; }
    for (const repo of repos) {
      if (!repo.isDirectory()) continue;
      const path = resolve(baseDir, room.name, repo.name);
      try {
        const metadata = JSON.parse(await readFile(await markerPath(path), 'utf8'));
        const thread = getRoom(metadata.roomId);
        if (metadata.path !== path || metadata.roomId !== room.name || thread?.status === 'open') continue;
        if (thread && !thread.metadata?.worktree) throw new Error('missing room worktree metadata');
        const result = await cleanup(thread?.metadata?.worktree || metadata);
        log?.info?.({ path, report: result.report }, 'Managed worktree orphan sweep');
      } catch (error) { log?.warn?.({ path, error: error.message }, 'Managed worktree orphan kept'); }
    }
  }
}

async function unlinkExternalLinks(path) {
  for (const entry of await readdir(path)) {
    const file = resolve(path, entry);
    if ((await lstat(file)).isSymbolicLink() && !inside(path, await realpath(file))
      && !await git(path, ['ls-files', '-z', '--', entry])) await unlink(file);
  }
}
