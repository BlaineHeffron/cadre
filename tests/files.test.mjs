import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('Files module', () => {
  let root;
  let app;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'dueno-files-test-'));
    process.env.FILE_BROWSER_ROOT = root;
    app = Fastify({ logger: false });
    const { filesPlugin } = await import('../modules/platform/files.mjs');
    await app.register(filesPlugin);
  });

  afterEach(async () => {
    await app?.close();
    delete process.env.FILE_BROWSER_ROOT;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('should be importable without errors', async () => {
    const mod = await import('../modules/platform/files.mjs');
    assert.equal(typeof mod.filesPlugin, 'function');
  });

  it('reports the allowed root and accepts absolute paths under it', async () => {
    writeFileSync(join(root, 'a.txt'), 'a');
    const inside = await app.inject({ url: `/api/files/info?path=${encodeURIComponent(join(root, 'a.txt'))}` });
    assert.equal(inside.statusCode, 200);
    assert.equal(JSON.parse(inside.body).root, realpathSync(root));
    assert.equal(JSON.parse(inside.body).type, 'file');
    const outside = await app.inject({ url: `/api/files/info?path=${encodeURIComponent('/etc/hostname')}` });
    assert.equal(outside.statusCode, 400);
  });

  it('finds folders by name at any searched depth, shallowest first', async () => {
    for (const dir of ['cadre/tests/unit', 'work/cadre-live', 'other/tests', 'a/b/c/cadre', '.cadre', 'node_modules/cadre']) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    writeFileSync(join(root, 'cadre.txt'), '');
    symlinkSync(tmpdir(), join(root, 'cadre-link'));
    const search = async (q) => {
      const response = await app.inject({ url: `/api/files/folders?q=${encodeURIComponent(q)}` });
      assert.equal(response.statusCode, 200);
      return response.json();
    };
    assert.deepEqual(await search('CADRE'), { root: realpathSync(root), folders: ['cadre', 'work/cadre-live'] });
    assert.deepEqual((await search('cadre/tests')).folders, ['cadre/tests']);
    assert.deepEqual((await search('cad unit')).folders, ['cadre/tests/unit']);
    assert.deepEqual((await search(' ')).folders, []);
    process.env.FILE_BROWSER_ROOT = join(root, 'missing');
    assert.equal((await app.inject({ url: '/api/files/folders?q=cadre' })).statusCode, 404);
  });

  it('uploads a file into the selected directory', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/files/upload',
      payload: {
        path: '',
        filename: 'upload.txt',
        contentBase64: Buffer.from('uploaded content', 'utf8').toString('base64'),
      },
    });

    assert.equal(response.statusCode, 201);
    assert.equal(readFileSync(join(root, 'upload.txt'), 'utf8'), 'uploaded content');
    const payload = JSON.parse(response.body);
    assert.equal(payload.name, 'upload.txt');
    assert.equal(payload.isText, true);
  });

  it('creates a markdown document by default', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/files/document',
      payload: {
        path: '',
        name: 'notes',
        content: '# Notes\n',
      },
    });

    assert.equal(response.statusCode, 201);
    assert.equal(existsSync(join(root, 'notes.md')), true);
    assert.equal(readFileSync(join(root, 'notes.md'), 'utf8'), '# Notes\n');
    const payload = JSON.parse(response.body);
    assert.equal(payload.name, 'notes.md');
  });

  it('does not overwrite existing files by default', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/files/document',
      payload: {
        path: '',
        name: 'duplicate.md',
        content: 'first',
      },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/files/document',
      payload: {
        path: '',
        name: 'duplicate.md',
        content: 'second',
      },
    });

    assert.equal(response.statusCode, 409);
    assert.equal(readFileSync(join(root, 'duplicate.md'), 'utf8'), 'first');
  });

  it('rejects overwrite through a dangling symlink for upload and document', async () => {
    const outside = join(root, '..', `outside-${Date.now()}.txt`);
    const dangling = join(root, 'escape.txt');
    symlinkSync(outside, dangling);
    for (const [url, payload] of [
      ['/api/files/upload', {
        path: '',
        filename: 'escape.txt',
        contentBase64: Buffer.from('pwned', 'utf8').toString('base64'),
        overwrite: true,
      }],
      ['/api/files/document', {
        path: '',
        name: 'escape.txt',
        content: 'pwned',
        overwrite: true,
      }],
    ]) {
      const response = await app.inject({ method: 'POST', url, payload });
      assert.notEqual(response.statusCode, 201, url);
      assert.equal(existsSync(outside), false, url);
    }
  });
});
