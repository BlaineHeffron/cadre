# Agent browser

Off by default. The operator turns it on per session, from the session's **Actions** menu or the **Browser** field of a new session, and stops it from the same menu. Only a dashboard sign-in can turn it on; agents and bearer tokens cannot.

| Engine | Window | Setup |
|---|---|---|
| `obscura` | none (default) | Downloaded on first use: release v0.3.0, SHA-256 verified, into the state directory |
| `chromium` | on the operator's desktop | `node node_modules/playwright-core/cli.js install chromium` |
| `firefox` | on the operator's desktop | `node node_modules/playwright-core/cli.js install firefox` |

The Playwright builds go to `~/.cache/ms-playwright`, not `node_modules`. `CHROMIUM_BIN` replaces the Playwright Chromium.

The session is sent a `curl` command for a private Unix socket (`goto`, `screenshot`, `snapshot`, `click`, `type`, `scroll`), so no tools are added to any session. The socket does not isolate sessions that run as the same operating-system user from each other.

Each session has its own profile, action log (`actions.log`; typed text is recorded as a length and errors as a status) and screenshots under `<state dir>/browser/<kind>-<id>/`. Deleting the session removes the profile. Stopping the browser, closing its window or restarting Cadre ends it; turn it on again to use it.

Not available for sessions on another machine, nono-sandboxed sessions or `codex-app-server`. The socket is in `XDG_RUNTIME_DIR`; without one it falls back to `/tmp`, which DeepSeek's sandbox hides.
