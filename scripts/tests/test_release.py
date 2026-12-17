import gzip
import hashlib
import io
import json
import stat
import struct
import subprocess
import sys
import tarfile
import textwrap
import unittest
import uuid
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import package_release
from verify_release import MAIN, ZERO, Rejected, main, verify, verify_assets


TAG = "v2.3.4"
TAG_REF = f"refs/tags/{TAG}"
COMMIT = "1" * 40
ANNOTATED = "2" * 40
OTHER = "3" * 40
REPO = "example/agent-team"
MAIN_QUERY = ("rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
HEAD_QUERY = ("rev-parse", "--verify", "HEAD^{commit}")
TAG_QUERY = ("show-ref", "--verify", "--hash", TAG_REF)
PEEL_QUERY = ("rev-parse", "--verify", f"{TAG_REF}^{{commit}}")
PAYLOAD = {"fixture.txt": b"offline test, not a plugin", "nested/binary.dat": b"\x00\xff"}


def scratch_root():
    # Keep isolated fixtures for inspection; no calls to a real release service.
    scratch = ROOT / ".tmp" / f"release-tests-{uuid.uuid4().hex}"
    scratch.mkdir(parents=True)
    return scratch


def write_zip(path, payload):
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in sorted(payload.items()):
            entry = zipfile.ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | 0o644) << 16
            archive.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED)


def write_tar(path, payload):
    with (
        path.open("wb") as binary,
        gzip.GzipFile(filename="", fileobj=binary, mode="wb", mtime=0) as compressed,
        tarfile.open(fileobj=compressed, mode="w|", format=tarfile.USTAR_FORMAT) as archive,
    ):
        for name, data in payload.items():
            entry = tarfile.TarInfo(name)
            entry.mode = 0o644
            entry.size = len(data)
            archive.addfile(entry, io.BytesIO(data))


def write_checksum(path, sidecar):
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    sidecar.write_bytes(f"{digest}  {path.name}\n".encode("ascii"))
    return digest


def make_assets(directory):
    directory.mkdir(parents=True)
    zip_path = directory / f"agent-team-{TAG}.zip"
    zip_checksum = directory / f"{zip_path.name}.sha256"
    tar_path = directory / "agent-team.tar.gz"
    tar_checksum = directory / f"{tar_path.name}.sha256"
    write_zip(zip_path, PAYLOAD)
    write_tar(tar_path, PAYLOAD)
    return (zip_path, zip_checksum, tar_path, tar_checksum,
            write_checksum(zip_path, zip_checksum), write_checksum(tar_path, tar_checksum))


class ReleasePreflightTests(unittest.TestCase):
    def setUp(self):
        self.results = {
            ("rev-parse", "--is-shallow-repository"): "false",
            MAIN_QUERY: COMMIT,
            HEAD_QUERY: COMMIT,
            TAG_QUERY: ANNOTATED,
            PEEL_QUERY: COMMIT,
        }
        self.event = dict(ref=TAG_REF, before=ZERO, after=ANNOTATED,
                          created=True, deleted=False, forced=False)

    def git(self, *args):
        if args not in self.results:
            raise subprocess.CalledProcessError(128, ["git", *args])
        return self.results[args]

    def verify_push(self, event=None, ref=TAG_REF, sha=COMMIT, approved=COMMIT, git=None):
        return verify("push", self.event if event is None else event, ref,
                      sha, approved, git or self.git)

    def verify_manual(self, tag=TAG, ref=MAIN, sha=COMMIT, approved=COMMIT):
        return verify("workflow_dispatch", {"inputs": {"tag": tag}}, ref, sha, approved, self.git)

    def test_annotated_tag_binds_raw_object_and_peeled_commit(self):
        self.assertEqual(self.verify_push(), (TAG, COMMIT, ANNOTATED))
        self.assertEqual(self.verify_push(sha=ANNOTATED), (TAG, COMMIT, ANNOTATED))

    def test_lightweight_tag_matches_same_commit(self):
        self.results[TAG_QUERY] = COMMIT
        self.assertEqual(self.verify_push(event={**self.event, "after": COMMIT}),
                         (TAG, COMMIT, COMMIT))

    def test_manual_from_main_uses_same_exact_tag(self):
        self.assertEqual(self.verify_manual(), (TAG, COMMIT, ANNOTATED))
        for ref in (TAG_REF, "refs/heads/feature", "refs/heads/v2.3.4"):
            with self.subTest(ref=ref), self.assertRaisesRegex(Rejected, "must run from main"):
                self.verify_manual(ref=ref)

    def test_wrong_or_missing_approval_never_passes(self):
        for invalid in ("", "1" * 39, ZERO, "A" * 40, COMMIT + "\n", OTHER):
            with self.subTest(approval=invalid), self.assertRaisesRegex(Rejected, "approv|APPROVED"):
                self.verify_push(approved=invalid)
        with self.assertRaises(Rejected):
            self.verify_manual(approved="")

    def test_shallow_or_non_main_checkout_and_tag_are_rejected(self):
        for query, different in ((MAIN_QUERY, OTHER), (HEAD_QUERY, OTHER), (PEEL_QUERY, OTHER),
                                 (("rev-parse", "--is-shallow-repository"), "true")):
            with self.subTest(query=query), patch.dict(self.results, {query: different}):
                with self.assertRaises(Rejected):
                    self.verify_push()
        with patch.dict(self.results, {PEEL_QUERY: OTHER}), self.assertRaises(Rejected):
            self.verify_manual()

    def test_missing_tag_cannot_fall_back_to_same_named_branch(self):
        del self.results[TAG_QUERY]
        self.results[("show-ref", "--verify", "--hash", f"refs/heads/{TAG}")] = COMMIT
        for run in (self.verify_push, self.verify_manual):
            with self.subTest(event=run.__name__), self.assertRaises(subprocess.CalledProcessError) as error:
                run()
            self.assertEqual(error.exception.cmd, ["git", *TAG_QUERY])
        with self.assertRaises(Rejected):
            self.verify_push(event={**self.event, "ref": f"refs/heads/{TAG}"}, ref=f"refs/heads/{TAG}")

    def test_reject_delete_update_moved_object_and_stale_dispatch(self):
        for override in ({"created": False}, {"deleted": True}, {"forced": True}, {"before": ANNOTATED},
                         {"after": ZERO}, {"after": OTHER}, {"ref": "refs/tags/v2.3.5"}):
            with self.subTest(override=override), self.assertRaises(Rejected):
                self.verify_push(event={**self.event, **override})
        with patch.dict(self.results, {TAG_QUERY: OTHER}), self.assertRaisesRegex(Rejected, "push target"):
            self.verify_push()  # Replacing an annotation at the same commit changes its raw object.
        with self.assertRaisesRegex(Rejected, "push target"):
            self.verify_push(sha=OTHER)
        with self.assertRaisesRegex(Rejected, "not dispatched"):
            self.verify_manual(sha=OTHER)

    def test_bad_tag_or_event_never_attempts_git(self):
        git = Mock(side_effect=AssertionError("invalid input must not reach Git"))
        for tag in (None, [], "", "2.3.4", "v02.3.4", "v2.3.4-rc.1", "v2.3.4\n",
                    "v2.3.4^{}", "v2.３.4", "v2.3.4; false", "v2.3.4$(false)"):
            with self.subTest(tag=tag), self.assertRaisesRegex(Rejected, "canonical"):
                verify("workflow_dispatch", {"inputs": {"tag": tag}}, MAIN, COMMIT, COMMIT, git)
        bad_ref = "refs/tags/v2.3.4; false"
        with self.assertRaisesRegex(Rejected, "canonical"):
            self.verify_push(event={**self.event, "ref": bad_ref}, ref=bad_ref, git=git)
        with self.assertRaisesRegex(Rejected, "Unsupported"):
            verify("pull_request", {}, MAIN, COMMIT, COMMIT, git)
        git.assert_not_called()


class ReleaseAssetsTests(unittest.TestCase):
    def setUp(self):
        allowlist = patch.multiple(package_release, PLUGIN_FILES=tuple(PAYLOAD), DIST_FILES=())
        allowlist.start()
        self.addCleanup(allowlist.stop)
        self.scratch = scratch_root()
        self.assets = self.scratch / "release"
        (self.zip, self.zip_checksum, self.tar, self.tar_checksum,
         self.zip_digest, self.tar_digest) = make_assets(self.assets)
        self.output = self.scratch / "github-output"

    def run_verifier(self, *args):
        return main(["--assets", str(self.assets), "--github-output", str(self.output), *args])

    def test_cli_binds_both_digests_after_validating_identical_payloads(self):
        package = self.scratch / "package.json"
        package.write_text(json.dumps({"version": TAG[1:]}), encoding="utf-8")
        script_path = self.scratch / "scripts" / "verify_release.py"
        script_path.parent.mkdir()
        script_path.touch(exist_ok=False)
        with patch("verify_release.__file__", str(script_path)), patch("builtins.print") as report:
            self.assertEqual(self.run_verifier(), 0)
        self.assertEqual(self.output.read_bytes(),
                         f"zip_sha256={self.zip_digest}\ntar_sha256={self.tar_digest}\n".encode("ascii"))
        report.assert_called_once()

    def test_matching_sidecars_are_not_enough_when_payload_bytes_differ(self):
        write_tar(self.tar, {**PAYLOAD, "fixture.txt": PAYLOAD["fixture.txt"][::-1]})
        write_checksum(self.tar, self.tar_checksum)
        with self.assertRaisesRegex(Rejected, "TAR entry bytes do not match release input: 'fixture.txt'"):
            verify_assets(self.assets, TAG)
        with patch("builtins.print") as report:
            self.assertEqual(self.run_verifier("--tag", TAG), 1)
        self.assertIn("TAR entry bytes do not match", report.call_args.args[0])
        self.assertFalse(self.output.exists())

    def test_gzip_crc_failure_is_rejected_with_a_recomputed_sidecar(self):
        data = bytearray(self.tar.read_bytes())
        data[-8] ^= 0x01  # Corrupt the gzip trailer CRC, not the TAR contents.
        self.tar.write_bytes(data)
        write_checksum(self.tar, self.tar_checksum)
        with patch("builtins.print") as report:
            self.assertEqual(self.run_verifier("--tag", TAG), 1)
        self.assertIn("Invalid TAR gzip stream", report.call_args.args[0])
        self.assertFalse(self.output.exists())

    def test_cross_check_rejects_a_different_manifest_with_valid_sidecars(self):
        write_zip(self.zip, PAYLOAD | {"unexpected.txt": b"extra entry"})
        write_checksum(self.zip, self.zip_checksum)
        with self.assertRaisesRegex(Rejected, "ZIP manifest does not match the release allowlist"):
            verify_assets(self.assets, TAG)

    def test_cross_check_rejects_extra_file_or_wrong_tar_sidecar(self):
        self.tar_checksum.write_bytes(f"{self.tar_digest}  {self.zip.name}\n".encode("ascii"))
        with self.assertRaisesRegex(Rejected, "SHA-256 file does not match agent-team.tar.gz"):
            verify_assets(self.assets, TAG)
        self.tar_checksum.write_bytes(f"{self.tar_digest}  {self.tar.name}\n".encode("ascii"))
        (self.assets / "unexpected.txt").touch(exist_ok=False)
        with self.assertRaisesRegex(Rejected, "exactly"):
            verify_assets(self.assets, TAG)

    def test_cross_check_requires_exact_filename_case_even_on_windows(self):
        assets = self.scratch / "wrong-name"
        assets.mkdir()
        for path in self.assets.iterdir():
            name = path.name.upper() if path == self.tar else path.name
            (assets / name).write_bytes(path.read_bytes())
        with self.assertRaisesRegex(Rejected, "exactly"):
            verify_assets(assets, TAG)

    def test_zip_physical_changes_are_rejected_even_with_identical_logical_members(self):
        original = self.zip.read_bytes()
        bad_crc = bytearray(original)
        bad_crc[14] ^= 1  # Corrupt the local CRC, while the directory CRC still matches.
        nul_name = bytearray(original)
        directory = original.index(b"PK\x01\x02")
        local_name = 30
        central_name = directory + 46
        # Insert the same NUL suffix into both headers, adjusting physical offsets.
        # zipfile exposes only the prefix as the name even though header bytes differ.
        local_size = struct.unpack_from("<H", original, 26)[0]
        eocd = original.rindex(b"PK\x05\x06")
        suffix = b"\0x"
        delta = len(suffix)
        self.assertEqual(original[local_name:local_name + local_size], b"fixture.txt")
        struct.pack_into("<H", nul_name, 26, local_size + delta)
        struct.pack_into("<H", nul_name, directory + 28, local_size + delta)
        next_central = central_name + local_size
        next_local = struct.unpack_from("<L", original, next_central + 42)[0]
        struct.pack_into("<L", nul_name, next_central + 42, next_local + delta)
        struct.pack_into("<LL", nul_name, eocd + 12, eocd - directory + delta, directory + delta)
        nul_name[central_name + local_size:central_name + local_size] = suffix
        nul_name[local_name + local_size:local_name + local_size] = suffix
        for variant, data in (("local CRC", bad_crc), ("raw name", nul_name),
                              ("prefix", b"prepended bytes" + original), ("tail", original + b"trailing bytes")):
            with self.subTest(variant=variant):
                with zipfile.ZipFile(io.BytesIO(data)) as archive:
                    self.assertEqual({name: archive.read(name) for name in archive.namelist()}, PAYLOAD)
                self.zip.write_bytes(data)
                write_checksum(self.zip, self.zip_checksum)
                with patch("builtins.print") as report:
                    self.assertEqual(self.run_verifier("--tag", TAG), 1)
                self.assertIn("ZIP", report.call_args.args[0])
                self.assertFalse(self.output.exists())

    def test_tar_physical_changes_are_rejected_even_with_identical_logical_members(self):
        original = self.tar.read_bytes()
        raw = gzip.decompress(original)
        for variant, data in (("extra gzip member", original + gzip.compress(b"", mtime=0)),
                              ("tail after TAR end marker", gzip.compress(raw + b"trailing data", mtime=0))):
            with self.subTest(variant=variant):
                with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
                    self.assertEqual({m.name: archive.extractfile(m).read() for m in archive.getmembers()}, PAYLOAD)
                self.tar.write_bytes(data)
                write_checksum(self.tar, self.tar_checksum)
                with patch("builtins.print") as report:
                    self.assertEqual(self.run_verifier("--tag", TAG), 1)
                self.assertIn("TAR", report.call_args.args[0])
                self.assertFalse(self.output.exists())


def load_draft_code():
    # Run the exact inline Python in the workflow, not a second copy of the write logic.
    workflow = ROOT / ".github" / "workflows" / "release.yml"
    inline = workflow.read_text(encoding="utf-8").split("python3 -I -B - <<'PY'\n", 1)[1]
    source = textwrap.dedent(inline.split("\n          PY", 1)[0])
    module = {"__name__": "draft_test"}
    exec(compile(source, str(workflow), "exec"), module)
    return module


class ReleaseDraftTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.scratch = scratch_root()

    def setUp(self):
        self.draft = load_draft_code()
        work = self.scratch / self._testMethodName
        self.assets = work / "release"
        (self.archive, self.checksum, self.tar, self.tar_checksum,
         self.digest, self.tar_digest) = make_assets(self.assets)
        self.env = {
            "TAG": TAG, "COMMIT": COMMIT, "TAG_OID": ANNOTATED, "ZIP_SHA256": self.digest,
            "TAR_SHA256": self.tar_digest,
            "GITHUB_EVENT_NAME": "push", "GITHUB_REF": TAG_REF, "GITHUB_SHA": COMMIT,
            "APPROVED_RELEASE_SHA": COMMIT, "GITHUB_REPOSITORY": REPO, "RUNNER_TEMP": str(work),
        }
        self.remote = {
            f"repos/{REPO}/git/ref/heads/main": {"ref": MAIN, "object": {"type": "commit", "sha": COMMIT}},
            f"repos/{REPO}/git/ref/tags/{TAG}": {"ref": TAG_REF, "object": {"type": "tag", "sha": ANNOTATED}},
        }
        self.releases = "v1.2.3\n"
        fake_gh = patch.object(subprocess, "check_output", side_effect=self.gh)
        fake_create = patch.object(subprocess, "run")
        self.request = fake_gh.start()
        self.create = fake_create.start()
        self.addCleanup(fake_create.stop)
        self.addCleanup(fake_gh.stop)

    def gh(self, argv, **kwargs):
        self.assertEqual(argv[:4], ["gh", "api", "--method", "GET"])
        if argv[4] == "--paginate":
            self.assertEqual(argv[5:], [f"repos/{REPO}/releases?per_page=100", "--jq", ".[].tag_name"])
            return self.releases
        self.assertEqual(len(argv), 5)
        if argv[4] not in self.remote:
            raise subprocess.CalledProcessError(1, argv)
        return json.dumps(self.remote[argv[4]])

    def publish(self, **override):
        return self.draft["create_draft"]({**self.env, **override})

    def test_only_draft_command_receives_four_verified_files_without_unpacking(self):
        error = AssertionError("draft must not open archive entries or decompress the TAR")
        with (patch.object(zipfile, "ZipFile", side_effect=error),
              patch.object(tarfile, "open", side_effect=error),
              patch.object(gzip, "decompress", side_effect=error),
              patch.object(gzip, "GzipFile", side_effect=error)):
            self.publish()
        self.assertEqual([call.args[0][4] for call in self.request.call_args_list],
                         ["--paginate", f"repos/{REPO}/git/ref/heads/main", f"repos/{REPO}/git/ref/tags/{TAG}"])
        self.create.assert_called_once_with(["gh", "release", "create", "--draft", "--verify-tag", "--repo", REPO,
                                            "--title", TAG, "--notes", f"Verified origin/main commit {COMMIT}.",
                                            "--", TAG, str(self.archive), str(self.checksum),
                                            str(self.tar), str(self.tar_checksum)], check=True)

    def test_lightweight_tag_is_rechecked_as_commit(self):
        self.remote[f"repos/{REPO}/git/ref/tags/{TAG}"]["object"] = {"type": "commit", "sha": COMMIT}
        self.publish(TAG_OID=COMMIT)
        self.create.assert_called_once()

    def test_manual_wrong_ref_or_wrong_approval_never_attempts_write(self):
        for override in ({"GITHUB_EVENT_NAME": "workflow_dispatch"}, {"GITHUB_REF": MAIN},
                         {"GITHUB_SHA": OTHER}, {"APPROVED_RELEASE_SHA": ""}, {"APPROVED_RELEASE_SHA": OTHER}):
            with self.subTest(override=override), self.assertRaisesRegex(SystemExit, "requires the approved"):
                self.publish(**override)
        self.request.assert_not_called()
        self.create.assert_not_called()

    def test_moved_main_or_tag_and_missing_tag_prevent_create(self):
        main = self.remote[f"repos/{REPO}/git/ref/heads/main"]
        tag_key = f"repos/{REPO}/git/ref/tags/{TAG}"
        tag = self.remote[tag_key]
        for item, override in ((main["object"], {"sha": OTHER}), (tag["object"], {"sha": OTHER}),
                               (tag, {"ref": f"refs/heads/{TAG}"})):
            with self.subTest(override=override), patch.dict(item, override):
                with self.assertRaisesRegex(SystemExit, "Remote ref no longer matches"):
                    self.publish()
        del self.remote[tag_key]
        with self.assertRaises(subprocess.CalledProcessError):
            self.publish()
        self.create.assert_not_called()

    def test_existing_release_is_never_overwritten(self):
        self.releases += TAG + "\n"
        with self.assertRaisesRegex(SystemExit, "already exists"):
            self.publish()
        self.create.assert_not_called()

    def test_extra_file_prevents_any_write(self):
        (self.assets / "extra.txt").write_text("unexpected", encoding="utf-8")
        with self.assertRaisesRegex(SystemExit, "exactly"):
            self.publish()
        self.request.assert_not_called()
        self.create.assert_not_called()

    def test_checksum_must_name_exact_zip_with_no_extra_lines(self):
        for contents in (f"{self.digest}  different.zip\n", f"{self.digest}  {self.archive.name}\n\n"):
            with self.subTest(contents=contents), self.assertRaisesRegex(SystemExit, "does not match"):
                self.checksum.write_bytes(contents.encode("ascii"))
                self.publish()
        self.request.assert_not_called()
        self.create.assert_not_called()

    def test_changed_zip_and_recomputed_checksum_cannot_replace_verified_zip(self):
        with zipfile.ZipFile(self.archive, "w") as archive:
            archive.writestr("other.txt", "a different ZIP")
        different = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        self.checksum.write_bytes(f"{different}  {self.archive.name}\n".encode("ascii"))
        with self.assertRaisesRegex(SystemExit, "does not match"):
            self.publish()
        self.request.assert_not_called()
        self.create.assert_not_called()

    def test_each_expected_asset_must_exist_and_be_a_regular_file(self):
        files = self.archive, self.checksum, self.tar, self.tar_checksum
        for invalid in files:
            for include_directory in (False, True):
                with self.subTest(path=invalid.name, include_directory=include_directory):
                    work = self.assets.parent / f"{invalid.name}-{include_directory}"
                    assets = work / "release"
                    assets.mkdir(parents=True)
                    for source in files:
                        if source != invalid:
                            (assets / source.name).write_bytes(source.read_bytes())
                    if include_directory:
                        (assets / invalid.name).mkdir()
                    with self.assertRaisesRegex(SystemExit, "exactly"):
                        self.publish(RUNNER_TEMP=str(work))
        self.request.assert_not_called()
        self.create.assert_not_called()

    def test_missing_malformed_or_swapped_build_digests_prevent_writes(self):
        for override in (dict(ZIP_SHA256=""), dict(TAR_SHA256=""),
                         dict(TAR_SHA256=self.tar_digest.upper()), dict(TAR_SHA256=self.tar_digest + "\n")):
            with self.subTest(override=override), self.assertRaisesRegex(SystemExit, "requires the approved"):
                self.publish(**override)
        with self.assertRaisesRegex(SystemExit, "does not match"):
            self.publish(ZIP_SHA256=self.tar_digest, TAR_SHA256=self.digest)
        self.request.assert_not_called()
        self.create.assert_not_called()

    def test_tar_checksum_must_use_exact_filename_spacing_and_newline(self):
        for suffix in (f"  {self.archive.name}\n", f" {self.tar.name}\n",
                       f"  {self.tar.name}\r\n", f"  {self.tar.name}\n\n", f"  {self.tar.name}"):
            self.tar_checksum.write_bytes(f"{self.tar_digest}{suffix}".encode("ascii"))
            with self.subTest(suffix=suffix), self.assertRaisesRegex(SystemExit, "does not match"):
                self.publish()
        self.request.assert_not_called()
        self.create.assert_not_called()

    def test_changed_tar_and_recomputed_checksum_cannot_replace_verified_tar(self):
        write_tar(self.tar, {**PAYLOAD, "fixture.txt": b"different bytes"})
        write_checksum(self.tar, self.tar_checksum)
        with self.assertRaisesRegex(SystemExit, "agent-team.tar.gz.*does not match"):
            self.publish()
        self.request.assert_not_called()
        self.create.assert_not_called()

    def test_non_archive_bytes_fail_format_check_even_with_matching_digests(self):
        for archive, checksum, key in ((self.archive, self.checksum, "ZIP_SHA256"),
                                       (self.tar, self.tar_checksum, "TAR_SHA256")):
            with self.subTest(path=archive.name):
                original, original_checksum = archive.read_bytes(), checksum.read_bytes()
                archive.write_bytes(b"not an archive")
                forged = write_checksum(archive, checksum)
                with self.assertRaisesRegex(SystemExit, "Invalid container format"):
                    self.publish(**{key: forged})
                archive.write_bytes(original)
                checksum.write_bytes(original_checksum)
        self.request.assert_not_called()
        self.create.assert_not_called()

    def test_api_failure_does_not_fall_through_or_retry_creation(self):
        self.request.side_effect = subprocess.CalledProcessError(1, "gh api")
        with self.assertRaises(subprocess.CalledProcessError):
            self.publish()
        self.create.assert_not_called()
        self.request.side_effect = self.gh
        self.create.side_effect = subprocess.CalledProcessError(1, "gh release create")
        with self.assertRaises(subprocess.CalledProcessError):
            self.publish()
        self.create.assert_called_once()


if __name__ == "__main__":
    unittest.main()
