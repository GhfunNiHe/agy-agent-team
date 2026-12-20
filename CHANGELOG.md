# Changelog

<p><strong>English</strong> &nbsp;·&nbsp; <a href="i18n/zh-CN/CHANGELOG.md">简体中文</a> &nbsp;·&nbsp; <a href="README.md">Back to home</a></p>

This file records notable changes to Agent Team, in the style of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 1.0.2

These are the changes in 1.0.2. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Fixed

- **Git argument guard for read-only members (P1-1)**: Check options according to whether they appear before or after the Git subcommand, restoring read-only queries such as `git status -u`, `git diff -C`, and `git grep -c`. The guard rejects global options that override the directory or configuration, restricted subcommand options such as `--output` and `--ext-diff`, and branch mutations.

## 1.0.1

These are the changes in 1.0.1. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Fixed

- **Web search and fetch**: Projects and drafts can no longer authorize host-environment access for protected bindings. Protected custom bindings can be managed only in the global `~/.gemini/config/agent-team/web-tools.json` that you control and workspaces cannot modify; fixed official combinations remain available under the existing rules. The settings UI cannot add, rebind, clear, or delete these global bindings or change global credential-reuse authorizations, and saving a project does not copy keys entered directly in the global file. Authorization is rechecked before every request; fetch also rechecks after resolving the target and before fallback. Auto-selection skips denied providers; a denied route sends no request and does not fall back to direct fetch. **Needs global confirmation** means the binding lacks global authorization; it does not mean a key is missing. Before enabling or keeping protected credentials, verify the source and authorization of any existing global configuration. Unapproved legacy project entries are not migrated and their credentials are not copied; change the original entry to a supported binding or delete it.
- **One-click diagnostics**: Compares the running version with each readable version from the plugin's own `plugin.json` and `package.json`, without falling back to manifests in the project workspace. The check warns if any manifest version differs or if a connected MCP runtime reports a different version. With no such mismatch and at least one readable manifest version, the summary reports agreement; this does not mean both manifests were verified.
- **Strict approval and review**: In `strict`, approve or reject the current plan revision in the board UI only. Approval requires the board to show every task in full at that revision. Manual review is available only when the server marks the current task revision `manual_required`. In `strict`, manual verdicts are recorded in the board UI only; they are blocked while the reviewer is active or their status is unknown.
- **Approval policy**: Without an explicit, trusted override in the MCP process environment, global `strict` is the minimum for projects. Unreadable, malformed, or invalid approval configuration is reported as an error and keeps `strict` in effect.

### Compatibility

- Removed the model tool `team_approval_set_mode`; use board settings instead. The legacy `confirmed_by_user` argument no longer grants approval authority. In `strict`, models cannot record plan decisions or review verdicts using `team_plan_decide` or `team_task_update(action=review)`.

**Verification boundary:** The three UI write endpoints for saving the approval mode, deciding a plan, and recording a manual review verdict are intended for the board only, not for ordinary model tools. SEC-002A is closed with risk accepted; isolation testing in the real Antigravity host was skipped for this version, so actual isolation remains unverified. SEC-002B does not cover plugin tampering by same-account processes with arbitrary shell or disk-write access, nor does it guarantee a natural person's identity or action.

Once the release is published, see the [v1.0.1 release page on GitHub](https://github.com/rein1t/agy-agent-team/releases/tag/v1.0.1) for upgrade and verification steps, the release date, and final assets.

## 1.0.0

These are the changes in 1.0.0. See the `v1.0.0` entry on [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date, status, and final assets.

### Added

- Rewrote the [Chinese homepage](i18n/zh-CN/README.md) and added a complete [English version](README.md), with links at the top of both pages. Added three offline Skyglass example screenshots (dark full board, two review rounds, and a narrow light board; all use simulated data). Added Chinese and English changelogs that link to each other at the top and back to the homepage in the same language.
- Added local version checks, packaging, and standalone MCP verification: a single allowlisted payload now builds both the ZIP and the generic `agent-team.tar.gz`. The four assets are fixed as `agent-team-v1.0.0.zip`, `agent-team-v1.0.0.zip.sha256`, `agent-team.tar.gz`, and `agent-team.tar.gz.sha256`. Each archive is extracted and content-checked independently and gets its own standalone MCP handshake. ZIP is the preferred manual install; `agent-team.tar.gz` is for marketplaces that require a `.tar.gz` asset and is not GitHub's auto-generated source archive.
- Added the source-repository contribution guide `CONTRIBUTING.md` and a read-only CI workflow that checks versions, installation, types, build, tests, packaging, and MCP on Windows and Ubuntu.
- Added a Release draft workflow definition: publishing requires separate authorization; only a new tag event that passes validation can create a draft and bind the four assets with their respective SHA-256 files. Manual rehearsals are read-only, and no formal release is created automatically.

### Changed

- The `package.json` inside the prebuilt ZIP and tar.gz is projected to minimal runtime metadata containing only `name`, `version`, `type`, `license`, `engines`, `private`, and `description`; it carries no `scripts` or declarations such as `dependencies`, `devDependencies`, and `optionalDependencies`. Packaging does not rewrite the source manifest, and all other files keep their original bytes.
- Installation docs and the contribution guide now describe the four assets and dual-handshake contract: ZIP is preferred for manual installs, both archives carry the same payload and are checked independently with their own MCP handshakes, and each checksum file matches only its archive. They also explain that the optional native dependency `sharp` is not shipped in prebuilt packages (without it, only optional PNG pixelation is unavailable; built-in avatars and regular operation do not depend on it), while build/test dependencies such as TypeScript, esbuild, and Vitest are installed only from source.
- Tests are collected only from the root `mcp-server/tests`, and root-level local isolation directories are ignored. The liquid-glass stylesheet now uses LF line endings so Windows checkouts do not change its bytes.
- Current version declarations are now synchronized to `1.0.0`.

### Fixed

- Moved the Aux Pane entry declaration to `ui_config.views` in `sidecars/team-wake/sidecar.json`, fixing the old top-level `entrypoint` field being ignored by official CLI 1.5.32.
- Fixed right-edge clipping of the bottom activity bar's live activity button in a 390px-wide viewport.
- Wake Sidecar configuration reads, writes, and the manual copy example all use only the `sidecars` key for the current plugin manifest identity: `agent-team/team-wake` for the regular install and `rein1t--agent-team/team-wake` for the experimental `rein1t--agent-team` install. They do not fall back to the other name; do not mix the two key sets.
- Fixed avatar ZIP import to reject trailing complete bytes after a raw Deflate stream consistently across decompression implementations; this was verified within the current test scope and is not a claim that all environments have been verified.
- Experimental install-name compatibility: when the plugin is installed as `rein1t--agent-team`, hooks bind exactly one scoped server name, `rein1t--agent-team_task-board`, from their own `plugin.json` manifest; an `agent-team` install keeps the short name `agent-team_task-board`. Both support lazy `call_mcp_tool` and eager `mcp_…` calls, covering plan approval/rejection, task completion, and member external-message detection. This is install-name compatibility, not a claim that the plugin is listed in any marketplace. Known limitations:
  - Naming and validation: AGY Market is a community directory, not the official Google marketplace; its naming convention joins the namespace and plugin name with a double hyphen. Google's official strict kebab-case requirement does not allow double hyphens. Official CLI 1.5.32 reports zero warnings for the short name `agent-team`; the experimental name installs by default, but `--strict` reports two warnings (the double hyphen and the tool-name prefix length) and exits non-zero.
  - Tool names and prefix: this release renames the four app-only avatar-pack import tools from `team_ui_avatar_pack_import_*` to `team_ui_avatar_import_*`. Under the experimental name, the longest full name is 62/64, no longer over the per-name limit; however, the 34-character prefix `mcp_rein1t--agent-team_task-board_`, formed from the install name and server key, still triggers a general length-budget warning. Loading this scope in the real desktop app has not been verified.
  - Use and upgrade: prefer the canonical short name `agent-team`, and do not rename the plugin yourself to work around these limits. When upgrading from an older version, update the whole package and reload the UI; do not mix old and new files.

## [0.7.5](https://github.com/rein1t/agy-agent-team/releases/tag/v0.7.5) - 2026-12-17

Release: Agent Team v0.7.5｜全页看板与跨项目恢复 (Full-page board and cross-project recovery).

### Added

- An independent full-page board in Antigravity's left **Plugins** menu: existing task boards can be viewed without sending a chat message first, while the right-side Aux Pane remains available.
- An MIT license for the project and third-party icon notices, along with a unified display name and icon.

### Changed

- Opening the board manually only restores existing boards; it does not create a default board automatically.
- Workers and Reviewers use the host model settings by default and give priority to a model the user explicitly specified. Auto-wakeup and fallback waiting guidance were updated to avoid setting duplicate fallback timers.

### Fixed

- If the host workspace lookup fails, you can retry; it will not mistakenly select the previously used project.
- Quickly switching between same-named boards from different projects in the same view keeps each board's unsent direct-message and relay drafts. Drafts can still be edited and copied when the full page has no chat capability.

## [0.7.4](https://github.com/rein1t/agy-agent-team/tree/v0.7.4) - 2026-12-16

The starting tag `v0.7.4` (Agent Team v0.7.4) points to the initial commit `1c03672`.

- Provides a persistent task board shared by native subagents and optional external-model members: the Lead submits a plan, assigns tasks, and checks results; members work in parallel according to dependencies and write scopes; using only native members needs no third-party model configuration.
- Includes documentation on approval, task revisions, acceptance and independent review, isolated worktrees and manual merging, external-model authorization and budgets, troubleshooting, and local verification.
- Splits the external-member runtime by responsibility while keeping existing public entry points and configuration unchanged, so no configuration changes are needed.
