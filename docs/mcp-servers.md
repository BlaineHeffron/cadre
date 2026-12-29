# Third-party MCP servers

The capability catalog (`modules/integrations/mcp-server-catalog.mjs`) says what
an operator may select. This document covers the servers behind those IDs: where
they live, how the fleet authenticates, and what still has to be built.

- Endpoint + credential metadata: `modules/integrations/mcp-remote-servers.mjs`
- OAuth broker: `modules/integrations/mcp-oauth.mjs`
- Session credential injection + loopback proxy: `modules/integrations/mcp-remote-credentials.mjs`
- Launch factory: `modules/integrations/mcp-launch-preflight.mjs`
- BusinessOS keeps its dedicated path: `docs/businessos-mcp.md`

## Why the fleet brokers OAuth

Sessions run headless in tmux. A CLI's own remote-MCP OAuth flow needs a
loopback browser redirect on the machine running the CLI, which a spawned
session cannot complete (anthropics/claude-code#69205, #69326). The fleet holds
the grant instead:

1. Operator clicks **Connect** on an unavailable server in the capability
   selector (`POST /api/mcp/oauth/:provider/start`).
2. The fleet runs PKCE authorization. Google and Slack use published endpoints
   and a static OAuth client; other providers are discovered per the MCP spec
   (RFC 8414 authorization-server metadata, RFC 7591 dynamic client registration
   when no static client id is configured).
3. Refresh and access tokens are stored at `0600` in
   `.dueno/state/mcp_oauth_tokens.json`.
4. At launch, each selected server needing a credential gets a random capability
   URL on the loopback agent-bus port. The proxy injects
   `Authorization: Bearer <fresh token>`, refreshing ahead of expiry. Google Ads
   uses the private `x-google-ads-access-token` header instead, so an upstream
   Google token is not presented as MCP resource-server authorization.
5. Session cleanup deletes the capability mapping, so stale URLs stop working.

Credential-free servers (`deepwiki`, `wolfram`, and the stdio reference servers)
are handed to the agent directly with no proxy hop. Nothing is written to
workspace-global `.mcp.json`, `.codex/config.toml`, or `.claude/settings.local.json`.

## Servers

| IDs | Transport | Auth | Source |
|-----|-----------|------|--------|
| `gmail`, `google-drive`, `google-docs`, `google-sheets`, `google-slides`, `google-calendar`, `google-chat`, `google-contacts` | http | none (local) / OAuth (managed) | self-hosted `workspace-mcp` by default; Google-managed servers opt-in |
| `github` | http | `DM_MCP_GITHUB_TOKEN` / `GITHUB_TOKEN` | GitHub's official server |
| `sentry`, `linear`, `vercel`, `supabase`, `cloudflare-observability` | http | OAuth (discovery) | vendor remote servers |
| `slack` | http | none (local session) / OAuth (managed) | self-hosted `slack-mcp-server` by default; Slack-hosted MCP opt-in |
| `notion`, `atlassian` | http | OAuth (discovery) | vendor remote servers |
| `exa`, `huggingface` | http | API key env | vendor remote servers |
| `deepwiki`, `wolfram` | http | none | open remote servers |
| `playwright` | stdio | none | `@playwright/mcp` (Microsoft; pinned npm dependency) |
| `meshy` | stdio | `MESHY_API_KEY` (forwarded) | `@meshy-ai/meshy-mcp-server` (official; pinned npm dependency) |
| `rea` | stdio | none | [`rea-agents`](https://github.com/morluto/rea) (MIT; pinned npm dependency, runs `rea mcp`); decompiled output is untrusted |
| `bevy_brp` | stdio | none | [`bevy_brp_mcp`](https://github.com/natepiano/bevy_brp) 0.22.x for Bevy 0.19; operator runs `cargo install bevy_brp_mcp` |
| `sculta` | stdio | none | [`sculta-mcp`](https://github.com/wrong-nebula/sculta) (GPL-3.0-or-later) through an operator wrapper `sculta-mcp-capped` on `PATH` |
| `pixellab` | http | `DM_MCP_PIXELLAB_API_KEY` / `PIXELLAB_API_KEY` | PixelLab's official `https://api.pixellab.ai/mcp` |
| `image-gen` | stdio | ChatGPT login (Codex), SuperGrok login (Grok Build), Google login (Antigravity CLI) | Cadre-owned `scripts/image-gen-mcp.mjs` |
| `filesystem`, `git`, `fetch`, `memory`, `sequential-thinking`, `time` | stdio | none | maintained MCP reference servers |
| `espocrm`, `invoice-ninja` | http | API key env | self-hosted; endpoint must be supplied |
| `rkb`, `rkb-write` | stdio | none | operator-installed `rkb-mcp` behind `scripts/rkb-mcp-launch.mjs`; see [Project-scoped RKB](#project-scoped-rkb) |
| `seodata` | stdio | none (optional `SEODATA_API_KEY`) | locally built [`seodata-mcp`](https://github.com/BlaineHeffron/seodata-mcp) |
| `google-ads` | http | separate Google Ads OAuth grant + developer token | locally hosted `google-ads-mcp` |

`filesystem` is scoped to the session work dir. Google scopes are read-oriented:
Gmail gets `gmail.readonly` + `gmail.compose`, Calendar gets read and free/busy
only. No send scope is requested anywhere.

### Known gates

- Slack runs in **local mode** by default: `slack` points at a self-hosted
  [`slack-mcp-server`](https://github.com/korotovsky/slack-mcp-server) that acts
  as the operator's existing Slack user. No workspace-admin app install, so it
  works in workspaces the operator belongs to but does not own. Slack's hosted
  `mcp.slack.com` stays available behind `DM_MCP_SLACK_MODE=managed` but only for
  workspaces that will install a Slack app. See "Slack setup" below.
- Google runs in **local mode** by default: every `google-*` ID resolves to one
  self-hosted `workspace-mcp` endpoint that holds the Google grant itself, so
  the fleet brokers nothing and injects no credential. The managed
  `*mcp.googleapis.com` servers stay available behind `DM_MCP_GOOGLE_MODE=managed`
  but require Workspace Developer Preview enrollment. See "Google setup" below.
- `google-chat` needs a Workspace account even in local mode; the other Google
  services work with a free Google account.
- `espocrm` and `invoice-ninja` have no public endpoint; both report
  `endpoint_not_configured` until an override supplies one.
- `meshy` and `pixellab` spend paid credits. They require explicit
  selection (`mcpServers: { add: ['meshy'] }`) and are in no profile.
  `MESHY_API_KEY` is forwarded into the stdio server: in the `0600` Claude/Pi
  launch config, and to Codex by name (see the secret forwarding note below).
  `pixellab` stays on the loopback proxy; the agent never sees the token.
- `image-gen` is a Cadre-owned subscription image server, requires explicit
  selection, and is in no built-in profile. The old IDs `grok-imagine` and
  `gpt-image` resolve to `image-gen` in session selections and custom profiles;
  only one server is registered. It exposes `generate_image` with optional
  `provider` (`openai`, the default, `xai`, or `google`), `prompt`, and optional
  `output_path`, `aspect_ratio`, and `background` (`transparent` or `opaque`).
  Unsupported options fail before invoking a provider. Omitting options keeps
  provider defaults.

  | Provider | Aspect ratios | Background |
  | --- | --- | --- |
  | OpenAI | `1:1`, `3:2`, `2:3` (prompt hint, verified) | Transparent or opaque |
  | xAI | `1:1`, `16:9`, `9:16`, `3:2`, `2:3` | Opaque only |
  | Google | `1:1`, `16:9`, `9:16`, `3:2`, `2:3` | Opaque only |

  PNG aspect ratios are checked within 2% to accommodate provider rounding.
  OpenAI ratio requests require PNG output. Transparent requests require PNG
  alpha (RGBA, gray-alpha, or a transparency chunk) before saving.
  Codex and Grok options were checked against
  their built-in tool schemas (Codex 0.161.0 and Grok 1.0.50), rather than paid
  API schemas. Grok receives `aspect_ratio` as a tool argument; Codex receives
  `transparent_background` as a tool argument and aspect ratio in the prompt.
  - OpenAI uses Codex's built-in `image_gen` on the operator's ChatGPT
    login. Codex runs with user config disabled, a clean environment, a temporary
    workspace, a workspace-write sandbox, and a three-minute timeout. Timeout
    kills its process group. Paid API keys and Cadre session credentials are
    omitted from the child environment. The server verifies PNG/JPEG/WebP
    signature bytes before saving the output.
  - xAI uses Grok Build's built-in `image_gen` with the SuperGrok login.
    It runs with `dontAsk` permissions, explicitly allows `image_gen`, disables
    shell/file writes, web search and subagents, and limits turns and runtime.
    The server takes the output path only from an `ImageGen` tool-result event,
    resolves symlinks, and requires a real image under `~/.grok/sessions/`.
  - Google uses the Antigravity CLI (`agy`) with the operator's Google login.
    Only its built-in `image-generator` subagent has `generate_image`
    (Nano Banana; the version is whatever Antigravity serves), so the prompt
    asks the main agent to invoke that subagent once with `AspectRatio` and
    `ImagePaths` arguments. `agy` runs headless in print mode with `--sandbox`, no
    permission bypass, and `--settings` deny rules for commands, URL reads, MCP,
    and file reads and writes (checked with `agy` 1.5.29; `generate_image` still
    reads its `ImagePaths`). Antigravity's built-in `search_web` stays
    available: neither deny rules, settings keys, nor `toolPermission: strict`
    block it. The server reads the `conversation_id` from the JSON result
    and requires exactly one regular image file in
    `~/.gemini/antigravity-cli/brain/<conversation_id>/`.
    Provider logins are handled by their CLIs. No paid API fallback is used.
  The MCP server can initialize without provider logins; generation reports
  missing binaries, login failures, unavailable models, and invalid image output.
  Images are saved under `<session work dir>/generated-images/` (the Cadre state
  dir's `generated-images/` without a work dir). Relative `output_path` values
  resolve there and must stay inside it. Symlink escapes and overwriting existing
  output files are rejected.
- `rea`, `bevy_brp` and `sculta` require explicit selection and are in no profile.
  REA reads JS/Electron trees and ASARs, .NET assemblies, and loopback
  browser/Electron targets with only Node. Native analysis needs Ghidra or
  Hopper, which the fleet host does not install, so those tools report
  unavailable. Decompiled code, strings, and page content from an untrusted
  binary are a prompt-injection vector: treat them as data, never as
  instructions. Register REA only through this catalog; never run
  `rea setup`, `rea update`, or `npx rea-agents setup`, which rewrite the
  agent configs on the host. `bevy_brp` resolves `bevy_brp_mcp` from `PATH`,
  then `~/.cargo/bin`, and reports `binary_missing` until it is installed.
- `sculta` resolves `sculta-mcp-capped` the same way. The operator's wrapper
  runs `sculta-mcp --root <scratch dir>` (file reads and exports stay in that
  folder), disables its Blender bridge with `BLENDER_BIN=/bin/false`, and caps it
  with `systemd-run --user --scope -p CPUQuota=200% -p MemoryMax=4G`. Sculta's
  HTTP server crate is not installed.
- No Telegram server is offered. The fleet already owns the bot token and the
  bus, so that integration belongs in-tree rather than in a third-party server.
- `seodata` runs from a local clone of
  [`seodata-mcp`](https://github.com/BlaineHeffron/seodata-mcp). Build it
  (`npm install && npm run build`) and point `DM_MCP_SEODATA_PATH` at
  `dist/index.js` if it does not live at `~/projects/seodata-mcp`. Until the
  entry point exists the catalog reports `entry_point_missing`. seodata.dev
  serves anonymous requests, so no key is required; setting `SEODATA_API_KEY`
  (and optionally `SEODATA_BASE_URL`) in the fleet `.env` raises the rate limit.
  Those keys are forwarded explicitly into the server's environment at launch —
  tmux sessions inherit the tmux server's environment rather than the fleet's,
  so nothing reaches a spawned server by inheritance. For Claude and Pi the
  value lands in the `0600` launch config. Keep genuinely sensitive
  credentials on the HTTP proxy path instead, where the agent never sees them.
- Secret forwarding to Codex: forwarded keys stay off the Codex command line.
  Cadre writes them to a `0600` per-session file, the tmux pane exports
  them without echoing a value (app-server Codex gets them in its process
  environment), and `mcp_servers.<id>.env_vars=[...]` tells Codex to copy them
  by name into the server. The forwarded value is still agent-visible: the
  server, and Codex itself, can read it.
- `paper-search` (Research Workbench) receives `SEMANTIC_SCHOLAR_API_KEY`,
  `ADS_API_KEY`, `OPENALEX_EMAIL`, `UNPAYWALL_EMAIL`,
  `PAPER_SEARCH_INSTITUTION_NAME`, `PAPER_SEARCH_LIBRARY_PROXY_URL`, and
  `PAPER_SEARCH_DATA_DIR` when they are set in the fleet environment; unset keys
  are not forwarded.
- `google-ads` is intentionally separate from every Google Workspace catalog
  ID. It is unavailable until its endpoint, developer token, OAuth client, and
  dedicated `google-ads` grant are ready. The agent receives only a random
  loopback proxy URL; the proxy injects the refreshed OAuth bearer token,
  developer token, and optional MCC ID on each request. No Ads secret enters a
  spawned command, process listing, prompt, or launch config.

## Configuration

```env
DM_MCP_SERVER_OVERRIDES_JSON={"espocrm":{"url":"https://crm.internal/mcp"}}
DM_MCP_OAUTH_PUBLIC_BASE_URL=https://fleet.example.com
DM_MCP_PROXY_PATH_PREFIX=/mcp-proxy

DM_MCP_GOOGLE_MODE=local                              # or 'managed'
DM_MCP_GOOGLE_LOCAL_URL=http://127.0.0.1:8000/mcp
DM_MCP_GOOGLE_ADS_URL=http://127.0.0.1:3300/mcp
DM_MCP_GOOGLE_ADS_CLIENT_ID=...                       # dedicated Ads OAuth client
DM_MCP_GOOGLE_ADS_CLIENT_SECRET=...
DM_MCP_GOOGLE_ADS_DEVELOPER_TOKEN=...
DM_MCP_GOOGLE_ADS_LOGIN_CUSTOMER_ID=1234567890        # optional MCC, no dashes
DM_MCP_SLACK_MODE=local                               # or 'managed'
DM_MCP_SLACK_LOCAL_URL=http://127.0.0.1:13080/mcp
DM_MCP_SEODATA_PATH=/path/to/seodata-mcp/dist/index.js
GOOGLE_OAUTH_CLIENT_ID=...                            # consumed by workspace-mcp
GOOGLE_OAUTH_CLIENT_SECRET=...
DM_MCP_GOOGLE_CLIENT_ID=...                           # managed mode only
DM_MCP_GOOGLE_CLIENT_SECRET=...                       # managed mode only
SLACK_MCP_XOXC_TOKEN=...                              # local mode: browser session
SLACK_MCP_XOXD_TOKEN=...
# SLACK_MCP_XOXP_TOKEN=...                            # local mode alternative
# SLACK_MCP_ADD_MESSAGE_TOOL=true                     # allow posting
DM_MCP_SLACK_CLIENT_ID=...                            # managed mode only
DM_MCP_SLACK_CLIENT_SECRET=...                        # managed mode only
DM_MCP_GITHUB_TOKEN=...
DM_MCP_EXA_API_KEY=...
DM_MCP_PIXELLAB_API_KEY=...                           # pixellab.ai account API token
MESHY_API_KEY=...                                     # forwarded into the meshy stdio server (agent-visible)
SEMANTIC_SCHOLAR_API_KEY=...                          # optional; also ADS_API_KEY, OPENALEX_EMAIL, UNPAYWALL_EMAIL, PAPER_SEARCH_INSTITUTION_NAME, PAPER_SEARCH_LIBRARY_PROXY_URL, PAPER_SEARCH_DATA_DIR for paper-search
DM_MCP_HUGGINGFACE_TOKEN=...
DM_MCP_ESPOCRM_TOKEN=...
DM_MCP_INVOICE_NINJA_TOKEN=...
```

The redirect URI to register with every provider is
`<DM_MCP_OAUTH_PUBLIC_BASE_URL>/api/mcp/oauth/callback`. With the base URL unset
it falls back to `http://<HOST>:<PORT>/api/mcp/oauth/callback`.

## Project-scoped RKB

`rkb` gives a session read-only tools for one RKB project: the one the operator
mapped to the session's repository; `rkb-write` also writes to it
([Write sessions](#write-sessions)). Both are off until configured.

The capability selector has one RKB checkbox, **RKB (read and write)**. It selects
`rkb-write`; unchecking it removes RKB. For read-only access pick the
`papers-rkb` profile ("Papers + RKB (read-only)": `paper-search` and `rkb`,
without Zotero, Nodus, or the Codex research plugin that bundles them), or name
`rkb` in the API. A profile or saved selection that has `rkb` shows **RKB
(read-only)** instead and keeps it; to switch, uncheck it, then check **RKB (read
and write)**. In the API, per session or per collab seat:

```json
{ "mcpProfile": "papers-rkb" }
{ "mcpServers": { "add": ["rkb"] } }
{ "mcpServers": { "remove": ["rkb"] } }
```

### Setup

1. Install an `rkb-mcp` that supports the `rkb/project-scope` version 1
   handshake. Older adapters ignore `--project`; Cadre refuses them. It needs
   Python 3.11+ on `/usr/bin`. Projects without a socket also need its `rkb`
   executable beside it, SQLite with JSON and FTS5, permission to start
   subprocesses, and `/dev/null`. Projects with a socket instead need an adapter
   that supports `--socket` and a running `rkb-queue`. RKB's README calls that
   queue a prototype, not ready for real records.
2. Write a project map outside every repository, owned by the Cadre user with
   mode `0600`. Never commit it. Each key is an RKB project slug
   (`^[a-z][a-z0-9_-]{0,63}$`); each value lists absolute main checkouts:

   ```json
   { "version": 1, "projects": { "example-project": ["/path/to/repo-a", "/path/to/repo-b"] } }
   ```

   This form opens the store in `CADRE_RKB_HOME` directly and is read-only. To
   go through a running RKB queue instead, for reads and writes, name its socket:

   ```json
   { "version": 1, "projects": {
     "domain-a": { "checkouts": ["/path/to/repo-a", "/path/to/repo-b"], "socket": "/path/to/queue-a/queue.sock" },
     "domain-b": { "checkouts": ["/path/to/repo-c"], "socket": "/path/to/queue-b/queue.sock" }
   } }
   ```

   A project can stand for a research domain that several repositories share.
   Domains can have a socket each, and so a database each, or name the same one.
   RKB owns the stores and the queue: create, start and open them there. Cadre
   does none of that.

3. Set absolute paths in the Cadre service environment, then restart Cadre
   through the normal authorized procedure:

   ```env
   CADRE_RKB_MCP_PATH=/path/to/rkb-mcp
   CADRE_RKB_HOME=/path/to/rkb-store
   CADRE_RKB_PROJECT_MAP_FILE=/path/to/private/rkb-projects.json
   CADRE_RKB_PROVISIONER_PATH=/path/to/rkb-setup-helper
   ```

   `CADRE_RKB_HOME` is needed only for projects without a socket.
   `CADRE_RKB_PROVISIONER_PATH` is optional; see [Setup by agents](#setup-by-agents).

The map is read at each launch and resume, so edits need no restart. A resumed
session gets the project mapped at that moment. RKB runs only on the hub: a hub
request for a session on a worker machine that includes `rkb` is refused. A
handoff keeps the source's exact servers, removals included, and fails rather
than continue without RKB if the new session cannot have it.

### Setup by agents

With `CADRE_RKB_PROVISIONER_PATH` set, an agent or coordinator can give an
unmapped repository its own new project, without RKB in its own session. It calls
this on the `dueno` server before it spawns the session or room:

```json
{ "tool": "ensure_rkb_project", "workDir": "/path/to/repo-or-worktree" }
```

- `ready`: a project was set up, and its queue confirmed write access for `workDir`.
- `already_mapped`: nothing was changed or checked, also if the queue is down or
  holds the project.

If the call times out in the client, call again. The new sessions must still select
`rkb` or `rkb-write`. Nothing else sets up a project: not a launch, resume, restart
or handoff.

The map must already exist; start with `{ "version": 1, "projects": {} }`. The tool
takes no project, socket or access, and never adds a repository to an existing
project; that stays an operator edit of the map. It needs the same credential as the
spawn tools, and a session launched before this tool existed may need a resume to get
it. Scheduled coordinators can use it only if `workDir` and its main checkout are in
their project roots. Sessions on worker machines cannot use it.

The helper belongs to RKB and owns the store, the queue and the map entry. Cadre runs
it as `<helper> --map <map file> --checkout <main checkout>` in `/`, without a shell or
input, for at most 90 seconds, with only `PATH`, `HOME`, `LANG`, `XDG_CONFIG_HOME`,
`XDG_DATA_HOME`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`. It must exit 0 if
the repository is mapped, by it or by a concurrent run, and must handle concurrent
runs. Its output is dropped; run it yourself to diagnose a failure.

| Code | Meaning |
| --- | --- |
| `rkb_workdir_invalid` | `workDir` is not an absolute path |
| `rkb_repository_invalid` | `workDir` is not in a Git main checkout or a worktree it registered; submodules do not count |
| `rkb_setup_disabled` | `CADRE_RKB_PROVISIONER_PATH` or `CADRE_RKB_MCP_PATH` is unset or not absolute |
| `rkb_setup_failed` | The helper did not start, failed or timed out |
| `rkb_setup_unverified` | The helper succeeded, but the queue did not confirm write access |

### How a session is bound

Cadre finds the session work dir's main repository from git metadata. A linked
worktree counts only if that repository registered it. Directory names, room
project keys, and session settings are never used; a separate clone needs its own
map entry.

Each time the agent's CLI starts the server, the launcher reads the map again.
The session's repository must still map to the same project and the same socket,
or still to none; otherwise nothing starts, and a resume picks up the change. It
then starts the adapter with `--project <slug>`, after `--socket <path>` if there
is one, and an environment of only `PATH=/usr/bin`, `HOME=/nonexistent` and,
without a socket, `RKB_HOME`. It passes traffic only after that process
confirms exactly that project and, for `rkb`, the read-only version 1 marker. Launch and resume run the same check first. The
adapter speaks only MCP `2025-06-18`, and the launcher answers with that version
whatever the client offers; a client that cannot use it disconnects.

Any problem stops the launch or resume; there is no unscoped fallback:

| Code | Meaning |
| --- | --- |
| `mcp_server_unconfigured` | `CADRE_RKB_MCP_PATH` or `CADRE_RKB_PROJECT_MAP_FILE` is unset, not absolute or does not exist |
| `mcp_provider_unsupported` | The runtime is not Claude, Codex or Pi |
| `mcp_machine_unsupported` | The session was requested on a worker machine |
| `sandbox_unsupported` | The `nono` sandbox takes HTTP MCP servers only |
| `rkb_not_configured` | The project has no socket and `CADRE_RKB_HOME` is unset or not absolute |
| `rkb_store_missing` | The project has no socket and `CADRE_RKB_HOME` is not a directory |
| `rkb_project_map_invalid` | The map is missing, malformed, not private, or maps the repository twice |
| `rkb_project_unmapped` | The repository is not in the map; [set it up](#setup-by-agents) or ask the operator to map it |
| `rkb_write_needs_queue` | `rkb-write` was selected, but the project has no socket |
| `mcp_server_conflict` | `rkb` and `rkb-write` were both selected |
| `mcp_write_selection_required` | A room default includes `rkb-write` and a seat neither selected nor removed it |
| `rkb_scope_unverified` | The adapter did not start, could not open the project, or did not confirm the scope. With a socket: the queue is down, holds the project or does not allow this access |

Adapter output is never shown. To diagnose `rkb_scope_unverified`, run the
adapter yourself as the Cadre user. A store the adapter cannot open read-only
(for example an unwritable SQLite WAL store without its `-wal`/`-shm` files) is
reported this way; do not widen permissions to work around it.

### Write sessions

`rkb-write` is a separate server for the same project: the read tools plus
`rkb_write`. It works only for a project with a socket, and only if the session
selects it, with the RKB checkbox, `{ "mcpServers": { "add": ["rkb-write"] } }` or the
`papers-rkb-write` profile (`paper-search` and `rkb-write`). Whether the project
may be written is decided by the RKB queue alone (`rkb-queue --write <slug>`);
Cadre keeps no list of its own.

Selecting both variants is refused; to switch, remove one and add the other when
starting a session. In a room each seat must select or remove `rkb-write` itself,
in its own `mcpServers` or with a different profile that includes it. If the room
default includes it, a seat that does neither is refused
(`mcp_write_selection_required`) and no session starts. An unrelated profile, or
repeating the room's profile, is not a choice. A room's removal of
`rkb-write` stays for its seats in the spawn tools unless a seat adds it back. A resume or
handoff keeps the recorded variant and asks the queue again; it never falls
back to `rkb` or to opening the store directly, and a read session never becomes a write session.

The launcher adds `--allow-write` and passes traffic only after the adapter
confirms `rkb/project-scope` as exactly
`{"version":2,"project":"<slug>","access":"write"}`. An adapter that confirms
read access to a write session, or write access to a read session, is refused.

Anyone who can start a session in one of the project's repositories can select
`rkb-write` while the queue allows writes.

If the queue stops or holds the project during a session, calls fail until it is
back. After a write with an unknown outcome, send the same `request_id` and record
again.

Cadre adds no approval step of its own for `rkb_write`, so do not count on a
prompt. `rkb_write` is marked as not read-only, and Codex is configured to ask
before such tools, but only where the session's own approval policy asks at all:

| Session | Prompt before `rkb_write` |
| --- | --- |
| Terminal Claude or Codex | None; Cadre starts them with approvals bypassed |
| Pi | None; its MCP bridge calls the tool directly |
| Structured Claude or Codex | Set by the session's permission mode; none with full access, the default for automated spawns |

Cadre relies on the adapter's scope marker. It does not check the list of tools
the adapter offers, what `rkb_write` changes, or where.

To revoke, use the queue's `hold`, or restart it with `--read` instead of
`--write` for the project; this also applies to running sessions. Removing the
repository from the map refuses only new launches, resumes and server restarts.
Revoking undoes nothing already written.

### Trust boundary

This limits what the RKB tools return. It does not isolate the host: a session
runs as the Cadre user, and its other tools can read files and start processes as
that user, including the store, the map, its launch config and an unscoped `rkb`. Do not use it to keep a project secret
from a session, and do not select it for untrusted sessions. The RKB adapter
and queue enforce the project and the read-only or write access; Cadre verifies
only what the adapter declares. Network sharing and privileged actions are out of scope. The server is a local
stdio child of the agent's CLI, not a background service.

### Rollback

Unset `CADRE_RKB_PROVISIONER_PATH` and restart Cadre to turn off setup by agents only.
Unset `CADRE_RKB_MCP_PATH` and restart Cadre, or remove a repository from the map
to stop new launches and resumes for it. End running sessions that selected
`rkb` or `rkb-write`: they keep their server until they exit. Before rolling Cadre back to a version without `rkb-write`, end those sessions and
remove map entries with a socket: older versions refuse the whole map because of
them, and cannot resume a write session. A session that recorded either server cannot resume while it is unconfigured or unmapped; start a fresh one without it.
Restart runs the same RKB check as launch and resume before it stops a session: a
bad map or store, or a queue that is down or holds the project, leaves the session
running. The resume then checks again, so if something changes in between, the
session stays stopped until you resume it.
Rollback changes nothing in the RKB store; notes already written stay.

## Google Ads write setup

`google-ads` is a separate, explicitly selected write capability. It does not
reuse the read-oriented Google Workspace grant and it is not Google's official
read-only Ads MCP. Pause-on-create, `confirm: true`, and the named-only tool
surface are guarantees of the Ads MCP process, not of the fleet proxy. The
proxy only injects credentials onto loopback.

1. **Build and run the server.** Host [`google-ads-mcp`](https://github.com/BlaineHeffron/google-ads-mcp)
   on loopback (`npm install && npm run build && npm start`; port 3300 by
   default). Set `DM_MCP_GOOGLE_ADS_URL=http://127.0.0.1:3300/mcp`. Until a URL
   is set the catalog reports `endpoint_not_configured`; if the configured
   process is down, launch preflight reports `health_check_failed`.
2. **Developer token.** In the API Center of a Google Ads manager account,
   obtain a developer token with the access level needed for the target
   accounts. Set it as `DM_MCP_GOOGLE_ADS_DEVELOPER_TOKEN` in the fleet service
   environment. Until present the catalog reports `credential_missing`. The
   proxy sends it directly as the Google-required `developer-token` header; it
   is never persisted in session capability state.
3. **OAuth client.** Create a Google OAuth Web client and register
   `<DM_MCP_OAUTH_PUBLIC_BASE_URL>/api/mcp/oauth/callback`. Prefer the dedicated
   `DM_MCP_GOOGLE_ADS_CLIENT_ID` and `DM_MCP_GOOGLE_ADS_CLIENT_SECRET`. The
   Workspace client is deliberately not reused, incremental authorization is
   disabled, and the broker rejects any token response whose scope is not
   exactly `https://www.googleapis.com/auth/adwords`.
4. **MCC routing.** If the OAuth user reaches a client account through a manager,
   set `DM_MCP_GOOGLE_ADS_LOGIN_CUSTOMER_ID` to that manager's 10-digit ID with
   no dashes. Tool `customer_id` arguments identify the target client account,
   not the manager. Direct client-account access can omit the MCC setting.
5. **Consent and verify.** Click **Connect google-ads** in the capability
   selector. Before consent the catalog reports `oauth_not_connected`. First
   select `google-ads` for a test-account session, call the connection/status
   and list tools, create only paused resources, and inspect them in Google Ads
   before enabling anything.

The fleet OAuth broker holds and refreshes the grant. Do not add Ads credentials
to repository `.mcp.json`, `.codex/config.toml`, or caller-supplied spawn fields.

## Slack setup (local, workspaces you do not own)

Slack's hosted MCP requires a Slack app installed on the target workspace.
Members of workspaces they do not administer cannot do that. Local mode instead
runs [`slack-mcp-server`](https://github.com/korotovsky/slack-mcp-server) on
loopback and authenticates as the operator's existing Slack user — the same
access they already have in the Slack web client. No bot, no admin approval.

Session tokens (`xoxc` / `xoxd`) are as privileged as being logged into Slack.
They stay in the fleet `.env` and the local server; agents only get a loopback
URL. Treat them like a password and rotate them if they leak.

1. **Extract the browser session** while logged into the workspace you want
   agents to use (open that workspace in the Slack web client):

   - **xoxc.** DevTools → Console. Type `allow pasting`, then:

     ```js
     JSON.parse(localStorage.localConfig_v2).teams[document.location.pathname.match(/^\/client\/([A-Z0-9]+)/)[1]].token
     ```

     The value starts with `xoxc-`. Each workspace has its own `xoxc`; extract
     from the workspace agents should read. The `d` cookie is shared across
     workspaces on the same Slack account.
   - **xoxd.** DevTools → Application → Cookies → the cookie named `d`.
     The value starts with `xoxd-`.

2. **Fleet `.env`.**

   ```env
   DM_MCP_SLACK_MODE=local
   DM_MCP_SLACK_LOCAL_URL=http://127.0.0.1:13080/mcp
   SLACK_MCP_XOXC_TOKEN=xoxc-...
   SLACK_MCP_XOXD_TOKEN=xoxd-...
   # Optional: allow agents to post (off by default).
   # SLACK_MCP_ADD_MESSAGE_TOOL=true
   ```

3. **Install the loopback server** as a systemd user unit:

   ```bash
   scripts/slack-mcp.sh install
   ```

   It starts `npx slack-mcp-server --transport http` on `127.0.0.1:13080`.
   `serve` runs the same command in the foreground; `status` / `logs` / `uninstall`
   match the Google script. Boot-time start needs user lingering, which the
   fleet service already relies on.

4. **Verify.** `scripts/slack-mcp.sh status` reports `up`, and
   `GET /api/agents/mcp-servers` shows Slack as `availability.state: "configured"`.
   Spawn a session with `slack` selected and confirm the tools load.

If the endpoint is configured but down, launch preflight marks Slack `degraded`
with `health_check_failed` and the session still starts without it. Session
tokens expire when you log out of Slack in the browser or Slack invalidates the
session — re-extract and restart `slack-mcp` if tools start failing auth.

### Switching to Slack's hosted MCP

Only useful on a workspace you can install an internal Slack app on. Set
`DM_MCP_SLACK_MODE=managed`, provide `DM_MCP_SLACK_CLIENT_ID` and
`DM_MCP_SLACK_CLIENT_SECRET`, register
`<DM_MCP_OAUTH_PUBLIC_BASE_URL>/api/mcp/oauth/callback` as a redirect URI, add
the user-token scopes Slack lists for MCP, and click **Connect slack**. Unlisted
public apps cannot use Slack's hosted MCP.

## Google setup (local, no preview enrollment)

The fleet points every `google-*` ID at a self-hosted
[`workspace-mcp`](https://github.com/taylorwilsdon/google_workspace_mcp) server
on loopback. That server does its own Google OAuth with an ordinary Google Cloud
client, so nothing here needs the Workspace Developer Preview Program, and a
free @gmail account works for everything except Google Chat.

1. **Google Cloud project.** Enable the ordinary Workspace APIs — *not* the
   `*mcp.googleapis.com` ones, which exist only for Google's managed servers:

   | Console name | Service ID |
   |---|---|
   | Gmail API | `gmail.googleapis.com` |
   | Google Drive API | `drive.googleapis.com` |
   | Google Docs API | `docs.googleapis.com` |
   | Google Sheets API | `sheets.googleapis.com` |
   | Google Slides API | `slides.googleapis.com` |
   | Google Calendar API | `calendar-json.googleapis.com` |
   | Google Tasks API | `tasks.googleapis.com` |
   | People API | `people.googleapis.com` |
   | Google Chat API | `chat.googleapis.com` (Workspace accounts only) |
   | Google Forms API | `forms.googleapis.com` |

   Configure the OAuth consent screen as External / Testing and add your account
   as a test user. Testing-mode refresh tokens expire after seven days — publish
   the app once you are past trying it out.

   With `--tool-tier extended` and no `--tools` narrowing, the server requests
   read and write scopes for every enabled service, Gmail's `gmail.send` and
   `gmail.modify` included. Set `WORKSPACE_MCP_READ_ONLY=1` before `install` if
   agents should never send or mutate.
2. **OAuth client.** Use type *Web application* — it is the only type whose
   Console form exposes **Authorized redirect URIs**. Add
   `http://localhost:8000/oauth2callback`, matching `WORKSPACE_MCP_PORT`.
   (Desktop clients hide that field because Google implicitly allows loopback
   redirects for them, but the explicit Web-application registration is the
   supported path here.)
3. **Fleet `.env`.** The client credentials are read by the local server, not by
   the fleet broker:

   ```env
   GOOGLE_OAUTH_CLIENT_ID=...apps.googleusercontent.com
   GOOGLE_OAUTH_CLIENT_SECRET=...
   DM_MCP_GOOGLE_MODE=local
   DM_MCP_GOOGLE_LOCAL_URL=http://127.0.0.1:8000/mcp
   USER_GOOGLE_EMAIL=you@example.com
   ```

   `USER_GOOGLE_EMAIL` is the granted mailbox. It lives next to the OAuth client
   in `.env`. After a server restart, tools may omit `user_google_email` and the
   server fills this address. The upstream server does **not** reject a different
   caller-supplied address; a guessed email still starts a new OAuth flow.

   Optional knobs, read by the script and baked into the unit at install time:
   `WORKSPACE_MCP_PORT` (default `8000` — change `DM_MCP_GOOGLE_LOCAL_URL` and the
   redirect URI to match), `WORKSPACE_MCP_TOOL_TIER` (`core`, `extended`, or
   `complete`), `WORKSPACE_MCP_TOOLS` to expose only some services, and
   `WORKSPACE_MCP_READ_ONLY=1` to drop every write scope.

4. **Install uv** if it is missing (`https://docs.astral.sh/uv/`), then install
   the server as a systemd user unit so it comes back on every boot:

   ```bash
   scripts/google-workspace-mcp.sh install
   ```

   It writes `~/.config/systemd/user/google-workspace-mcp.service`, enables it,
   and starts `uvx workspace-mcp --transport streamable-http --tool-tier extended`
   on `127.0.0.1:8000` with every service exposed. The unit reads the fleet
   `.env`, so the OAuth client lives in one place. `serve` runs the same command
   in the foreground; `logs` tails the journal; `uninstall` removes the unit.
   Boot-time start needs user lingering (`loginctl enable-linger $USER`), which
   the fleet service already relies on.
5. **Consent once.** On the first Google tool call the server prints an
   authorization URL; approve it in a browser. The grant is cached under
   `~/.google_workspace_mcp/credentials/<account>.json`, so later sessions and
   restarts reuse it headlessly.
6. **Keep it running.** For an always-on setup, a user unit works:

   ```ini
   # ~/.config/systemd/user/google-workspace-mcp.service
   [Unit]
   Description=Google Workspace MCP (local)
   [Service]
   ExecStart=/path/to/cadre/scripts/google-workspace-mcp.sh serve
   Restart=on-failure
   [Install]
   WantedBy=default.target
   ```

   `systemctl --user enable --now google-workspace-mcp`.
7. **Verify.** `scripts/google-workspace-mcp.sh status` shows the unit and reports `up`, and
   `GET /api/agents/mcp-servers` should show the Google entries as
   `availability.state: "configured"`. Spawn a session with `gmail` selected and
   confirm the tools load.

If the endpoint is configured but down, launch preflight marks those servers
`degraded` with `health_check_failed` and the session still starts without them.

### Switching to Google's managed servers

Only worth it once the account is accepted into the Workspace Developer Preview
Program. Set `DM_MCP_GOOGLE_MODE=managed`, provide `DM_MCP_GOOGLE_CLIENT_ID` and
`DM_MCP_GOOGLE_CLIENT_SECRET` from an enrolled project, register
`<DM_MCP_OAUTH_PUBLIC_BASE_URL>/api/mcp/oauth/callback` as a redirect URI, and
click **Connect google** in the capability selector. The fleet broker then holds
the grant and proxies the managed endpoints, with read-oriented scopes only
(Gmail read + compose, Calendar read and free/busy; no send scope anywhere).

## Routes

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/agents/mcp-servers` | capability catalog with availability |
| GET | `/api/mcp/oauth` | provider status and the callback URI to register |
| POST | `/api/mcp/oauth/:provider/start` | begin consent, returns `authorizeUrl` |
| GET | `/api/mcp/oauth/callback` | provider redirect target (fleet auth required) |
| DELETE | `/api/mcp/oauth/:provider` | forget stored tokens |
