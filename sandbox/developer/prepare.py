"""Build a minimal OCI context from an explicit allowlist of Git objects."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess

if __package__:
    from .workspace import MAX_FILE, MAX_SNAPSHOT, PROTOCOL, ROOT, catalog, safe_path
else:
    from workspace import MAX_FILE, MAX_SNAPSHOT, PROTOCOL, ROOT, catalog, safe_path


def snapshot(repo: Path, name: str, commit: str, editable: list[str], test: str, read: list[str]) -> dict:
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,13}", name) or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", commit):
        raise ValueError("expected repository alias and full commit")
    paths = [test, *editable, *read]
    if not editable or len(paths) > 128 or len(set(paths)) != len(paths) or not test.endswith(".py"):
        raise ValueError("invalid or overlapping paths")
    for path in paths:
        safe_path(path)

    def git(*args: str) -> bytes:
        return subprocess.check_output(["git", "--no-replace-objects", "--literal-pathspecs",
                                        "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                                        *args], cwd=repo, timeout=10, env={"PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
                                        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
                                        "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": "", "GIT_TERMINAL_PROMPT": "0"})

    if git("cat-file", "-t", commit).strip() != b"commit":
        raise ValueError("commit required")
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
        text = git("cat-file", "blob", oid).decode("utf-8")
        if ("\x00" in text or "\r" in text or not text.endswith("\n")
                or text.startswith("version https://git-lfs.github.com/spec/")):
            raise ValueError("expected LF text without LFS pointers")
        files[path] = text
    return {"repository": name, "baseCommit": commit, "test": test, "editable": editable, "files": files}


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
        for profile in profiles(json.loads(manifest.read_text("utf-8")), args.image):
            print(json.dumps(profile, ensure_ascii=False))
        return
    if not all([args.repo, args.name, args.commit, args.test, args.edit]):
        parser.error("--repo, --name, --commit, --test and --edit required")
    data = snapshot(args.repo, args.name, args.commit, args.edit, args.test, args.read)
    args.output.mkdir(mode=0o700)
    manifest.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
    for name in ["workspace.py", "stdio_bridge.py", "Dockerfile"]:
        shutil.copyfile(ROOT / name, args.output / name)


if __name__ == "__main__":
    main()
