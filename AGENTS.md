# Cadre

Self-hosted control plane that schedules, runs, and monitors coding-agent sessions. A running instance holds production state and side-effect loops.

Use the terms in `CONTEXT.md`; read `docs/adr/` before reversing a recorded decision.

## Minimize code

Ship the feature with the fewest lines. Add a parallel scope, policy layer, wrapper, or helper only when no existing path can do the job; prefer deleting and reusing over extending.

## Agent-facing text

Prompts, notices and instructions for agents state what is required and its limits, in the fewest words. Leave how to meet them to the agent.

## Safe local execution

- Work in your assigned worktree. If `node_modules` is a shared symlink, reuse it; do not install dependencies there.
- Agent-started smoke servers must not run side-effect loops. Loops run when `PORT=4310` or `CADRE_ALLOW_SIDE_EFFECTS=1`, so start smoke/dev servers with `CADRE_DISABLE_SIDE_EFFECTS=1 CADRE_GITHUB_AGENT_POLLER_ENABLED=0 CADRE_GITHUB_AGENTS_ENABLED=0 CADRE_SCHEDULED_AGENT_PUMP_ENABLED=0 TELEGRAM_BRIDGE=0` and unused `PORT` and `AGENT_BUS_MCP_HTTP_PORT` values, never 4310.
- Never run `tmux kill-server` without an explicit socket. Your pane inherits `$TMUX`, which overrides `TMUX_TMPDIR`, so the command kills production tmux and every agent session. Run test tmux as `env -u TMUX tmux -S <test socket> ...`, including cleanup.
- Logs, operational controls and production behavior: `docs/production-controls-runbook.md` (logs: `#logs`) and `docs/production-slos.md`.

## Merge and deployment invariants

- Finished production work lands on `main`; a merge into an issue or feature branch is not complete or deployed.
- After merge/push, verify `git merge-base --is-ancestor <commit-or-branch> origin/main`.
- Before branch cleanup, audit `git branch -r --no-merged origin/main` and report intentionally unmerged refs.
- Canonical restart: `bash scripts/server.sh restart`. It deploys the live checkout (default: `<dev clone>-live`, override `CADRE_FLEET_LIVE_DIR`) from `origin/main`.
- A feature checkout is never production. Restart or deploy only with explicit authorization.
- For commits and PRs, read `docs/local-development.md#pull-requests`.

## Verification

- Coverage and CRAP improvements must reflect behavior actually exercised: public behavior through real calls, rendering, or interaction, or cohesive pure functions. Never satisfy a quality ratchet with source-text assertions, shape-only harnesses, or mocks of framework/runtime internals.
- Run the narrowest relevant tests, then `npm run check`, then `npm test` once at the end. All must pass; `npm test` is green on main.
- For hermetic test fixtures and headless execution, read `docs/local-development.md#checks`.
