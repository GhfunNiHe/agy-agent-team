---
name: agent-team
description: >-
  Coordinate native and optional third-party Antigravity teammates on a
  persistent task board. Use for /agent-team or parallel work needing plan
  approval, dependencies, scoped edits and evidence-based handoffs.
---

# Agent Team Protocol (v1.0.1)

## Identity and tools

Use the actual absolute Antigravity `workspace_root` (not the plugin folder), a stable `board_id` (default `default`) and one `caller` per member. Only the Lead can be `caller_role: "lead"`. Reuse the same board across turns and restarts. If unsure, ask; never guess or create a replacement board.

The `task-board` MCP server has four eager tools: `team_task_list`, `team_task_get`, `team_task_create`, `team_task_update`. Use exact host-declared names. For lazy tools (`team_plan_*`, `team_external_*`, `team_native_bind`, `team_ui_open`, etc.), check the active server name, read `<app-data-dir>/mcp/<serverName>/<toolName>.json` and use `call_mcp_tool`. Never add MCP names to native subagent allowlists.

## Plan-before-execution approval

1. Read the existing board and `team_plan_get`. Propose a new plan only on a board without task history. Split writes into disjoint workspace-relative `write_scopes`; overlaps are warnings, not locks.
2. `team_plan_propose` takes `tasks` with unique `key`, `subject`, `description`, optional acyclic `blocked_by` keys, `write_scopes`, `verify_cmd`, `review_model`, `max_review_rounds`. Max 256 tasks / 400 KiB. Agree on checks, artifacts and review. On failure, use `team_plan_get` (read-only); never re-propose over a draft. See [plan payload notes](references/hooks-and-cli.md#plan-payload-notes).
3. In `strict`, direct the user to approve or reject in the board UI and wait; no chat confirmation or model decision substitutes. Show every task’s full description, dependencies, write scopes, verification command and timeout, and review settings at the same revision. Counts alone are insufficient; refresh on missing details, load failure or a stale revision. In `follow-host` (default), the Lead uses `team_plan_decide` with the latest `expected_revision`, `decision: approve|reject`, caller and role, subject to host authorization. `auto` approves on proposal. Never bypass review or change modes for the user.
4. Draft/rejected plans block task mutations, external spawn and native binding. Revise rejected drafts. Approval atomically creates pending tasks and starts nobody. Use materialized task IDs, not draft keys.

## Task loop and recovery

- List (`ready`, `status`, `owner` or `unowned`; follow `next_cursor`, limit 100), get, then `team_task_update` with `task_id`, latest `expected_revision`, `action: claim` and your identity. Claim only ready pending tasks; recheck prerequisites before resuming/completing, especially after upstream `reopen`.
- Stay in scope. Save `edit` + `output` (max 16,384 chars). `release` returns work to the pool. Lead-only `reassign` hands off ready work; inspect `handoff` and existing files. Use `set_dependencies` for DAG changes. Deleted IDs are never reused.
- **Truncated output**: Use small chunks, and on explicit truncation re-read and resume without duplicating work or raising caps. See [truncation recovery](references/hooks-and-cli.md#truncation-recovery).
- Complete at the latest revision with `output`: changes, verification, risks and artifacts. Re-read before retrying after failed verification, stale revision or uncertain persistence. Do not loop on failures. On `TEAM_STATE_CORRUPT`, stop and report; preserve the journal.
- **No reviewer at this entry point** (`TEAM_REVIEW_EXECUTOR_UNAVAILABLE`): task stays in progress. Re-read; save only missing evidence and paths once (`edit` or `--board progress`). Stop even if saving fails; send the Lead the task ID, latest revision, paths and error. No `complete` retry, transport switch, role change or disabling review. Lead: verify the handoff, use an already authorized review-capable path, or report the blocker.
- **Submitted is not accepted.** Require `accepted: true` at this revision before releasing dependents, merging or reporting success. Separate author, verification and verdict evidence. Independent review replies start with `APPROVED:` and evidence or `CHANGES_REQUESTED (P1):` and fixes; missing, conflicting or truncated replies fail. Follow `review_hint`: in `strict`, direct the user to the board UI only for server-confirmed `manual_required`. `active` or `unknown` blocks human review; wait or report the blocker. Never record a human verdict by proxy. Non-strict model verdicts are not human review.
- `reopen` invalidates review; review the new revision independently. The Lead checks the evidence, outstanding reviews and all teammates before reporting completion.

## Artifact-first handoff

Write long reports to scoped files (prefer `.agent-team/artifacts/<board_id>/report.md`); use project paths for source. Keep chat to conclusions, next steps and references. Never share secrets or full transcripts.

Use `artifact_paths` on `team_task_update` for deduplicated references. External members can send `team_member_message` with exact `to_member_id`, `message`, optional `task_id` and `artifact_paths`; messages neither update tasks nor transfer files. Up to 8 workspace-relative file paths, 1–240 chars each; no absolute paths, `..`, controls or links outside the workspace. Name the unmerged worktree.

## Dispatch and wakeup

- **Native**: stage `team-worker` / `team-reviewer` via `invoke_subagent` and tell them to wait for a start message. Ask if the requested or inherited model is unsupported, unavailable or unconfirmed; never substitute silently. Same-model construction and review stay separate. Use `team_native_bind` with the real conversation UUID, `member_id` and role before messaging. If unavailable use board state; never invent or mine IDs. Give task ID, caller and the installed CLI fallback entry.
- **External**: bind the real Lead UUID when available. Use `team_external_list_models`; before sharing data, get user approval for project, model alias and endpoint origin. `team_external_spawn` is async; choose a unique name even after `kill`. Minimize `allowed_tools` (intersects the model allowlist). Omit caller, role, workspace and board: runtime fixes them.
- **Wait**: Message teammates; task changes do not wake them. For automatic wakeup, end your turn only when the server reports a healthy `team-wake` consumer, this board's Lead is bound, alerts/gaps (incl. `unconfirmed_wakes`) handled, and only waiting remains; no host timers, alarms or scheduled checks as fallback; never sleep, busy-wait or poll. Explicit user-requested scheduled tasks remain. Otherwise/degraded use `team_external_wait` (`any`/`all`, 120s default/170s max); handle alerts/gaps; may return immediately; no busy-poll.
- **Budgets**: use `team_external_status`; compare `prompt_usage`/`budget.exhausted` with lifetime `usage`. Defaults: 60 coding / 30 read-only turns, subject to policy. Use `team_external_message` for steering, follow-up or `continue_turns`. Explicitly authorize `continue_tokens`/`continue_cost_usd`; missing prices are not free. Never bypass a budget with a new prompt. Grants do not clear verification or review failures.
- **Review**: give a fresh read-only reviewer the goal, artifacts, scoped diff and checks; never edit audited files. `workspace_mode: "worktree"` needs Git and does not auto-merge. Check diff/preflight before integrating. Preserve unmerged, dirty or in-use trees.

## Trust boundaries

Only a valid `AGENT_TEAM_APPROVAL_MODE` explicitly set by the user or trusted host in the MCP process may lower global `strict`. Its value does not prove its source; never read it from project files or requests. If unset: global `strict` floor, then project, global, default `follow-host`. Empty/invalid env or invalid/unreadable files report errors and stay `strict` without fallback, even with otherwise valid settings. Missing files or unset modes are not errors. See [approval configuration](references/hooks-and-cli.md#approval-configuration-and-decision-source).

UI audit source identifies the MCP App or Sidecar route, not a natural person’s identity or click. SEC-002A closure requires verifying on the real Antigravity host that ordinary model tools cannot execute UI-only writes (`team_ui_approval_save`, `team_ui_plan_decide`, `team_ui_task_review`). Local automation cannot replace this pending check. SEC-002B excludes plugin tampering by same-account processes with arbitrary shell or disk-write access, and strong identity or natural-person guarantees.

Configure providers globally in `~/.gemini/config/agent-team/models.json`. Workspace `.agent-team/models.json` cannot change global alias URLs or credentials; new aliases may use host env vars only for origin/variable pairs explicitly configured globally. Never ask for or share keys in chat or silently switch endpoints. Restart MCP after env changes.


External models see prompts, tasks, messages and tool results. Workspace tools constrain paths, not OS access. Use relative paths and protect state, VCS and credentials. Enable `run_command` only for trusted projects with explicit opt-in. Keep host controls and advisory Hooks on.

## Pixel avatar topology

Open the right-side Aux Pane, `team_ui_open` (`ui://task-board`), or the full-page **Plugins → Agent Team**. The board combines state and activity. For avatar packs, UI tokens and rendering see `references/ui-and-avatars.md`.

## Troubleshooting

Native teammates without MCP use the installed `--board` CLI in their existing sandbox. See [CLI, Hooks and recovery](references/hooks-and-cli.md).
