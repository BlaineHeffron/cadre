import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

describe('agent session content ordering', () => {
  it('does not let the initial HTTP response replace newer realtime history', async () => {
    const page = await readFile('public/pages/agent-session-detail.mjs', 'utf8');

    assert.match(page, /const initialLines = (?:feed \|\| )?shouldReduceNetworkActivity\(\) \? INITIAL_LINES : FULL_LINES/);
    assert.match(page, /loadContent\(id, initialLines, descriptor/);
    assert.match(page, /\}, \{ lines: initialLines \}\)/);
    assert.match(page, /const requestRevision = state\.value\.contentRevision/);
  });
});
