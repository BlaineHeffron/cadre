import test from 'node:test';
import assert from 'node:assert/strict';
import { exec } from '../lib/exec.mjs';

test('a command exiting before consuming stdin reports its exit without an unhandled EPIPE', async () => {
  for (let i = 0; i < 5; i++) {
    const result = await exec('false', [], { input: 'x'.repeat(16000) });
    assert.equal(result.code, 1);
  }
});
