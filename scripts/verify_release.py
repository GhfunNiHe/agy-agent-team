"""Validate a release event or cross-check the four built release assets."""

import argparse
import hashlib
import io
import json
import os
import re
import stat
import subprocess
import sys
import zipfile
import zlib
from pathlib import Path


MAIN = "refs/heads/main"
TAG = re.compile(r"v(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}")
OID = re.compile(r"[0-9a-f]{40}")
ZERO = "0" * 40


class Rejected(ValueError):
    pass


def is_oid(value):
    return isinstance(value, str) and OID.fullmatch(value) is not None and value != ZERO


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def verify(event_name, event, ref, event_sha, approved, run_git):
    """Return (tag, commit SHA, raw tag ref OID) or fail closed."""
    if not isinstance(event, dict):
        raise Rejected("Invalid event payload")
    if not is_oid(approved):
        raise Rejected("APPROVED_RELEASE_SHA must be a nonzero 40-digit lowercase commit SHA")
    if not is_oid(event_sha):
        raise Rejected("Invalid workflow event SHA")

    if event_name == "push":
        prefix = "refs/tags/"
        if not ref.startswith(prefix) or event.get("ref") != ref:
            raise Rejected("Expected the matching tag push ref")
        if (event.get("created") is not True or event.get("deleted") is not False
                or event.get("forced") is not False or event.get("before") != ZERO
                or not is_oid(event.get("after"))):
            raise Rejected("Expected a new tag, not a deleted or updated tag")
        tag = ref[len(prefix):]
    elif event_name == "workflow_dispatch":
        if ref != MAIN:
            raise Rejected("A manual rehearsal must run from main")
        inputs = event.get("inputs")
        tag = inputs.get("tag") if isinstance(inputs, dict) else None
    else:
        raise Rejected("Unsupported release event")
    if not isinstance(tag, str) or TAG.fullmatch(tag) is None:
        raise Rejected("Expected a canonical vX.Y.Z tag")

    if run_git("rev-parse", "--is-shallow-repository") != "false":
        raise Rejected("Release verification requires full history")
    main = run_git("rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
    if run_git("rev-parse", "--verify", "HEAD^{commit}") != main or main != approved:
        raise Rejected("Trusted checkout, origin/main tip, and approved commit must match")
    tag_ref = f"refs/tags/{tag}"
    tag_oid = run_git("show-ref", "--verify", "--hash", tag_ref)
    commit = run_git("rev-parse", "--verify", f"{tag_ref}^{{commit}}")
    if not is_oid(tag_oid) or commit != main:
        raise Rejected("Tag must resolve to the approved origin/main tip")
    if event_name == "push":
        # GitHub may report the tag object or its peeled commit for an annotated tag.
        if event_sha not in (tag_oid, commit) or event["after"] not in (tag_oid, commit):
            raise Rejected("Tag no longer matches the push target")
    elif event_sha != commit:
        raise Rejected("Manual run was not dispatched at the approved main tip")
    return tag, commit, tag_oid


def require_asset(path, *, directory=False):
    info = path.lstat()
    regular = stat.S_ISDIR(info.st_mode) if directory else (
        stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    )
    if not regular or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise Rejected(f"Not a regular release {'directory' if directory else 'file'}: {path}")


def compare_payloads(zip_data, tar_data):
    import package_release  # Only the asset mode needs repository packaging code.

    # Independently read the approved build's final ZIP, not its pre-publication
    # memory or staging directory. Use its allowlisted bytes as the expected TAR
    # payload (MCP App and headless Sidecar). Both physical-container checks run
    # on the same bytes we hash;
    # stdlib logical entry views alone can hide malformed headers or trailing data.
    names = (*package_release.PLUGIN_FILES, *package_release.DIST_FILES)
    with zipfile.ZipFile(io.BytesIO(zip_data)) as archive:
        if not names or sorted(archive.namelist()) != sorted(names):
            raise Rejected("ZIP manifest does not match the release allowlist")
        payload = {name: archive.read(name) for name in names}
    try:
        package_release.verify_zip_bytes(zip_data, payload)
        package_release.verify_tar_bytes(tar_data, payload)
    except package_release.ReleaseError as exc:
        raise Rejected(str(exc)) from exc


def verify_assets(directory, tag):
    """Return the ZIP and TAR digests of a verified four-file output directory."""
    if TAG.fullmatch(tag) is None:
        raise Rejected("Expected a canonical vX.Y.Z asset tag")
    pairs = [(directory / name, directory / f"{name}.sha256")
             for name in (f"agent-team-{tag}.zip", "agent-team.tar.gz")]
    require_asset(directory, directory=True)
    # Compare names, not Path objects (Windows Path equality ignores case).
    if {file.name for file in directory.iterdir()} != {file.name for pair in pairs for file in pair}:
        raise Rejected("Expected exactly the ZIP, TAR.GZ and their two SHA-256 files")
    loaded = []
    for archive, checksum in pairs:
        require_asset(archive)
        require_asset(checksum)
        data = archive.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        expected = f"{digest}  {archive.name}\n".encode("ascii")
        with checksum.open("rb") as sidecar:
            if sidecar.read(len(expected) + 1) != expected:
                raise Rejected(f"SHA-256 file does not match {archive.name}")
        loaded.append((data, digest))
    (zip_data, zip_digest), (tar_data, tar_digest) = loaded
    compare_payloads(zip_data, tar_data)
    return zip_digest, tar_digest


def preflight():
    try:
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
        tag, commit, tag_oid = verify(
            os.environ["GITHUB_EVENT_NAME"], event, os.environ["GITHUB_REF"],
            os.environ["GITHUB_SHA"], os.environ.get("APPROVED_RELEASE_SHA", ""), git,
        )
        with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
            output.write(f"tag={tag}\ncommit={commit}\ntag_oid={tag_oid}\n")
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as exc:
        print(f"Release preflight rejected: {exc}", file=sys.stderr)
        return 1
    print(f"Verified {tag} at approved origin/main tip {commit}")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets", type=Path, metavar="DIR", help="verify both built archives and their sidecars")
    parser.add_argument("--tag", help="require the asset tag (default: v plus the checkout's package version)")
    parser.add_argument("--github-output", type=Path, metavar="FILE", help="append both verified digests")
    args = parser.parse_args(argv)
    if args.assets is None:
        if args.tag is not None or args.github_output is not None:
            parser.error("--tag and --github-output require --assets")
        return preflight()
    try:
        tag = args.tag
        if tag is None:
            package_json = Path(__file__).resolve().parents[1] / "package.json"
            tag = f"v{json.loads(package_json.read_text(encoding='utf-8'))['version']}"
        zip_digest, tar_digest = verify_assets(args.assets, tag)
        if args.github_output is not None:
            with args.github_output.open("a", encoding="utf-8", newline="\n") as output:
                output.write(f"zip_sha256={zip_digest}\ntar_sha256={tar_digest}\n")
    except (ValueError, KeyError, OSError, EOFError, zipfile.BadZipFile, zlib.error) as exc:
        print(f"Release assets rejected: {exc}", file=sys.stderr)
        return 1
    print(f"Verified four release assets for {tag}; ZIP SHA-256 {zip_digest}; TAR.GZ SHA-256 {tar_digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
