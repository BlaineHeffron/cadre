import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const adapter = new URL('../fixtures/mcp/rkb-adapter.mjs', import.meta.url).pathname;

export async function git(cwd, ...args) {
  await promisify(execFile)('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args]);
}

/** Two synthetic projects in one store, plus real git repositories to map to them. */
export async function createRkbFixture() {
  const root = await mkdtemp(join(tmpdir(), 'cadre-rkb-'));
  const home = join(root, 'private-store');
  const mcpPath = join(root, 'rkb-mcp');
  const projectMapFile = join(root, 'projects.json');
  await mkdir(home);
  await writeFile(join(home, 'alpha.txt'), 'alpha-note');
  await writeFile(join(home, 'beta.txt'), 'beta-note');
  await writeFile(mcpPath, `#!/bin/sh\nexec '${process.execPath}' '${adapter}' "$@"\n`, { mode: 0o755 });
  return {
    root,
    rkb: { mcpPath, home, projectMapFile },
    map: (projects, writeProjects) => writeFile(projectMapFile, JSON.stringify({ version: 1, projects, writeProjects }), { mode: 0o600 }),
    mode: (value) => writeFile(join(home, 'mode'), value),
    async repo(name) {
      const dir = join(root, name);
      await mkdir(dir, { recursive: true });
      await git(dir, 'init', '-q');
      await git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
      return dir;
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
