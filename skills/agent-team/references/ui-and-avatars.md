# Agent Team UI, Aux Pane Sidecar, and Pixel Avatar Reference

Read this reference when troubleshooting or customizing the `ui://task-board` MCP App, the `team-wake` Aux Pane Web UI Sidecar, or v2 avatar packs.

## MCP App task board (`ui://task-board`) & Aux Pane Sidecar

Resource `ui://task-board`, name `Agent Team`, MIME
`text/html;profile=mcp-app`, served through MCP `resources/read` from
`dist/ui/task-board.html`, at most 10 MiB, symlinks refused, `_meta.ui.csp`
empty (default deny). The same `team_ui_open` tool registers two [Antigravity
entrypoints](https://antigravity.google/docs/mcp-apps/#entrypoints), both titled
**Agent Team**: the right-side Aux Pane (`aux_pane`) beside the conversation
and the standalone full page (`global`) under **Plugins** in the left sidebar.
In a conversation, the Lead can open the side panel for a named board with
`team_ui_open({workspace_root, board_id})`.

Both manual entrypoints pass `{}`. Opening without arguments discovers and
restores only an existing board; it does not create or remember an implicit
default board. The compact result contains `board_id` and an opaque 43-char
`_meta.view_token`, or `needs_selection` without a token. Keep the token out of
model-visible text; the app loads its workspace and board menu privately via
`team_ui_bootstrap`. Switch among listed projects and boards from the top bar,
use **Show Archived** for history or **Retry** to discover again. If there is no board
to restore, specify the project and board explicitly in a conversation.

The full page is outside a conversation. It omits `message` and
`updateModelContext`; the MCP App only enables chat shortcuts and native
member relay when the host advertises `message.text`. There is no automatic
Lead contact or fallback to context updates. The relay draft stays editable
and can be copied into a conversation manually. Live external member actions
continue to use their existing runtime permissions.

When the `agent-team/team-wake` Sidecar is enabled (`has_web_ui: true`;
`ui_config.views[0]` declares `path: "/"`,
`entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE"` and `title: "Agent Team"`,
with `ui_config.display_name: "Agent Team"`), the same UI runs persistently in
the right Aux Pane over loopback HTTP + SSE
(`127.0.0.1:$ANTIGRAVITY_SIDECAR_WEB_PORT`),
auto-follows workspace/theme/conversation changes, and exposes read-only
wide-screen member views (`/member/<boardId>/<memberId>`). Live runtime
actions (`team_ui_member_action`, `team_ui_task_reassign_retry`,
`team_ui_member_switch_model`) remain bound to the MCP process view or Lead.
For the experimental install name `rein1t--agent-team`, the corresponding
unique Sidecar key is `rein1t--agent-team/team-wake`; use it only when actually
installed under that name and do not configure both keys. Marketplace URL
rewriting does not rewrite literal config names.

The hosted snapshot, avatar, and member-action tools require the view token.
Invalid/expired/other-board tokens return compact `isError` text and no data.
The avatar plane and pack preview tools accept an optional numeric `cursor`;
the app follows `nextCursor` to merge subsequent bounded pages. In MCP App
mode, the view polls `team_ui_get_snapshot` every 800ms while visible, pauses
on `document.hidden`, cancels stale responses, and backs off on failure.
The hosted app uses MCP `tools/call`, not a CDN. It renders untrusted text as
`textContent`. When storage is available it remembers display preferences,
not board data or view tokens. Board selection is scoped to the listed roots.
Avatar art comes from
`team_ui_get_avatars` on mounting, board selection or saving avatar settings;
snapshots omit it. Message an external member only when the snapshot says
`can_message` (live external runtime); `kill` requires a human click and inline confirmation;
never auto-message or auto-kill from polling. `team_ui_get_snapshot` also has a
CLI form (`workspace_root`, `board_id?`) returning the same compact
`UiSnapshot` JSON without a token; CLI cannot use tokens.

The bounded snapshot includes nodes, edges, active tasks, an optional plan
summary and `updatedAt`. A draft plan may include a bounded list of task
subjects and optional write scopes. Full descriptions and avatar data are
omitted. Task detail fetches the redacted description with `team_ui_task_diff`
on demand, even outside Git. Worktree paths come only from a bound runtime,
not from guessed paths. Without trustworthy Hook
activity, fall back to board state. The lead is `lead`; an external member is
addressed by `ext:<name>` only while its runtime is live. Message edges last
5s; conflict edges require overlapping scopes of two in-progress tasks. The
snapshot is read-only.

## Display language & i18n preferences

Under **Settings → Appearance & Avatars**, **Display Language** offers
**Follow system (Auto)** (`auto`), **简体中文** (`zh-CN`), and **English** (`en`).
The MCP App and Sidecar share the global preference in
`~/.gemini/config/agent-team/ui-preferences.json`. The MCP App uses the
app-only tools `team_ui_preferences_get` and `team_ui_preferences_save`.
An explicit saved language wins; in Auto, the order is URL `?lang=` →
`hostContext.locale` → browser languages → `zh-CN` fallback. The local storage
key `agent-team.locale` caches the effective locale for the first frame only;
it is not an authoritative preference.

## Pixel avatar topology & v2 packs

One activity source: `.agent-team/<board_id>/activity.json`. External members
write it from `pi-agent-core` `agent.subscribe`; native members write it via
the `track-activity` Hook. `chibi-doll` is the default built-in pack. The
second, `community-vendor-logos` v1.0.0, includes ten vendor PNGs and a
trademark notice. Both are read-only. Avatar resolution supports 10+1
standard model-family keys (`gemini`, `claude`, `openai`, `deepseek`, `kimi`,
`qwen`, `zai`, `grok`, `minimax`, `llama`, `default`) with zero-config global
matching and smooth fallback for stale `activePackId` values (`builtin`,
`style1-bust`, `style2-chibi-doll`, or removed custom packs). Loose assets
merge built-in, global `~/.gemini/config/agent-team/avatars`, and workspace
`.agent-team/avatars`.

**Settings → Appearance & Avatars** provides one active pack selector, nine-state preview,
and global ZIP import. A successful ZIP import installs the pack globally and
activates it immediately (`activate: true`); the UI reports that it is enabled
globally. Packs use `avatar-packs/<id>/pack.json` under either config
directory; see the [avatar pack specification](../../../AVATAR-PACK-SPEC.md). An existing project selection still
overrides the global one. When you switch to a global or built-in pack,
the selector asks before clearing the project selection. The separate
**Clear project override** button clears it without a second confirmation. Both
actions preserve existing bindings. Member, role and `model:<alias>`
mappings still work without per-binding controls. Unbound members fall
back to pack mappings, standard keys and loose assets.

### Local pixelizer script

`node scripts/pixelize-avatars.mjs --input <dir> [--output <dir>] [--size 64]
[--palette 48] [--global]`: `--input` must exist; `--output` defaults to
`<cwd>/.agent-team/avatars` and is exclusive with `--global`
(`~/.gemini/config/agent-team/avatars`); `--size` is 8..128, `--palette` 2..64.
Sources are `<key>.(png|jpg|jpeg|webp)` with key `[a-z0-9][a-z0-9_-]{0,63}`:
center-crop square, rotate, nearest-neighbor to `size×size`, palette quantize,
keep alpha, strip metadata, atomic write `<key>.png`, and update `avatars.json`.
Optional spritesheet sources `<key>-<state>.(png|jpg|jpeg|webp)` must be
horizontal sheets (width = frames×height, frames 2..16); write
`<key>-<state>.png` and `sprites[state]={src,frames,fps:6}`. `avatars.json` is
`{defaultSize, mapping:{key:{mode: single|spritesheet, src, accent, label,
sprites?}}}`; unknown keys get label=key and a stable auto accent; unlisted
states fall back to `single`. V2 display/rendering modes inherit from the pack
with per-avatar overrides; a sprite is a borderless transparent 64px (tight
56px) image. Nine activity states animate with reduced-motion support. The
member view loads PNG originals on demand. Use the script above for loose
PNGs and sheets; pixelation needs optional `sharp`.

### Topology interaction

Lead crown at top, native/external layers below with line-1 teammate short
names (stripping `ext:`/`native:` and `provider/` prefixes) and line-2
`Native · {subject}` / `External · {subject}` task subtitles; each node shows its activity indicator and
state color. Message edges highlight for 5s with a pixel-envelope flow;
overlapping write scopes have distinct conflict edges. A full topology card
opens member detail; in the compact strip, click to focus matching tasks or
double-click to open detail. Click a task for its description, artifacts and
scoped diff. Both details dock beside the board at pane widths of 760px or
more. In narrower panes they overlay the board and trap focus. Use Escape,
back or close to return, or click the backdrop in overlay mode. Escape
first closes an open native select, not the surrounding panel.
Standalone member windows stay read-only. The top bar switches between
**Topology Only**, **Tasks Only**, and **Split View** (or **Topology**,
**Tasks**, and **Split** in compact mode). At 720px of usable board width,
status filters can collapse the kanban to one column. Normal refreshes do
not replay the motion.
Shared transitions are instant with keyboard navigation, reduced motion,
solid-minimal or 4× mode.

### Optional manual Worktree controls

**Settings → Appearance & Avatars → Show manual worktree merge controls**
is off by default. It is a local display preference, not authorization and
not a merge command. When enabled, external members with owned tasks expose
the manual controls in member and task details. Select the intended task
and choose **Squash merge** or **Merge commit**. Use **Check conflicts**, then
**Merge to main workspace** and confirm. Hiding the controls does not disable
the Lead’s review, preflight or merge tools or change any server checks.
