"""Exercise the CI environment file against real filesystem paths."""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "ci-temp.mjs"
NODE = shutil.which("node")
TEMP_KEYS = ("TEMP", "TMP", "TMPDIR")


class CiTempTest(unittest.TestCase):
    def setUp(self) -> None:
        self.assertIsNotNone(NODE, "node is required for CI temp tests")
        scratch = ROOT / ".tmp"
        scratch.mkdir(exist_ok=True)
        tmp = tempfile.TemporaryDirectory(prefix="ci-temp-test-", dir=scratch)
        self.addCleanup(tmp.cleanup)
        self.case = Path(tmp.name).resolve(strict=True)
        self.runner = self.case / "Runner long name 临时"
        self.runner.mkdir()
        self.env_file = self.case / "github env"
        self.initial_env_file = b"KEEP=existing\n"
        self.env_file.write_bytes(self.initial_env_file)
        self.env = {key: os.environ[key] for key in ("SystemRoot", "WINDIR") if key in os.environ}

    def run_setup(self, runner_temp: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [NODE, str(SCRIPT)], cwd=self.case, capture_output=True, encoding="utf-8", timeout=30,
            env={**self.env, "RUNNER_TEMP": runner_temp, "GITHUB_ENV": str(self.env_file)},
        )

    def assert_temp_env(self, runner_temp: Path) -> Path:
        result = self.run_setup(str(runner_temp))
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = self.env_file.read_bytes().decode("utf-8").split("\n")
        self.assertEqual(len(lines), 5, lines)
        self.assertTrue(lines[1].startswith("TEMP="), lines)
        value = lines[1].partition("=")[2]
        self.assertEqual(lines, ["KEEP=existing", *(f"{key}={value}" for key in TEMP_KEYS), ""])
        directory = Path(value)
        self.assertTrue(directory.is_absolute(), value)
        self.assertEqual(str(directory.resolve(strict=True)), value)
        self.assertEqual(directory.parent, self.runner)
        self.assertTrue(directory.name.startswith("agent-team-ci-"), value)
        self.assertEqual(list(directory.iterdir()), [], "setup must remove its write probe")

        # Simulate the next workflow step inheriting the environment file values.
        result = subprocess.run(
            [NODE, "-e", "process.stdout.write(require('node:os').tmpdir())"],
            cwd=self.case, capture_output=True, encoding="utf-8", timeout=30,
            env={**self.env, **dict.fromkeys(TEMP_KEYS, value)},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, value)
        return directory

    def test_each_run_creates_its_own_usable_directory(self) -> None:
        first = self.assert_temp_env(self.runner)
        self.env_file.write_bytes(self.initial_env_file)
        second = self.assert_temp_env(self.runner)
        self.assertNotEqual(first, second)
        self.assertEqual(set(self.runner.iterdir()), {first, second})

    def test_relative_or_multiline_runner_path_cannot_write_env_file(self) -> None:
        for value in ("relative-temp", f"{self.runner}\nEXTRA=unexpected"):
            with self.subTest(value=value):
                result = self.run_setup(value)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("RUNNER_TEMP must be an absolute single-line path", result.stderr)
                self.assertEqual(self.env_file.read_bytes(), self.initial_env_file)
                self.assertEqual(list(self.runner.iterdir()), [])

    def test_resolves_a_real_filesystem_alias(self) -> None:
        if os.name == "nt":
            alias = self.windows_short_alias()
            # GetShortPathNameW also checks existing ancestors; a short ancestor
            # is sufficient even if the new fixture directory has no short name.
            if alias == self.runner:
                reason = "No Windows 8.3 alias available for the fixture or its ancestors"
                print(reason, file=sys.stderr)  # Visible in the default non-verbose workflow run.
                self.skipTest(reason)
        else:
            alias = self.case / "runner alias"
            alias.symlink_to(self.runner, target_is_directory=True)
        self.assertTrue(alias.samefile(self.runner), f"{alias} is not an alias for {self.runner}")
        directory = self.assert_temp_env(alias)
        self.assertNotEqual(directory.parent, alias)
        self.assertEqual(set(self.runner.iterdir()), {directory})

    def windows_short_alias(self) -> Path:
        import ctypes
        from ctypes import wintypes

        get_short_path = ctypes.WinDLL("kernel32", use_last_error=True).GetShortPathNameW
        get_short_path.argtypes = (wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD)
        get_short_path.restype = wintypes.DWORD
        length = get_short_path(str(self.runner), None, 0)
        if not length:
            raise ctypes.WinError(ctypes.get_last_error())
        buffer = ctypes.create_unicode_buffer(length)
        written = get_short_path(str(self.runner), buffer, length)
        if not written:
            raise ctypes.WinError(ctypes.get_last_error())
        self.assertLess(written, length, "GetShortPathNameW returned a truncated result")
        return Path(buffer.value)
