"""Build a minimal OCI context from an explicit allowlist of Git objects."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

if __name__ == "__main__":
    # Running this tool from the selected checkout must not write a cache there.
    sys.dont_write_bytecode = True

if __package__:
    from .workspace import (
        MAX_FILE, MAX_SNAPSHOT, PROTOCOL, ROOT, catalog, load_snapshot, validate_selection, validate_snapshot,
    )
else:
    from workspace import (
        MAX_FILE, MAX_SNAPSHOT, PROTOCOL, ROOT, catalog, load_snapshot, validate_selection, validate_snapshot,
    )


def snapshot(repo: Path, name: str, commit: str, editable: list[str], test: str, read: list[str],
             *, output: Path | None = None) -> dict:
    if not isinstance(editable, list) or not isinstance(read, list):
        raise ValueError("editable and read paths must be lists")
    paths = [test, *editable, *read]
    validate_selection(name, commit, editable, test, paths)

    def git(*args: str) -> bytes:
        return subprocess.check_output(["git", "--no-replace-objects", "--literal-pathspecs",
                                        "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                                        *args], cwd=repo, timeout=10, env={"PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
                                        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
                                        "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": "", "GIT_TERMINAL_PROMPT": "0"})

    # A path read from a subdirectory is relative to that directory in
    # ls-tree, while the resulting patch names paths from the root.
    def git_path(option: str) -> Path:
        return (repo / os.fsdecode(git("rev-parse", option).removesuffix(b"\n"))).resolve(strict=True)

    bare = git("rev-parse", "--is-bare-repository").strip() == b"true"
    git_dir = git_path("--absolute-git-dir")
    root = git_dir if bare else git_path("--show-toplevel")
    if not repo.samefile(root):
        raise ValueError("expected the repository root")
    if output is not None:
        protected = {root, git_dir, git_path("--git-common-dir")}
        # Also keep build files out of other registered checkouts. Do not
        # assume the parent of a bare repo named ".git" is a worktree.
        for record in git("worktree", "list", "--porcelain", "-z").split(b"\0\0"):
            fields = record.split(b"\0")
            if b"bare" in fields or not fields[0].startswith(b"worktree "):
                continue
            checkout = Path(os.fsdecode(fields[0][len(b"worktree "):]))
            if checkout.is_absolute() and checkout.is_dir():
                protected.add(checkout)
        # Compare filesystem identities. Case and Unicode normalization
        # can give one directory multiple spellings on the same volume.
        parent = output.parent.resolve(strict=True)
        ancestors = (parent, *parent.parents)
        if any(ancestor.samefile(directory) for directory in protected for ancestor in ancestors):
            raise ValueError("build context must be outside the repository and its Git metadata")

    # Git accepts a 40-character abbreviation of a SHA-256 ID. Require
    # the exact ID of a commit in this repository, not a prefix or tag.
    try:
        resolved = git("rev-parse", "--verify", "--quiet", "--end-of-options", commit + "^{commit}")
    except subprocess.CalledProcessError as error:
        raise ValueError("expected a full commit ID") from error
    if resolved.strip() != commit.encode("ascii"):
        raise ValueError("expected a full commit ID")
    files: dict[str, str] = {}
    total = 0
    for path in paths:
        item = git("ls-tree", "-z", commit, "--", path).decode("utf-8")
        entry, _, relative = item.partition("\t")
        if relative != path + "\x00" or not re.fullmatch(r"100(644|755) blob [a-f0-9]+", entry):
            raise ValueError("only regular files at this commit are allowed")
        oid = entry.split()[2]
        size = int(git("cat-file", "-s", oid))
        total += size
        if size > MAX_FILE or total > MAX_SNAPSHOT:
            raise ValueError("snapshot too large")
        files[path] = git("cat-file", "blob", oid).decode("utf-8")
    return validate_snapshot({"repository": name, "baseCommit": commit, "test": test,
                              "editable": editable, "files": files})


def profiles(data: dict, image: str) -> list[dict]:
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._/:-]*@sha256:[a-f0-9]{64}", image):
        raise ValueError("image digest required")
    return [{"name": f'{data["repository"]} · {tool["name"]}',
             "namespace": f'{data["repository"]}_{tool["name"]}', "transport": "container",
             "defaultPolicy": "approval", "trustAnnotations": True,
             "sandbox": {"image": image, "tool": tool, "timeoutSeconds": 30, "memoryMiB": 256,
                         "cpuMillis": 1000, "egress": [],
                         "command": ["/opt/agat/stdio-bridge", PROTOCOL, "/usr/local/bin/python",
                                     "-I", "-B", "/opt/agat/workspace.py"]}} for tool in catalog(data)]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--image")
    parser.add_argument("--repo", type=Path)
    parser.add_argument("--name")
    parser.add_argument("--commit")
    parser.add_argument("--test")
    parser.add_argument("--edit", action="append", default=[])
    parser.add_argument("--read", action="append", default=[])
    args = parser.parse_args()
    manifest = args.output / "workspace.json"
    if args.image:
        for profile in profiles(load_snapshot(manifest), args.image):
            print(json.dumps(profile, ensure_ascii=False))
        return
    if not all([args.repo, args.name, args.commit, args.test, args.edit]):
        parser.error("--repo, --name, --commit, --test and --edit required")
    data = snapshot(args.repo, args.name, args.commit, args.edit, args.test, args.read, output=args.output)
    args.output.mkdir(mode=0o700)
    manifest.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
    for name in ["workspace.py", "stdio_bridge.py", "Dockerfile"]:
        shutil.copyfile(ROOT / name, args.output / name)


if __name__ == "__main__":
    main()
