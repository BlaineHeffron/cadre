# Cadre

Cadre is a self-hosted control plane for running, coordinating and monitoring
coding-agent sessions. It launches Claude Code, Codex and Pi sessions on your
own machine, lets them talk to each other through an agent bus, and gives you
one web dashboard (and optionally Telegram) to watch and steer them.

It is a single Node.js service (Fastify + Preact) that serves the UI and API,
keeps state on local disk (optionally Postgres), and runs agents in tmux or
through structured runtimes.

## Features

- **Agent sessions**: spawn, attach to, message and terminate Claude Code,
  Codex and Pi sessions from the UI or API, with per-session working
  directories and managed git worktrees.
- **Agent bus**: persistent collaboration rooms and direct messages between
  agents, exposed to sessions over MCP. Collab and conference threads can
  bootstrap several participants at once.
- **Coordinators and scheduled agents**: authenticated sessions can spawn child
  sessions and loops; scheduled agents run prompts on an interval. Tick
  **Coordinator** when spawning (or pass `promptProfile: "coordinator"`) to add
  a system prompt that sends the session's decisions to the Queue.
- **MCP catalog**: a capability catalog of MCP servers and profiles, selectable
  per session, with a built-in OAuth broker for remote servers.
- **Launch skills**: reusable prompt snippets inserted at launch, from the
  stock `config/skills`, custom read-only directories, and a writable local
  overlay edited in the UI.
- **Prompt profiles**: named system-prompt profiles, extendable from a private
  file. Built-in profiles name roles, not models; keep a model roster in your
  private file.
- **Telegram remote control**: relay session output to Telegram topics and
  reply from your phone.
- **Monitoring dashboard**: session state, decision queue, fleet deployments,
  health and ops metrics, and production controls (kill switches, backups).

## Coordinators and the human queue

A coordinator session plans the work, spawns child sessions and reviews what
they return. It can still ask you things in chat, but its prompt tells it to
send decisions to the Command Queue instead, so they don't get lost in agent
traffic. Each decision becomes one standalone question, filed with the
`monitor_add_human_queue_item` MCP tool, with answer options when the choices
are clear. With `passThrough: true` your answer goes straight to the session
that asked. The prompt also keeps progress updates out of the queue, so it
holds only decisions, failures the agent cannot recover from, and risks you
should know about. While a question is open, the coordinator is told to keep
working on everything that does not depend on it, and to take the safe default
if you dismiss the question.

![Command Queue with open coordinator decisions, each with answer buttons](docs/images/command-queue.png)

The Agents view lists every session across providers with its live status, next to the selected session's transcript and composer.

![Agents view: Claude and Grok sessions with their status, and a coordinator transcript](docs/images/agents.png)

Children report back through agent rooms and DMs: a coordinator gives an
implementer a task contract, a reviewer on another provider checks the result,
and the merge goes to the queue.

Each message from another agent arrives wrapped in a `[ROOM_MESSAGE …]` or
`[DM …]` header that names the room and the sender. Your input arrives plain.
That way a coordinator always knows whether it is reading a sub-session or
you, and you can tell the two apart in the transcript.

![Room and DM envelopes compared with plain operator input](docs/images/bus-envelopes.png)

The Command Queue and Agents screenshots come from a live instance (the queue items are mock decisions). The envelope image uses sample data.

## Requirements

- Node.js >= 22.19.0 (see `.node-version`; `npm run check:node` verifies it)
- For spoken replies: [uv](https://docs.astral.sh/uv/) and `ffmpeg`. `scripts/kokoro-tts.py --setup`
  (run by `scripts/server.sh restart`) downloads the
  [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) model (Apache-2.0) and its engine, about 2 GB, to
  `~/.dueno-fleet/tts` and uv's cache; an NVIDIA GPU is used when present, else the CPU.
- `tmux` on `PATH`
- The provider CLIs you plan to use, installed and logged in: `claude`
  (Claude Code), `codex`, `pi` (override the Pi binary with `PI_BIN`), and/or Google's
  Antigravity CLI `agy` (found on `PATH` or in `~/.local/bin`; override with `AGY_BIN`)
- Linux with systemd user services if you want to run it as a service

## Quick start

```bash
git clone https://github.com/BlaineHeffron/cadre.git
cd cadre
npm install
cp .env.example .env
npm run setup            # self-signed certs in certs/ and random AUTH_TOKEN etc. in .env
```

Run a development server with side-effect loops suppressed:

```bash
CADRE_DISABLE_SIDE_EFFECTS=1 \
CADRE_GITHUB_AGENT_POLLER_ENABLED=0 \
CADRE_GITHUB_AGENTS_ENABLED=0 \
CADRE_SCHEDULED_AGENT_PUMP_ENABLED=0 \
TELEGRAM_BRIDGE=0 \
PORT=4400 AGENT_BUS_MCP_HTTP_PORT=8766 \
npm run dev
```

Open `http://127.0.0.1:4400` (or `https://` if you set `TLS_ENABLED=1`) and
sign in with the `AUTH_TOKEN` from `.env`. `npm start` runs without file
watching.

## Configuration

Settings come from environment variables, usually in `.env` (see
`.env.example` and `config.mjs`). Variables use the `CADRE_` prefix. The legacy
`DM_` and `DUENO_` names still work: `DM_X` and `DUENO_X` both read as
`CADRE_X`, and the `CADRE_` name wins if both are set. A few unprefixed names
are shared with the host (`HOST`, `PORT`, `AUTH_TOKEN`, `TLS_ENABLED`,
`TLS_CERT`, `TLS_KEY`, `AGENT_BUS_MCP_HTTP_PORT`).

Runtime state lives in `.dueno/state` under the working directory by default
(`CADRE_STATE_DIR` overrides it). Those paths keep their original names for
compatibility with existing installs.

### Private overlays

Keep personal or organization-specific configuration outside the repo and point
Cadre at it:

| Variable | Purpose |
| --- | --- |
| `CADRE_PROMPT_PROFILES_FILE` | JSON object of extra prompt profiles; `CADRE_PROMPT_PROFILES_JSON` entries merge on top |
| `CADRE_LAUNCH_SKILLS_CUSTOM_DIRS` | Path-delimited, read-only skill directories scanned after the stock skills |
| `CADRE_COMMAND_CENTER_DEPLOYMENT_REGISTRY_PATH` | Deployment registry for the Fleet page |
| `MCP_CAPABILITY_PROFILES_JSON` | Extra MCP capability profiles |
| `CADRE_MCP_SERVER_OVERRIDES_JSON` | Per-server MCP catalog overrides |
| `CADRE_DEFAULT_AGENT_WORKDIR` | Working directory for sessions started without one (default `~/projects/cadre`) |
| `CADRE_CLAUDE_IMPORTS_ALLOWED_ROOTS` | Path-delimited roots where Claude sessions launched by Cadre pre-approve external CLAUDE.md imports (default `~/projects`) |

### Optional integrations

- **Upkeep jobs**: resume sessions after a usage limit or restart, digest what
  landed, clean up merged worktrees, and warn on low disk, without spending
  agent tokens. Only the disk check is on by default; see
  [docs/upkeep.md](docs/upkeep.md).
- **Telegram**: put `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in
  `~/.claude/telegram/config.env`. The bridge runs with the other side-effect
  loops (`TELEGRAM_BRIDGE=0` turns it off); session-output relay is opt-in via
  `CADRE_TELEGRAM_RELAY_ENABLED=1`.
- **GitHub agents**: `CADRE_GITHUB_AGENTS_ENABLED`,
  `CADRE_GITHUB_AGENT_POLLER_ENABLED`, `CADRE_GITHUB_AGENT_REPO_PATHS_JSON`.
- **Third-party MCP servers and OAuth**: see [docs/mcp-servers.md](docs/mcp-servers.md).
- **Postgres state**: set `DATABASE_URL`, then `npm run migrate:postgres-state`.

## Running as a service

`scripts/install-fleet-service.sh` installs a systemd user service that runs
from a separate live checkout (default `<dev clone>-live`, override with
`CADRE_FLEET_LIVE_DIR`) pinned to `origin/main`, plus a daily state-backup
timer. The service listens on `127.0.0.1:4310`; expose it through a private
proxy such as Tailscale Serve rather than the public internet.

```bash
bash scripts/install-fleet-service.sh   # once
bash scripts/server.sh restart           # sync live checkout to origin/main, install, check, restart
bash scripts/server.sh status            # also: start, stop, logs
```

### Phone access

Cadre is an installable PWA. To reach it from a phone on your tailnet:

1. Serve it over HTTPS: `tailscale serve --https=443 http://127.0.0.1:4310`.
2. On a signed-in desktop, open Cadre at the `https://<host>.<tailnet>.ts.net`
   URL, go to Settings, and press **Pair phone**.
3. Scan the QR code (or send yourself the link). The link carries a single-use
   code that expires after 5 minutes, in the URL fragment (`#pair=`), so it
   never reaches the server or its logs. Opening it signs the phone in with the
   normal session cookie.
4. Install: **Share → Add to Home Screen** on iOS Safari, or **Install app** in
   Chrome's menu on Android.

Other reverse proxies must pass the original `Host` header through (nginx:
`proxy_set_header Host $host;`); pairing rejects requests whose `Origin` does
not match `Host`.

## Safety

Cadre's background loops (GitHub pollers, scheduled agents, Telegram bridge,
the agent-bus MCP HTTP listener) act on the outside world. They only run when
`PORT=4310` or when `CADRE_ALLOW_SIDE_EFFECTS=1` is set, and
`CADRE_DISABLE_SIDE_EFFECTS=1` forces them off. When running a second instance
next to a live one, set both `PORT` and `AGENT_BUS_MCP_HTTP_PORT` to unused
values. See [docs/production-controls-runbook.md](docs/production-controls-runbook.md).

## Tests

```bash
npm run check    # syntax check
npm test         # full test suite
node --test tests/<file>.test.mjs
```

Contributor and agent rules are in [AGENTS.md](AGENTS.md).

## Documentation

- [Docs index](docs/README.md)
- [Local development](docs/local-development.md)
- [Agentic architecture](docs/agentic-architecture.md)
- [Agent bus design](docs/agent_bus_design.md) and [agent bus MCP](docs/agent-bus-mcp.md)
- [Durable task API](docs/durable-task-api.md)
- [Third-party MCP servers](docs/mcp-servers.md)
- [Codex plugin selection](docs/codex-plugin-selection.md)
- [DeepSeek harness](docs/deepseek-harness.md)
- [Production controls runbook](docs/production-controls-runbook.md) and [SLOs](docs/production-slos.md)
- [Repo quality check](docs/repo-quality-check.md)

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
