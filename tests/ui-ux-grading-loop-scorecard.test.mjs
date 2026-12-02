import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const skill = await readFile(new URL('../config/skills/ui-ux-grading-loop.md', import.meta.url), 'utf8');
const scorecard = skill.split('## Scorecard')[1].split('```python\n')[1].split('```')[0];

async function put(root, path, body = '') {
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), body);
}

describe('ui-ux-grading-loop scorecard.py', () => {
  it('sets the bar from gap-free competitors and flags marketing renders above it', async () => {
    const run = await mkdtemp(join(tmpdir(), 'uiux-run-'));
    const pages = ['overview-1440.png', 'overview-390.png'];
    for (const p of pages) {
      await put(run, `captures/r0/${p}`);
      await put(run, `calibration/competitors/live/${p}`);
      await put(run, `calibration/competitors/render/${p}`);
    }
    await put(run, 'calibration/competitors/gappy/overview-1440.png');
    await put(run, 'calibration/sources.tsv', 'name\twidth\tfile\tsource_url\tkind\tnotes\n'
      + 'live\t1440\tf\tu\tlive-public-page\tn\n'
      + 'render\t1440\tf\tu\tmarketing-render\tn\n'
      + 'gappy\t1440\tf\tu\tofficial-screenshot\tn\n');
    await put(run, 'keys/r0-key.tsv', 'A\ttarget\nB\tlive\nC\trender\nD\tgappy\n');
    const scores = { A: [6, 6], B: [5, 8], C: [9, 6], D: [10, 10] };
    await put(run, 'rounds/r0/scores-opus.tsv', 'site\tcategory\tscore\treason\n'
      + Object.entries(scores).flatMap(([site, [polish, typo]]) => [
        `${site}\tbrand_polish\t${polish}\tr\n`, `${site}\ttypography\t${typo}\tr\n`]).join(''));
    await put(run, 'scorecard.py', scorecard);

    const stdout = execFileSync('python3', ['-I', 'scorecard.py', '0'], { cwd: run, encoding: 'utf8' });

    assert.equal(await readFile(join(run, 'rounds/r0/scorecard.tsv'), 'utf8'),
      'category\ttarget\tbar\tgap\tpass\trender\n'
      + 'brand_polish\t6.00\t7.00\t-1.00\tno\trender\n'
      + 'typography\t6.00\t7.00\t-1.00\tno\t\n');
    assert.match(stdout, /left out of the bar \(gaps\): \['gappy'\]/);
  });

  it('flags a render that alone sets the bar', async () => {
    const run = await mkdtemp(join(tmpdir(), 'uiux-run-'));
    await put(run, 'captures/r0/overview-390.png');
    await put(run, 'calibration/competitors/render/overview-390.png');
    await put(run, 'calibration/competitors/gappy/overview-1440.png');
    await put(run, 'calibration/sources.tsv', 'name\twidth\tfile\tsource_url\tkind\tnotes\n'
      + 'render\t390\tf\tu\tmarketing-render\tn\n');
    await put(run, 'keys/r0-key.tsv', 'A\ttarget\nB\trender\nC\tgappy\n');
    await put(run, 'rounds/r0/scores-opus.tsv', 'site\tcategory\tscore\treason\n'
      + 'A\tbrand_polish\t6\tr\nB\tbrand_polish\t9\tr\nC\tbrand_polish\t10\tr\n');
    await put(run, 'scorecard.py', scorecard);

    execFileSync('python3', ['-I', 'scorecard.py', '0'], { cwd: run, encoding: 'utf8' });

    assert.equal(await readFile(join(run, 'rounds/r0/scorecard.tsv'), 'utf8'),
      'category\ttarget\tbar\tgap\tpass\trender\nbrand_polish\t6.00\t9.00\t-3.00\tno\trender\n');
  });
});
