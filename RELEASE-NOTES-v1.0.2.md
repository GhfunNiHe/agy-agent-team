<a id="chinese"></a>

# Agent Team v1.0.2 发行说明

<p><strong>简体中文</strong> &nbsp;·&nbsp; <a href="#english">English</a></p>

## 修复：只读成员的 Git 查询（P1-1）

只读成员的 `run_command` 现在区分 Git 全局选项和子命令选项，不再误拒绝 `git status -u`、`git diff -C` 或 `git grep -c` 等查询。守卫会拒绝子命令前用于覆盖目录或配置的全局选项，以及子命令后的 `--output`、`--ext-diff` 等受限选项；`git branch` 仍仅允许查询。

本次修复未重新执行或独立复核宿主隔离测试，不据此对 SEC-002A 作出新的验证声明。

---

<a id="english"></a>

# Agent Team v1.0.2 release notes

<p><a href="#chinese">简体中文</a> &nbsp;·&nbsp; <strong>English</strong></p>

## Fix: Git queries for read-only members (P1-1)

The read-only `run_command` guard now distinguishes Git global options from subcommand options. It no longer rejects queries such as `git status -u`, `git diff -C`, or `git grep -c`. It blocks global directory and configuration overrides before the subcommand and restricted options such as `--output` and `--ext-diff` after it. `git branch` still permits queries only.

Host isolation testing was not rerun or independently reviewed for this fix. These notes make no new verification claim about SEC-002A.
