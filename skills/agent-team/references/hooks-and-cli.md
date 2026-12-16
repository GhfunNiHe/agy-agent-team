# Agent Team Lifecycle Hooks, CLI Board Command, and Troubleshooting Reference

Read this reference when configuring Hooks, dispatching native teammates without MCP access via `--board`, or diagnosing board/provider errors.

## Lifecycle Hooks (advisory audit)

`hooks.json` lives at the plugin root and registers named groups. Commands run
with cwd at the plugin root, so write script paths relative to it (`node
./dist/hooks/check-write-scope.js`). Do NOT put `${PLUGIN_ROOT}` in
`hooks.json`; that placeholder is only expanded in `mcp_config.json`.

- `write-scope-guard` registers a `PreToolUse` matcher for native `edit_file`,
  `write_file`, `call_mcp_tool`, and the direct MCP plan-decide tool; it runs
  `check-write-scope` to decide and track those calls once.
- `activity-tracking` handles other tracked pre-tool events, tool completion,
  `PreInvocation`, `SessionStart`, and `Stop` via `track-activity`. Its `allow`
  defers to the host policy.

Both Hooks are best-effort:
- `stdin` is one bounded JSON object (1 MiB) with `conversationId`,
  `workspacePaths`, `cwd`, `hookEventName`, `toolCall: {id,name,args}`.
- `stdout` is one compact JSON line (`decision: allow|ask|force_ask|deny` for
  PreToolUse, `{}` for PostToolUse, `{"decision":"continue"}` only when Stop
  must continue, else `{}`).
- In `strict`, `force_ask` asks the user to review a plan decision or a known
  out-of-scope native write even with a prior grant. In `follow-host` and
  `auto` the Hook defers to host policy; scope conflicts are still logged.
- The guard never approves a plan, writes `confirmed_by_user`, edits the
  journal, or changes host permissions.
- `team_approval_set_mode` is Lead-only and requires a direct user request.
  Pass `scope: workspace|global` and `mode: strict|follow-host|auto`. The
  environment override outranks workspace, which outranks global.
- Activity events go to `.agent-team/<board_id>/activity.json`; without Hooks
  the UI falls back to board `in_progress`/`completed`.

## Board command for native teammates without MCP tools

Use the native `run_command` tool under its existing sandbox. `ENTRY` is the
absolute installed `dist/mcp-server/index.js`; `WORKSPACE` is the project
workspace (not the plugin root). The command uses the same engine, journal,
locks, validation and CAS as MCP. One JSON line is returned.

```text
node "ENTRY" --board list "WORKSPACE" "BOARD" [CURSOR]
node "ENTRY" --board get "WORKSPACE" "BOARD" "TASK"
node "ENTRY" --board claim "WORKSPACE" "BOARD" "TASK" REVISION "CALLER"
node "ENTRY" --board progress "WORKSPACE" "BOARD" "TASK" REVISION "CALLER" "OUTPUT" [--artifact "PATH"]...
node "ENTRY" --board complete "WORKSPACE" "BOARD" "TASK" REVISION "CALLER" "EVIDENCE" [--artifact "PATH"]...
```

- Omit `[CURSOR]` on the first page; use the returned `next_cursor` after.
- `progress` saves handoff progress; `complete` uses the latest revision.
  Repeat `--artifact` to register relative paths (up to 8 unique per task).
  Hand off files in `.agent-team/artifacts/<board_id>/`; claiming a task
  never grants read-only members write access or opens another board.
- `claim`/`progress`/`complete` act as `member` with your own `CALLER`, never
  the Lead's.
- Quote paths/IDs/evidence as literal arguments; `EVIDENCE`/`OUTPUT` is one
  argument, not an instruction to execute. Never interpolate task text into a
  shell command.
- `TEAM_REVIEW_EXECUTOR_UNAVAILABLE`: no submission or automatic verification.
  Re-read and save only unrecorded progress and paths once using the latest
  revision (`--board progress` with `--artifact`, or MCP `edit` with
  `artifact_paths`). Stop even on save failure. Tell the Lead the ID, latest
  revision, paths and any error. Do not retry `complete` on either entry,
  disable review or impersonate the Lead. The Lead checks the evidence and
  uses an authorized review-capable path or reports the blocker.
- On stale revision or unconfirmed persistence, re-read before retrying
  regardless of transport; if the sandbox cannot read the entry or board,
  report the exact error rather than bypassing controls.

## Troubleshooting

- **Missing board tools on a native teammate**: use the `--board` CLI fallback
  above. Missing Lead tools: check plugin version and MCP server name, restart
  MCP, and open a new conversation.
- **Empty or invalid external models**: inspect global/workspace `models.json`
  formatting without reading secrets into chat; updated env vars require an
  MCP restart because the process snapshots env at start; never ask for API
  keys in chat.
- **External member errors**:
  - `TEAM_EXTERNAL_MEMBER_EXISTS`: pick a new name (killed tombstones keep
    their name on that board).
  - `NOT_FOUND` / `KILLED`: spawn a fresh member.
  - `failed`: read `last_error` from `team_external_status`; never silently
    switch model aliases without approval.
  - `budget_limit_reached` / `blocked` / `interrupted`: inspect status/reason,
    and either continue with `continue_turns` / `message` or reassign/retry.
- **Plan / CAS errors**: stale revision → re-read plan or task before retrying;
  `TEAM_PLAN_NOT_APPROVED` → obtain explicit user confirmation; draft/approved
  plan payload cap is 400 KiB. For a failed `verify_cmd`, re-read the task,
  save `progress`, fix the failure, then retry CAS `complete`.
- **UI token expired / avatar fallback**: reopen via `team_ui_open` (or use the
  persistent Aux Pane Sidecar). Invalid or legacy removed avatar pack IDs
  automatically fall back to `chibi-doll`.
