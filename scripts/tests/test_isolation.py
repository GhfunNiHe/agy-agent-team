"""根目录隔离规则的聚焦回归：/.local/ 与 /.worktrees/ 只匹配仓库根。"""

from __future__ import annotations

from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
PROJECT_TMP = REPO_ROOT / ".tmp"


class RootIgnoreTest(unittest.TestCase):
    def setUp(self) -> None:
        PROJECT_TMP.mkdir(exist_ok=True)
        tmp = tempfile.TemporaryDirectory(prefix="isolation-", dir=PROJECT_TMP)
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True, capture_output=True)
        shutil.copyfile(REPO_ROOT / ".gitignore", self.repo / ".gitignore")

    def is_ignored(self, path: str) -> bool:
        result = subprocess.run(
            [
                "git", "-C", str(self.repo), "-c", "core.excludesFile=",
                "check-ignore", "--no-index", "-q", "--", path,
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        self.assertIn(result.returncode, (0, 1), result.stderr.strip())
        return result.returncode == 0

    def test_root_local_and_worktrees_are_ignored(self) -> None:
        self.assertTrue(self.is_ignored(".local/private/tool.txt"))
        self.assertTrue(self.is_ignored(".worktrees/feature/README.md"))

    def test_nested_same_name_dirs_are_not_ignored(self) -> None:
        self.assertFalse(self.is_ignored("nested/.local/private/tool.txt"))
        self.assertFalse(self.is_ignored("nested/.worktrees/feature/README.md"))


if __name__ == "__main__":
    unittest.main()
