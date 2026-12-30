# Personal agent

The **Personal agent** button on the Agents page starts a fresh session with the `personal-agent` prompt profile, as does its panel on the Command Center (Home), which also shows its state and runs voice mode in place. No profile picker or spawn tool offers it, and it refuses another working directory or an isolated worktree. Type to it, or press **Voice mode** on the session page. Edit its prompt in Settings; the rule to confirm a queue answer that merges, deploys or deletes is always appended.

A new session reads the index and the log entries upkeep has not folded in yet. Its memory is a private git repository, `~/projects/cadre-assistant` (`CADRE_PERSONAL_AGENT_DIR`), which is the session's working directory:

| File | Use |
| --- | --- |
| `index.md` | Short capped index, read at every start |
| `projects/<name>.md` | Per-project notes |
| `log/YYYY-MM-DD.md` | Append-only dated log each session adds to |

Where that repository exists and the scheduled-agent pump runs, the task `sched_personal_agent_notes_daily` starts a session every day to fold the log into the notes, prune stale notes and state files, commit and push. Settings → Personal Agent sets its switch, time of day and provider/model, as well as the provider/model of new Personal agent sessions.

It has every Cadre MCP tool. When the operator starts it from the browser, it may also answer operator actions and session prompts, which Cadre refuses other agents. The grant is held in server memory for the session: a resume keeps it, a handoff passes it on, and a Cadre restart drops it, so start a new session after one. Only a granted session shows in the Command Center panel. The rule to confirm a merge, deploy or deletion is part of its prompt only: Cadre does not enforce it, so text the agent reads could steer it past that rule.
