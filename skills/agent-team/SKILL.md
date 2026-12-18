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
2. `team_plan_propose` takes `tasks`: unique `key`, `subject`, `description`, optional acyclic `blocked_by` keys, `write_scopes`, `verify_cmd`, `review_model`, `max_review_rounds`. Keep ≤256 tasks, ≤400 KiB. Agree on checks, artifact paths and review roles before dispatch. Field names are plain JSON keys per level: quotes are JSON syntax, not part of a key; never stringify nested objects or add quotes inside key names. After a failed proposal, do not retry blindly: read `team_plan_get` (read-only) and use the draft's actual `revision` to decide; never propose while a draft exists. `subject` is a title, not a label: previews show `key · subject` and approval copies it verbatim; do not repeat the `key` prefix; keep deliberate repetition, historical titles and stable task IDs.
3. Present the exact revision for approval. Only the Lead calls `team_plan_decide` with the latest `expected_revision`, `decision: approve|reject`, caller and role. In `strict` send `confirmed_by_user: true` only after explicit human confirmation of that decision. Default `follow-host` uses host permissions; `auto` approves proposals directly. Never bypass a requested review or change modes without a direct user request.
4. Draft/rejected plans block task mutations, external spawn and native binding. Rejected drafts can be revised. Approval atomically creates pending tasks, is terminal, starts nobody. Use materialized task IDs, not draft keys.

## Task loop and recovery

- List (`ready`, `status`, `owner` or `unowned`; follow `next_cursor`, limit 100), get the task, then `team_task_update` with `task_id`, current `expected_revision`, `action: claim`, and your own identity. Claim only ready pending tasks. Recheck prerequisites before resuming/completing, especially after upstream reopen.
- Work within scope. Save progress with `edit` + `output` (max 16,384 characters). `release` returns work to the pool. Lead-only `reassign` starts ready work for another owner; inspect `handoff` and existing files before continuing. Use `set_dependencies` for DAG changes. Deleted IDs are never reused.
- **Truncated output**: Generate long text or large args in small chunks from the start. Treat output as truncated only when host/tool explicitly reports it (`truncated`/`*_truncated` flag, truncation marker or output-limit stop), not because content is long. Before resuming, re-read target and state; continue in small non-overlapping chunks and verify what exists so nothing is written twice. Task turns, file bytes and model output are distinct caps; never raise budgets/caps/defaults for truncation.
- Complete with the latest revision and concrete `output`: what changed, checks and results, unresolved risks, and artifact references. On failed verification, stale revision or uncertain persistence, re-read before retrying. Do not loop on a failing check. On `TEAM_STATE_CORRUPT`, stop and report; never delete or rewrite the journal.
- **No reviewer at this entry point** (`TEAM_REVIEW_EXECUTOR_UNAVAILABLE`): task stays in progress. Re-read; save only missing evidence and paths once (`edit` or `--board progress`). Stop even if saving fails; send the Lead the task ID, latest revision, paths and error. No `complete` retry, transport switch, role change or disabling review. Lead: verify the handoff, use an already authorized review-capable path, or report the blocker.
- **Submitted is not accepted.** Require `accepted: true` on this revision before starting dependents, merging or announcing success. Keep author, verification and verdict evidence separate. Require a normal final reply starting with `APPROVED:` and evidence or `CHANGES_REQUESTED (P1):` and fixes; missing, conflicting or truncated replies fail. For a held submission with no active reviewer, get an independent review. Lead records it via `team_task_update`, `action: "review"`, latest `expected_revision`, `review_verdict: "approved" | "changes_requested"` and `review_output`.
- `reopen` invalidates the old review. Review the new submission independently; never apply an earlier verdict to a later revision. The Lead checks evidence, outstanding reviews and every teammate before reporting completion.

## Artifact-first handoff

Write long findings, logs or reports to a scoped file, preferably `.agent-team/artifacts/<board_id>/report.md`. Use project paths for source files. Keep chat short: conclusion, next action, where to look. Never hand off secrets or full transcripts.

Pass `artifact_paths` on `team_task_update` to persist merged, deduplicated references. With direct messaging, external members can send `team_member_message` with one exact `to_member_id`, `message`, optional `task_id` and `artifact_paths`. A message is not a task update or file transfer. Use up to 8 workspace-relative file paths, each 1–240 chars; no absolute paths, `..`, control characters or links outside the workspace. Name the producing worktree if changes are unmerged.

## Dispatch and wakeup

- **Native**: stage `team-worker` / `team-reviewer` via `invoke_subagent`; tell them to await a start message. Native roles inherit the current model by default, not fixed tiers; explicit user requirements prevail. If the requested or inherited model is unsupported, unavailable or unconfirmed, report and ask the user to confirm; never silently substitute or promise arbitrary overrides. Same-model construction and review stay separate. Bind the returned conversation UUID via `team_native_bind` with `member_id` and role before `send_message`. Never invent IDs or mine session metadata. If unavailable, use board state. Give each teammate its task ID, caller and installed CLI fallback entry.
- **External**: bind the real Lead UUID when available. Use `team_external_list_models` and obtain user approval for the specific project, model alias and endpoint origin before sending project data. `team_external_spawn` is asynchronous. Choose a unique name even after `kill`. Restrict `allowed_tools` to the minimum; they intersect the model allowlist. External board tools fix caller, role, workspace and board; omit those.
- **Wait**: message teammates; task changes don't wake them. For automatic wakeup, end your turn only when the server reports a healthy `team-wake` consumer, this board's Lead is bound, alerts/gaps (incl. `unconfirmed_wakes`) handled, and only waiting remains; no host timers, alarms or scheduled checks as fallback; never sleep, busy-wait or poll. Explicit user-requested scheduled tasks remain. Otherwise/degraded use `team_external_wait` (`any`/`all`, 120s default/170s max); handle alerts/gaps; may return immediately; no busy-poll.
- **Budgets**: read `team_external_status` first; compare `prompt_usage`/`budget.exhausted` to lifetime `usage`. Defaults: 60 coding / 30 read-only turns, subject to runtime policy. `team_external_message` supports steering, follow-up or `continue_turns`. A turn grant buys no tokens or dollars: get explicit authorization before `continue_tokens`/`continue_cost_usd`. Missing prices are not free. Never use a new prompt to circumvent a paused budget. A grant does not clear verification or review failures.
- **Review**: use a fresh read-only reviewer with the task goal, artifacts, scoped diff and verification results. Manual review uses a separate task; never edit audited files. `workspace_mode: "worktree"` requires Git and does not auto-merge. Check diff/merge preflight before explicit integration. Preserve unmerged, dirty or still-used trees.

## Trust boundaries

Configure providers globally in `~/.gemini/config/agent-team/models.json`. A workspace `.agent-team/models.json` cannot change a global alias’s URL or credentials; new workspace aliases may use host env vars only for origin/variable pairs explicitly configured globally. Never put credentials in chat, request keys or switch endpoints silently. Restart MCP after environment changes.


External models see prompts, tasks, messages and tool results. Workspace tools constrain paths but are not an OS sandbox. Use relative paths; respect protected state, VCS and credential files. Allow `run_command` only in trusted workspaces with explicit opt-in. Keep host controls and advisory lifecycle Hooks on.

## Pixel avatar topology

Open the right-side Aux Pane, `team_ui_open` (`ui://task-board`), or the full-page **Plugins → Agent Team**. The board combines state and activity. For avatar packs, UI tokens and rendering see `references/ui-and-avatars.md`.

## Troubleshooting

Native teammates without MCP use the installed `--board` CLI under the existing sandbox. See `references/hooks-and-cli.md` for exact commands, Hooks, plan conflicts, provider errors and recovery.
