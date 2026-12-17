---
name: catch-up
description: Use when the user says "catch up" or "catch me up", or asks where a stale session or thread stands.
---

# Catch up

Get the user back into old work with little reading, or show that it is no longer needed. Trust live state, not your memory of this session.

## 1. Is the work still needed?

Use only read-only commands in this step (`git fetch` is fine).

- Find this session's goal, branch, PR and issue from the conversation, `git status` and `gh pr view`.
- `git fetch origin`, then check:
  - Is the PR or issue already merged or closed?
  - Does the problem still exist on the fresh default branch, or was it fixed, removed or made obsolete?
  - Is another PR or session further along? Search with `gh pr list --state all --search "<keywords>"`.

## 2. Verdict

Never do more than read a teammate's PR or branch. Never close a PR or issue, delete a branch or force-push unless the user approves it.

**Continue** when the goal still holds, or when dropping is a borderline call.

- If your branch is behind and the worktree is clean, rebase it on the fresh default branch. If it has uncommitted changes, do not rebase; say so in the brief.
- If a conflict is not mechanical, run `git rebase --abort` and report it.
- If the rebased branch is already pushed, leave the push as the next step for the user to approve.
- If the implementation no longer fits the codebase, do not rebase or rewrite. Propose a small rewrite in the brief and stop.

**Drop** only on clear evidence, such as a merged fix or a removed feature. If a PR or issue is still open, propose closing it:

- In a Cadre session (`$CADRE_SESSION_ID` is set), check `monitor_list_human_queue` for an open item on this, then file one decision with `monitor_add_human_queue_item`:
  - a short `title`, and a `question` that proposes the close with a one-line reason and the PR or issue link
  - `options`: close it, or keep it open
  - `sessionKind: "claude"`, `sessionId`: the value of `$CADRE_SESSION_ID`, `passThrough: true`
- If that tool is unavailable, ask in your reply, or in a collab room with a needs-decision result.
- Outside Cadre, ask the user the same question.
- Take no action until answered, then do only what the answer approves.

## 3. Clean up safely

Once a drop is approved, stop what this session started and no longer needs.

- Stop a process or resource only by the handle recorded when this session launched it (pid, session id, task id). Never find it by port, process name or pattern. No recorded handle means leave it running.
- Leave shared data and uncommitted changes alone.
- List everything you left in the brief.

## 4. Brief

End with plain English the user can read in 15 seconds. No commit logs and no diff play-by-play.

- **What this is:** one sentence on the problem and why it still matters, or why it no longer does.
- **Where it's at:** PR link, CI, review state, and any rebase result.
- **What's left:** real blockers or remaining work, plus anything left running or uncommitted.
- **Next step:** one recommended action or decision.
