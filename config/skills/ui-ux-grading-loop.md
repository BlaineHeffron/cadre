---
description: Direct a UI/UX improvement loop: blind cross-provider graders score an app against three competitors from screenshots, workers redesign until it meets the bar in every category.
---

# UI/UX Grading Loop

You direct a closed loop that makes a web app's UI at least as good as three competitors. Three graders from different providers score screenshots of the target and the competitors blind, a design worker closes the gaps, and the loop repeats until the target meets the bar in every category. A collab pair then ports the result into one reviewed PR.

You are the **director**. Workers design, capture and grade; you brief them, check their files, decide, and report. Every screenshot, CSS edit and score comes from a worker session. Your context holds the contract, the ledger and the scorecards.

## Contract you start from

The operator gives you a short contract. Write it to `<run>/contract.md` before anything else. It names:

1. **Target:** the app and the pages or screens to grade.
2. **How to reach it:** repo and build/serve command, or a URL; how to get a realistic state (fixtures, demo account, seed script).
3. **Widths:** default 1440, 1280 and 390.
4. **Brand constraints:** palette, type, tone, aesthetic direction to keep.
5. **Competitor space:** the product category and audience, and how competitor images are sourced (default: official screenshots of the working app).
6. **Where work ships:** repo, base branch, PR title prefix.
7. **Must not touch:** files, content, copy, checkouts, production.
8. **Run folder:** default `~/projects/<target>-uiux/`.
9. **Report to:** the operator's queue, or a parent coordinator's session id.

If 1, 2, 6 or 7 is missing, file one queue item asking for it and wait. Fill the rest with the defaults and record them in the contract.

## Roles

| Role | How it runs | Job |
|---|---|---|
| **Director** (you) | coordinator profile | Contract, rubric freeze, competitor pick, bar, round decisions, stop decision, queue items, report. |
| **Design/capture worker** | One Claude Opus session (`spawn_session`, provider `claude`, model `claude-opus-5-5`, `returnResults: true`), kept for the whole run in its own worktree | Owns the browser profile and the capture harness. Sources competitors, captures and masks the target, builds each round's blind inputs, and runs the CSS/markup iteration loop. |
| **Grading sub-coordinator** | Claude Haiku 5.5 (`claude`, `claude-haiku-5-5`, `returnResults: true`, `mcpProfile: "dueno-full"`), fresh each round | Spawns three fresh graders, waits on their files, validates, ends them, returns one result. Never reads or interprets scores. |
| **Graders** (3 per round, fresh each round) | Opus 5.5 (`claude`, `claude-opus-5-5`), Grok 4.7 (`xai`, `grok-4.7`), Gemini 4 Neon (`agy`, `gemini-4-neon-high`) | Score every lettered site on the rubric, from screenshots only, blind to each other. |
| **Port-and-PR pair** | `spawn_collab_session`: implementer and reviewer in one room, the profile's default pairing | Port the worker's final design diff onto a fresh branch from the contract's base, open the PR, review it. |

Check the model ids against `monitor_list_agent_providers` before the first spawn. If a provider is disabled, use Claude Opus for that grader seat and note it in the ledger and report.

## Hard rules

- **Round 0 comes first.** The target is graded unmodified before any design change. The worker's first jobs are the harness, the competitor sources and the round 0 captures; it starts redesigning only after you send it the round 0 scorecard.
- **The rubric is frozen** before round 0: its sha256 is in `rubric.sha256` and in every grader prompt. A changed rubric voids every score; only the operator may change it.
- **Blind.** Graders see letters, never names. Logos, product names and wordmarks are boxed over in every image, competitors' included. Filenames carry only page and width. The letter key lives in `<run>/keys/`, outside every folder a grader reads. Reshuffle letters every round.
- **Screenshots only.** Graders get the rubric, the grader brief and the `inputs/` folder. No URLs, repo, source, brand names, previous scores or design notes.
- **Privacy.** Competitor material comes from public pages only: screenshots on help-center, docs, app-store or marketing pages, or live public pages. No accounts, logins, trials or paywalls. Every competitor image has a row in `calibration/sources.tsv`. Mask PII in target captures before they reach `inputs/`: names, emails, phone numbers, addresses, account ids, real customer data. Prefer fixture data; otherwise box over it. Captures of the target and competitors stay in the run folder and are never committed.
- **Fixed captures.** The capture recipe in `captures/recipe.md` is frozen with round 0. A change after round 0 is a ledger line, and the worker either re-captures every earlier round from its candidate sha with the new recipe, or the report marks those rounds not comparable for the pages it changed.
- **Contract scope.** Design only: layout, spacing, typography, colour, imagery treatment, navigation presentation, accessibility. Copy, content, data, prices and claims stay as they are; when a fix needs new copy or assets, file it as a question. Brand constraints bind every round.
- **Decisions go to the Command Queue,** one per item, with options and a recommended default (see the coordinator profile). No merges, publishes or deploys; the PR stays open for the operator.
- **Ledger.** Keep `<run>/ledger.md`: a State block kept current (round, candidate sha, open sessions, open queue items) and one dated line per event. It is your memory across compactions.

## Steps

1. **Contract and run folder.** Write `contract.md`, the run-folder layout below and `ledger.md`. Done when every contract field is filled or queued.
2. **Freeze the rubric.** Copy the default rubric below into `rubric.md`, adapting only the product noun and widths, unless the contract supplies one. Write `grader-brief.md` and `subcoord-brief.md` from the briefs below, and `blind.py` and `scorecard.py` from the code below. Record `sha256sum rubric.md > rubric.sha256`.
3. **Spawn the design/capture worker** with the contract, the worker brief below and its first job: build the capture harness, write `captures/recipe.md`, capture the unmodified target at every width (masked), and shortlist six competitors with `sources.tsv` rows. End your turn and wait for its result.
4. **Pick three competitors and gate their sources.** Pick the three closest in product category and audience. Check each one's `sources.tsv` rows against the contract: a public URL per image, a `kind` that matches its source page, and an image for every page the target has at every width. An image of another kind than the contract asked for is a substitution; a missing page or width is a gap. A competitor with a gap is still graded but sets no bar (step 6); round 0 needs at least one gap-free competitor, so re-source or replace until there is one. If there are substitutions or gaps, queue one item listing them per competitor with the options (accept, re-source, replace) and wait for the answer before round 0. The worker then freezes the images in `calibration/competitors/<name>/`; they are never re-captured.
5. **Round 0.** Tell the worker to build `rounds/r0/inputs/` and `keys/r0-key.tsv` (blind build below). Check the file counts, that no name appears in any path under `rounds/`, and on one image per letter that no logo or product name shows. Spawn a fresh grading sub-coordinator with the filled-in brief. End your turn and wait.
6. **Scorecard.** Run `python3 <run>/scorecard.py N` from `<run>`. The bar for a category is the pooled mean, across every grader in rounds 0..N, of the competitors with no gap; the script prints the ones it left out. The `render` column names competitors with marketing renders that score at or above the bar in that category; a render is not a working app, so say so wherever that bar is reported. The target's score is its mean across this round's graders. A category passes when the target is at or above the bar. Write `rounds/rN/scorecard.tsv`. Read the per-grader spread before naming a gap: one grader alone can hold a category down.
7. **Iterate.** Send the worker the scorecard path, the failing categories with gaps, and the merged suggestions for the target's letter (`suggestions-*.md`). It makes one coherent change targeting the largest gaps, desktop and mobile together, captures it, and returns `candidate <sha> ready`. If a category drops from the previous round, ask the worker what in its diff caused it before the next round.
8. **Rescore** (steps 5–6 with N+1, a fresh sub-coordinator and fresh graders, the same frozen competitor images and rubric). Repeat 7–8 until every category passes.
9. **Round cap.** Default 5 rounds after round 0. At the cap with categories still failing, queue one decision: stop and report, or one **escalation round** (one more iteration on the remaining gaps, graded by six graders: two fresh sessions per model). After the escalation round, go to step 10 whatever the result.
10. **Port and PR.** Spawn the port-and-PR pair with: the worker's design branch and final sha, the contract's base branch and must-not-touch list, the PR title, and the checks to run. The reviewer checks visual parity (the worker captures the PR head at every width and compares with the last graded candidate), no content changes, brand constraints and the repo's tests. If the PR head differs visibly from the graded candidate, run one more round on the PR head. Wait for the reviewer's DIRECTOR REPORT.
11. **Report** (below), then end every session you spawned (`monitor_terminate_session`), or list their ids in the report if you can't. Queue the PR for the operator's merge decision.

## Run folder

```
<run>/
  contract.md  ledger.md  report.md
  rubric.md  rubric.sha256  grader-brief.md  subcoord-brief.md
  blind.py  scorecard.py
  calibration/sources.tsv
  calibration/competitors/<name>/<page>-<width>.png   frozen after step 4
  captures/recipe.md                                  frozen with round 0
  captures/rN/<page>-<width>.png                      target, masked
  keys/rN-key.tsv                                     letter<TAB>name; never under rounds/
  rounds/rN/inputs/<letter>/<page>-<width>.png        the only images graders see
  rounds/rN/scores-<grader>.tsv  rounds/rN/suggestions-<grader>.md
  rounds/rN/scorecard.tsv
```

`<grader>` is `opus`, `grok` or `gemini` (`-1`/`-2` suffixes in an escalation round). The target's name in keys is `target`.

**`sources.tsv`**, tab-separated, header `name	width	file	source_url	kind	notes`. `kind` is `official-screenshot` (the working app, from help-center, docs or app-store pages), `marketing-render` (a hero or feature image, possibly staged or composited) or `live-public-page`. `notes` says what the image shows, the source resolution, and any crop or downscale.

**`scores-<grader>.tsv`**, tab-separated UTF-8, header exactly `site	category	score	reason`, one row per letter × category, integer score 1–10, a non-empty reason with no tabs or newlines.

**`suggestions-<grader>.md`**: a `## Site <letter>` heading per site, up to five concrete visual fixes each, most important first.

**`scorecard.tsv`**, header `category	target	bar	gap	pass	render`, one row per category, means to two decimals, `pass` is `yes` or `no`, `render` a comma-separated list or empty.

## Blind build

`<run>/blind.py`; the worker runs it from `<run>` as `python3 blind.py N <competitor> <competitor> <competitor>`:

```python
import random, shutil, sys
from pathlib import Path
N, comps = int(sys.argv[1]), sys.argv[2:5]
SRC = {'target': f'captures/r{N}', **{c: f'calibration/competitors/{c}' for c in comps}}
names = list(SRC); random.SystemRandom().shuffle(names)
key = dict(zip('ABCD', names))
out = Path(f'rounds/r{N}/inputs'); shutil.rmtree(out, ignore_errors=True)
for letter, name in key.items():
    shutil.copytree(SRC[name], out / letter)
Path('keys').mkdir(exist_ok=True)
Path(f'keys/r{N}-key.tsv').write_text(''.join(f'{l}\t{n}\n' for l, n in key.items()))
```

## Scorecard

`<run>/scorecard.py`; you run it from `<run>` as `python3 scorecard.py N`:

```python
import csv, glob, statistics as st, sys
from pathlib import Path
N = int(sys.argv[1])
def rows(r):
    key = dict(csv.reader(open(f'keys/r{r}-key.tsv'), delimiter='\t'))
    for f in glob.glob(f'rounds/r{r}/scores-*.tsv'):
        for row in csv.DictReader(open(f), delimiter='\t'):
            yield key[row['site']], row['category'], int(row['score'])
shots = lambda d: {p.name for p in Path(d).glob('*.png')}
comps = {n for r in range(N + 1) for n, _, _ in rows(r)} - {'target'}
full = {n for n in comps if shots(f'captures/r{N}') <= shots(f'calibration/competitors/{n}')}
renders = {r['name'] for r in csv.DictReader(open('calibration/sources.tsv'), delimiter='\t') if r['kind'] == 'marketing-render'}
cats = sorted({c for _, c, _ in rows(N)})
pooled = [(n, c, s) for r in range(N + 1) for n, c, s in rows(r) if n in full]
cur = [(c, s) for n, c, s in rows(N) if n == 'target']
with open(f'rounds/r{N}/scorecard.tsv', 'w') as out:
    out.write('category\ttarget\tbar\tgap\tpass\trender\n')
    for c in cats:
        t = st.mean(s for k, s in cur if k == c); b = st.mean(s for _, k, s in pooled if k == c)
        up = sorted(m for m in full & renders if st.mean(s for n, k, s in pooled if n == m and k == c) >= b)
        out.write(f'{c}\t{t:.2f}\t{b:.2f}\t{t - b:+.2f}\t{"yes" if t >= b else "no"}\t{",".join(up)}\n')
print(open(f'rounds/r{N}/scorecard.tsv').read())
print('left out of the bar (gaps):', sorted(comps - full))
```

## Design/capture worker brief

> You are the design and capture worker in a UI/UX grading loop for <target>. The director, <session id>, sends you one job at a time; finish it and end your turn with a one-paragraph result naming the files you wrote. The contract is `<run>/contract.md`; its brand constraints and must-not-touch list bind every job.
> - **Workspace.** Work in your own worktree from the contract's base branch. Serve and capture locally on unused ports with side effects off; stop only processes you started, and stop them before you end each job.
> - **Capture harness.** A headless Chromium script (playwright-core) that captures every contract page at every width into a given folder. Fixed viewport, light theme, fixed locale and timezone; dismiss cookie banners and pop-ups the same way every time; wait for the page to settle and re-shoot until two frames match. Log gaps and dismissals. Two runs on one commit must look identical. Write the recipe to `captures/recipe.md` (per page: how the state is reached, viewport or full page, what is in frame, at each width); after round 0, change it only with the director's approval. If the app's state needs a login, use fixtures or a demo account from the contract, never a real one.
> - **Masking.** Box over PII (names, emails, phones, addresses, account ids, real customer data) in every target capture before it leaves `captures/`, and over logos, product names and wordmarks in every target and competitor image when you write it.
> - **Competitors.** Public pages only, sourced as the contract asks (default: official screenshots of the working app), else live public pages. No accounts, logins or trials. Set `kind` by the source page: `official-screenshot` from help-center, docs or app-store pages, `marketing-render` for any image from a marketing page, `live-public-page` for your own capture. Cover every page the target has at every width; report substitutions and gaps rather than filling them with another screen. Crop to the app screen, scale to each width without upscaling past the source, name files `<page>-<width>.png`, and write one `sources.tsv` row per image.
> - **Blind build.** From `<run>`, run `python3 blind.py N <competitor> <competitor> <competitor>` for the round the director names.
> - **Iteration.** Make one coherent design change per round targeting the failing categories and the recurring suggestions, desktop and mobile together. Design only; copy, content and data stay as they are, and any fix that needs new copy or assets goes in your result as a question. Commit to your design branch, capture the candidate into `captures/rN/`, and return `candidate <sha> ready` with the categories it targets.

## Grading sub-coordinator brief (Haiku)

Spawn it with `spawn_session` (`claude`, `claude-haiku-5-5`, `returnResults: true`, `mcpProfile: "dueno-full"`, workDir `<run>/rounds/rN`) and this brief, filled in:

> You run grading for round N of a UI/UX grading loop. You never grade, read scores or interpret them.
> 1. Check `monitor_list_agent_providers`. For each seat, spawn one fresh grader with `spawn_session` (no `returnResults`, no `parentThreadId`, workDir `<run>/rounds/rN`): agy `gemini-4-neon-high` (gemini), xai `grok-4.7` (grok), claude `claude-opus-5-5` (opus). If agy is unavailable, use a second xai or claude grader in that seat; if another provider is disabled, spawn claude `claude-opus-5-5` there. Say so in your result. Each initialPrompt: "Read <run>/grader-brief.md and follow it. INPUTS=<run>/rounds/rN/inputs. RUBRIC=<run>/rubric.md (sha256 <sha>). Letters: <letters>. SCORES=<run>/rounds/rN/scores-<grader>.tsv. SUGGESTIONS=<run>/rounds/rN/suggestions-<grader>.md." Tell them nothing else.
> 2. **Don't wait for grader messages;** the xai and agy graders may not send them. Start one background Bash loop (`run_in_background`) that checks every 5 minutes until all three score files exist and kept the same size across one check, with a 90-minute cap, then exits. End your turn; you are woken when it exits. Never poll in the foreground.
> 3. Validate each scores file: header exactly `site	category	score	reason`; one row per letter × category (<category keys>); integer scores 1–10; a non-empty reason. For a file missing or invalid at the cap, end that grader, spawn a fresh one in its seat once, and run one more background wait with a 45-minute cap.
> 4. End every grader you spawned with `monitor_terminate_session`, only after step 3 is finished. If you can't, list their ids.
> 5. Your final message is returned to the director: per-file status (valid, or invalid and why), row counts, grader session ids and providers, anything substituted or re-spawned, termination results. Then stop.

## Grader brief

> You are grading the UI of <product noun> from screenshots. Each site is a folder in INPUTS named by a letter; files are named `<page>-<width>.png`. Some images are official product screenshots and some are live captures; grade the design you can see, not resolution or cropping. Boxed-over or placeholder text is intentional.
> 1. Read RUBRIC; its sha256 must match the one in your prompt.
> 2. Look at every image of every site.
> 3. Write SCORES (tab-separated, UTF-8): header exactly `site	category	score	reason`, then one row per site × category, integer 1–10, a short concrete reason naming what you see, no tabs or newlines inside it.
> 4. Write SUGGESTIONS (Markdown): a `## Site <letter>` heading per site with up to five concrete visual fixes, most important first.
> 5. Read only INPUTS, RUBRIC and this brief. Don't browse the web or read other graders' files. Write both files, then finish.

## Default rubric

> Score each category 1–10 for the site as a whole, from the screenshots at every width. Anchors are for 2, 5 and 8; 10 is the best <product noun> UI you have seen. Give one short, concrete reason per score. Grade the visible design only: not the data shown, brand logos, or features the screenshots can't show.
>
> 1. **Visual hierarchy** (`visual_hierarchy`): 2 = no focal point, everything competes; 5 = main heading obvious but secondary information competes or is buried; 8 = the eye moves from the most important item and the primary action to supporting detail.
> 2. **Layout and spacing** (`layout_spacing`): 2 = disjointed blocks, inconsistent widths and gaps, misaligned edges; 5 = mostly aligned, some awkward gaps or width jumps; 8 = one grid and content width, rhythmic spacing, sections read as one page.
> 3. **Typography and readability** (`typography`): 2 = small, low-contrast or cramped text, long lines, text over busy imagery; 5 = readable with some cramped or inconsistent type; 8 = clear type scale, comfortable line length and height, consistent weights.
> 4. **Responsiveness** (`responsiveness`): 2 = broken or overflowing at some width, horizontal scroll, overlap; 5 = works at every width but mobile is a squeezed desktop; 8 = each width uses its space well, a deliberate mobile layout, the header leaves room for content, nothing clips.
> 5. **Task and navigation clarity** (`task_clarity`): 2 = unclear what to do next or where things are; 5 = tasks findable but status or next step takes effort; 8 = obvious next action, visible status, current location and navigation always clear.
> 6. **Consistency and polish** (`brand_polish`): 2 = generic or inconsistent styling, visual glitches; 5 = coherent with some unstyled or off-brand elements; 8 = one palette and component system across pages, details feel finished and on-brand.
> 7. **Accessibility** (`accessibility`): 2 = low contrast, tiny targets, no visible state or focus cues; 5 = mostly adequate contrast, some small targets or weak cues; 8 = strong contrast, ~44px touch targets on mobile, visible selected and focus states, status never by colour alone.

## Report

Write `<run>/report.md` and send its path and a one-paragraph summary to whoever the contract names:

- the score table: every category with round 0, final, bar, final gap and pass, plus the number of rounds run;
- the per-grader spread for any category within 0.3 of the bar (grader noise is about ±0.3);
- the PR link, head sha and the reviewer's verdict;
- screenshot paths: round 0 and final captures at every width for each page;
- competitors with their `sources.tsv` rows, the operator's answer on substitutions and gaps, bars set by marketing renders, recipe changes and rounds marked not comparable, grader substitutions, and open questions (copy, assets, failing categories).

## Lessons from earlier runs

- A director that captured and redesigned itself, before round 0 existed, left no baseline to measure against and no context for directing. Round 0 first; workers do the work.
- Grok and Gemini graders finish without messaging; waiting on their DMs stalled one run for 3 hours. Gemini can take 10+ minutes; ending graders on a short timer lost finished work. Wait on files, terminate after validation.
- Scores for frozen competitor images drifted up to 0.7 between rounds. Grading the competitors every round and pooling them is what keeps the bar steady and the letters meaningful.
- One strict grader can hold a category down for many rounds (Opus on polish). Check the spread before spending a round on a gap.
- In one run, three of four competitors were live captures and the gaps surfaced only after grading; logos showed in round 0; the polish bar came from marketing renders and was never reached; the 390 recipe changed between rounds.
- Capture harnesses break when a redesign renames the control they click. Have the worker check its capture log every round.
- `monitor_run_agent_task` failed for Claude sessions; use `spawn_session`. Spawned sessions get only the agent-bus tools (rooms, DMs, tasks) unless spawned with `mcpProfile: "dueno-full"`, so a sub-coordinator on the default profile can't spawn or end graders. You have full tools under the coordinator profile.
- Workers and reviewers left local servers running. Make stopping them part of each job.
