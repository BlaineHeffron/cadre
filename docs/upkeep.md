# Upkeep jobs

Four jobs on the scheduled-agent pump that run code, not an agent, so they spend no tokens. They register at startup only where side-effect loops run (`PORT=4310` or `CADRE_ALLOW_SIDE_EFFECTS=1`) and `CADRE_SCHEDULED_AGENT_PUMP_ENABLED=1`. Results go to the Command Queue, one open item per job.

| Job | Env switch | Default | What it does |
| --- | --- | --- | --- |
| `sched_upkeep_resume` | `CADRE_UPKEEP_RESUME_ENABLED` | off | Resumes sessions stopped by a usage limit or cut off by a restart |
| `sched_upkeep_digest` | `CADRE_UPKEEP_DIGEST_ENABLED` | off | Queues yesterday's merged PRs and deploys, and dismisses the previous digest |
| `sched_upkeep_cleanup` | `CADRE_UPKEEP_CLEANUP_ENABLED` | off | Removes merged worktrees and branches; reports unmerged ones |
| `sched_upkeep_disk` | `CADRE_UPKEEP_DISK_ENABLED` | **on** | Warns when the root filesystem is low |

| Setting | Env | Default |
| --- | --- | --- |
| Resume check interval | `CADRE_UPKEEP_RESUME_INTERVAL_SECONDS` | `60` |
| Local hour of the digest and cleanup | `CADRE_UPKEEP_DAILY_HOUR` | `8` |
| Disk check interval | `CADRE_UPKEEP_DISK_INTERVAL_SECONDS` | `3600` |
| Disk warning threshold, percent free | `CADRE_UPKEEP_DISK_MIN_FREE_PERCENT` | `15` |

Cancelling a task with `POST /api/agents/scheduled/<id>/cancel` also turns it off, and it stays off across restarts. Setting its switch to `0` and restarting removes the task.

## Resume

A session stopped by a usage limit gets one prompt to continue, two minutes after the reset time in the provider's own message (Claude Code may continue by itself at the reset). The stop is read from the hook state (Claude, agy), the hook log (Pi), the last turn's error (structured Codex, DeepSeek) or the last error in the pane (Codex in tmux). A limit without a readable reset time is reported once and not resumed. Codex in tmux does not say when it stopped, so its reset time is counted from when the job first sees the message. A session waiting on a dialog, such as Codex's offer to switch models, is not resumed until the dialog is answered.

Each run saves which sessions are working. The first run after a restart resumes those that are now down with their turn unfinished, on the same conversation, and tells them their last turn was cut off. A session that started working less than one interval before the restart can be missed. DeepSeek cannot reattach to a conversation, so its sessions are only reported. Sessions on other machines are left alone.

## Digest

Covers the repositories registered for GitHub agents (read with `gh`) and the local ones under [Cleanup](#cleanup). A deploy is a changed build: Cadre's own commit, or a fleet deployment's `buildSha`, compared with the last digest. Merges in a repository that could not be read appear in the next digest that can read it.

## Cleanup

Covers the paths in `CADRE_FLEET_HYGIENE_REPO_PATHS_JSON`, else `CADRE_FLEET_REPO_PATHS_JSON` and `CADRE_GITHUB_AGENT_REPO_PATHS_JSON`. A worktree or local branch goes only when its commits are all in origin's default branch and its branch last moved over a day ago. A worktree must also have no session in or below it that is running or can still resume, and no uncommitted, untracked or ignored files outside `.agent_bus/hooks` and `.agent_bus/state`. One kept for ignored files, such as run records, build output or a copied `.env`, is reported. Worktrees are never force-removed.

Never touched: the main worktree, locked worktrees (Cadre's managed ones), detached ones, and any whose path ends in `-live`. A detached worktree with unmerged commits is reported. A squash-merged branch is not an ancestor of the default branch, so it is reported as unmerged. A stopped session that can resume holds its worktree until you delete the session. Sessions count even when their provider is switched off in Settings. If any session list cannot be read, the run deletes nothing.

## Disk

One warning stays open until free space recovers, which dismisses it. If you dismiss it yourself, it returns after a day if the disk is still low.
