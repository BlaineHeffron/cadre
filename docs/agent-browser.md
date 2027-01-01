# Agent browser

Off by default. The operator turns it on per session, from the session's **Actions** menu or the **Browser** field of a new session, and stops it from the same menu. Turning it on, reading its state and stopping it need a dashboard sign-in; a bare bearer token is refused. That is not a boundary against whoever holds `AUTH_TOKEN`: it is the sign-in credential, and tmux agents can inherit it from Cadre's environment.

| Engine | Window | Setup |
|---|---|---|
| `obscura` | none (default) | Downloaded on first use: release v0.3.0, SHA-256 verified, into the state directory |
| `chromium` | on the operator's desktop | `node node_modules/playwright-core/cli.js install chromium` |
| `firefox` | on the operator's desktop | `node node_modules/playwright-core/cli.js install firefox` |

The Playwright builds go to `~/.cache/ms-playwright`, not `node_modules`. `CHROMIUM_BIN` replaces the Playwright Chromium.

The session is sent a `curl` command for a private Unix socket (`goto`, `screenshot`, `snapshot`, `click`, `type`, `scroll`), so no tools are added to any session. Each enable has its own key, which the command carries; the socket refuses requests without it. This does not isolate sessions that run as the same operating-system user: they can read each other's transcripts, process arguments and profiles.

The browser processes get desktop and runtime environment variables only, not Cadre's tokens or provider keys.

Each session has its own profile, action log (`actions.log`; typed text is recorded as a length and errors as a status) and screenshots under `<state dir>/browser/<kind>-<id>/`. Deleting the session removes the profile. Stopping the browser, closing its window, restarting Cadre or the end of the session's process stops it; the profile stays for the next enable.

Not available for sessions on another machine, nono-sandboxed sessions or `codex-app-server`. The socket is in `XDG_RUNTIME_DIR`; without one it falls back to `/tmp`, which DeepSeek's sandbox hides.
