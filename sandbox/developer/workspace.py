"""Stateless Git workspace. Only the pinned container can execute the test command."""
from __future__ import annotations

import codecs
import difflib
import hashlib
import io
import json
import os
from pathlib import Path
import re
import resource
import signal
import subprocess
import sys
import tempfile
import time

PROTOCOL = "2025-11-25"
ROOT = Path(__file__).resolve().parent
MAX_FILE = 128 * 1024
MAX_OUTPUT = 8192
TEST_TIMEOUT = 10
MAX_SNAPSHOT = 4 * 1024 * 1024
MAX_FILES = 128
# JSON escaping may consume six bytes per input byte, plus paths and metadata.
MAX_MANIFEST = MAX_SNAPSHOT * 6 + 128 * 1024
MAX_PATCH = 128 * 1024
MAX_EDITS = 8
MAX_EDIT_CHARACTERS = 65536
PATH_PATTERN = r"^[A-Za-z0-9_][a-zA-Z0-9_./-]{0,239}$"


def safe_path(path: str) -> str:
    if not isinstance(path, str) or not re.fullmatch(PATH_PATTERN, path):
        raise ValueError("invalid path")
    if any(not part or part.startswith(".") for part in path.split("/")):
        raise ValueError("invalid path")
    return path


def sha(data: str) -> str:
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def validate_selection(repository: str, commit: str, editable: list[str], test: str, paths: list[str]) -> None:
    if (not isinstance(repository, str) or not re.fullmatch(r"[a-z][a-z0-9_]{0,13}", repository)
            or not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", commit)):
        raise ValueError("expected repository alias and full commit")
    if (not isinstance(editable, list) or not editable or len(editable) >= len(paths) or len(paths) > MAX_FILES
            or not isinstance(test, str) or not test.endswith(".py")):
        raise ValueError("invalid workspace selection")
    for path in [*paths, *editable]:
        safe_path(path)
    selected = set(paths)
    if (len(selected) != len(paths) or len(set(editable)) != len(editable) or test not in selected
            or test in editable or not selected.issuperset(editable)):
        raise ValueError("invalid or overlapping paths")
    # A workspace copied to disk cannot use a file as another file's parent.
    if any(str(parent) in selected for path in paths for parent in Path(path).parents):
        raise ValueError("conflicting file paths")


def validate_snapshot(data: dict) -> dict:
    if (not isinstance(data, dict) or set(data) != {"repository", "baseCommit", "test", "editable", "files"}
            or not isinstance(data["files"], dict)):
        raise ValueError("invalid workspace manifest")
    files = data["files"]
    validate_selection(data["repository"], data["baseCommit"], data["editable"], data["test"], list(files))
    total = 0
    for text in files.values():
        if (not isinstance(text, str) or "\x00" in text or "\r" in text or not text.endswith("\n")
                or text.startswith("version https://git-lfs.github.com/spec/")):
            raise ValueError("expected LF text without LFS pointers")
        size = len(text.encode("utf-8"))
        total += size
        if size > MAX_FILE or total > MAX_SNAPSHOT:
            raise ValueError("snapshot too large")
    return data


def decode_object(encoded: bytes) -> dict:
    def unique(pairs: list[tuple]) -> dict:
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("duplicate key")
        return result

    def invalid_constant(_value: str) -> None:
        raise ValueError("non-finite JSON")

    try:
        result = json.loads(encoded.decode("utf-8"), object_pairs_hook=unique, parse_constant=invalid_constant)
    except RecursionError:
        raise ValueError("JSON is too deeply nested") from None
    if not isinstance(result, dict):
        raise ValueError("expected JSON object")
    return result


def load_snapshot(path: Path) -> dict:
    if path.is_symlink() or not path.is_file():
        raise ValueError("expected a regular workspace manifest")
    with path.open("rb") as stream:
        encoded = stream.read(MAX_MANIFEST + 1)
    if len(encoded) > MAX_MANIFEST:
        raise ValueError("workspace manifest too large")
    return validate_snapshot(decode_object(encoded))


def runner_spec(test: str) -> dict:
    return {"version": "agat.python-test.v2", "encoding": "utf-8",
            "command": ["/usr/local/bin/python", "-B", "-s", "-S", test],
            "cwd": ".", "environment": {"LANG": "C.UTF-8"}, "timeoutSeconds": TEST_TIMEOUT,
            "maxOutputBytes": MAX_OUTPUT}


def snapshot_manifest(snapshot: dict) -> dict:
    validate_snapshot(snapshot)
    return {"contract": "agat.git-snapshot.v2", "repository": snapshot["repository"],
            "limits": {"maxSnapshotBytes": MAX_SNAPSHOT, "maxFileBytes": MAX_FILE, "maxPatchBytes": MAX_PATCH,
                       "maxFiles": MAX_FILES, "maxEdits": MAX_EDITS, "maxEditCharacters": MAX_EDIT_CHARACTERS},
            "fileBytes": {path: len(text.encode("utf-8")) for path, text in snapshot["files"].items()},
            "baseCommit": snapshot["baseCommit"], "editable": sorted(snapshot["editable"]),
            "files": {path: sha(text) for path, text in snapshot["files"].items()},
            "runner": runner_spec(snapshot["test"])}


def manifest_hash(manifest: dict) -> str:
    # Keys and identifiers are ASCII. The original file bytes are represented only by their SHA-256.
    return sha(json.dumps(manifest, sort_keys=True, separators=(",", ":"), allow_nan=False))


def catalog(snapshot: dict) -> list[dict]:
    version = manifest_hash(snapshot_manifest(snapshot))
    commit = snapshot["baseCommit"]
    path = {"type": "string", "pattern": PATH_PATTERN}
    changes = {"type": "array", "minItems": 1, "maxItems": MAX_EDITS, "items": {
        "type": "object", "additionalProperties": False,
        "properties": {"path": path, "beforeSha256": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
                       "text": {"type": "string", "minLength": 1, "maxLength": MAX_EDIT_CHARACTERS}},
        "required": ["path", "beforeSha256", "text"],
    }}
    tools = []
    for name, description in (
        ("inspect", "List files or read one UTF-8 file. Use the returned snapshotSha256 and file SHA-256 for edits."),
        ("diff", "Preview a patch replacing editable files with full text ending in LF."),
        ("verify", "Test a patch in a new isolated copy. Supply the same edits as for diff. Check passed and exitCode."),
    ):
        read = name == "inspect"
        tools.append({
            "name": name,
            "description": f'{snapshot["repository"]} @ {commit}. {description}',
            "inputSchema": {"$id": f"urn:agat:git-workspace:1.3:{name}:{version}",
                            "type": "object", "additionalProperties": False,
                            "properties": {"baseCommit": {"type": "string", "const": commit},
                                           "snapshotSha256": {"type": "string", "const": version},
                                           **({"path": path} if read else {"edits": changes})},
                            "required": ["baseCommit"] if read else ["baseCommit", "snapshotSha256", "edits"]},
            "annotations": {"readOnlyHint": True} if read else {"idempotentHint": True} if name == "diff" else {},
        })
    return tools


def limit_test() -> None:
    for key, limit in ((resource.RLIMIT_CPU, 8), (resource.RLIMIT_NOFILE, 64),
                       (resource.RLIMIT_NPROC, 32), (resource.RLIMIT_FSIZE, 256 * 1024),
                       (resource.RLIMIT_CORE, 0)):
        _, hard = resource.getrlimit(key)
        value = min(limit, hard) if hard != resource.RLIM_INFINITY else limit
        resource.setrlimit(key, (value, value))


def decode_output(raw: bytes) -> tuple[str, bool]:
    # A byte limit can bisect a valid character. Omit that suffix only if more output exists.
    # Malformed data within the returned prefix is not a successful text result.
    try:
        return codecs.utf_8_decode(raw[:MAX_OUTPUT], "strict", len(raw) <= MAX_OUTPUT)[0], False
    except UnicodeDecodeError:
        return "", True


def require_container() -> None:
    # Reject accidental direct host execution. Isolation itself is enforced by
    # the OCI executor, never by this check or the Python interpreter.
    if sys.platform != "linux" or ROOT != Path("/opt/agat") or os.getuid() != 65532:
        raise RuntimeError("container required")


def _run_test_process(runner: dict, directory: str, out, err) -> tuple[int, bool]:
    # Do not raise from the handler between fork and receipt of the handle,
    # or while collecting the whole group after a timeout or cancellation.
    require_container()
    cancelled = False

    def cancel(*_args) -> None:
        nonlocal cancelled
        cancelled = True

    previous = signal.signal(signal.SIGTERM, cancel)
    timed_out = False
    try:
        if cancelled:
            raise SystemExit(1)
        process = subprocess.Popen(runner["command"], cwd=directory, env=runner["environment"], stdin=subprocess.DEVNULL,
                                   stdout=out, stderr=err, start_new_session=True, preexec_fn=limit_test)
        try:
            deadline = time.monotonic() + runner["timeoutSeconds"]
            while not cancelled:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    timed_out = True
                    break
                # Keep the leader's PID reserved until its descendants are
                # stopped, including after an otherwise successful test.
                if os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG) is not None:
                    timed_out = time.monotonic() >= deadline
                    break
                time.sleep(min(0.01, remaining))
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            finally:
                process.wait(timeout=1)
    finally:
        signal.signal(signal.SIGTERM, previous)
    if cancelled:
        raise SystemExit(1)
    return process.returncode, timed_out


def run_test(snapshot: dict, files: dict[str, str]) -> dict:
    require_container()
    runner = runner_spec(safe_path(snapshot["test"]))
    command = runner["command"]
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        directory = Path(tmp)
        for name, text in files.items():
            target = directory / safe_path(name)
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("x", encoding="utf-8", newline="") as stream:
                stream.write(text)
        with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
            exit_code, timed_out = _run_test_process(runner, tmp, out, err)
            out.seek(0)
            err.seek(0)
            stdout, stderr = out.read(MAX_OUTPUT + 1), err.read(MAX_OUTPUT + 1)
            truncated = max(len(stdout), len(stderr)) > MAX_OUTPUT
            output, bad_output = decode_output(stdout)
            errors, bad_errors = decode_output(stderr)
            invalid = bad_output or bad_errors
            return {"command": command, "cwd": ".", "python": sys.version.split()[0],
                    "exitCode": exit_code, "timedOut": timed_out, "truncated": truncated,
                    "stdout": output, "stderr": errors, "invalidUtf8": invalid,
                    "passed": exit_code == 0 and not timed_out and not truncated and not invalid}


def execute(snapshot: dict, tool: str, args: dict) -> dict:
    manifest = snapshot_manifest(snapshot)
    if not isinstance(args, dict) or args.get("baseCommit") != snapshot["baseCommit"]:
        raise ValueError("wrong base commit")
    version = manifest_hash(manifest)
    if (tool != "inspect" or "snapshotSha256" in args) and args.get("snapshotSha256") != version:
        raise ValueError("wrong workspace snapshot")
    files = snapshot["files"].copy()
    editable = set(snapshot["editable"])
    result = {"contract": "agat.git-workspace.v1", "operation": tool,
              "repository": snapshot["repository"], "baseCommit": snapshot["baseCommit"], "snapshotSha256": version}
    result["snapshot"] = manifest
    if tool == "inspect":
        if set(args) - {"baseCommit", "snapshotSha256", "path"}:
            raise ValueError("unexpected argument")
        if "path" in args:
            path = safe_path(args["path"])
            return {**result, "path": path, "text": files[path],
                    "sha256": sha(files[path]), "editable": path in editable}
        return {**result, "files": sorted(files), "editable": sorted(editable), "test": snapshot["test"]}
    if tool not in {"diff", "verify"} or set(args) != {"baseCommit", "snapshotSha256", "edits"}:
        raise ValueError("unsupported operation")
    edits = args["edits"]
    if not isinstance(edits, list) or not 1 <= len(edits) <= MAX_EDITS:
        raise ValueError("invalid edits")
    changed = {}
    for edit in edits:
        if not isinstance(edit, dict) or set(edit) != {"path", "beforeSha256", "text"}:
            raise ValueError("invalid edit")
        path = safe_path(edit["path"])
        if path not in editable or path == snapshot["test"] or path in changed:
            raise ValueError("file not editable")
        before, after = files[path], edit["text"]
        if sha(before) != edit["beforeSha256"] or before == after:
            raise ValueError("edit conflict")
        if (not isinstance(after, str) or not after.endswith("\n") or "\x00" in after or "\r" in after
                or len(after) > MAX_EDIT_CHARACTERS or len(after.encode()) > MAX_FILE):
            raise ValueError("invalid replacement")
        files[path] = after
        changed[path] = {"beforeSha256": sha(before), "afterSha256": sha(after)}
    # An edit batch replaces files together. Its final size is independent of edit order.
    workspace_bytes = sum(len(text.encode("utf-8")) for text in files.values())
    if workspace_bytes > MAX_SNAPSHOT:
        raise ValueError("edited workspace too large")
    # Git counts LF-delimited lines only. Other Unicode separators are file contents.
    patch = "".join(line for p in sorted(changed) for line in difflib.unified_diff(
        io.StringIO(snapshot["files"][p]).readlines(), io.StringIO(files[p]).readlines(), "a/" + p, "b/" + p))
    if not patch or len(patch.encode()) > MAX_PATCH:
        raise ValueError("oversized patch")
    result.update(changes=changed, patch=patch, patchSha256=sha(patch), workspaceBytes=workspace_bytes)
    if tool == "verify":
        result.update(run_test(snapshot, files))
    return result


def main() -> None:
    if len(sys.argv) != 1:
        raise ValueError("unexpected workspace arguments")
    snapshot = load_snapshot(ROOT / "workspace.json")
    state = "start"
    while line := sys.stdin.buffer.readline(256 * 1024):
        if not line.endswith(b"\n"):
            raise ValueError("invalid frame")
        request = decode_object(line)
        method = request["method"]
        if method == "notifications/initialized" and state == "initialized":
            state = "ready"
            continue
        answer = {"jsonrpc": "2.0", "id": request["id"]}
        if method == "initialize" and state == "start":
            answer["result"] = {"protocolVersion": PROTOCOL, "capabilities": {"tools": {}},
                                "serverInfo": {"name": "agat.git-workspace", "version": "1.3.0"}}
            state = "initialized"
        elif method == "tools/list" and state == "ready":
            answer["result"] = {"tools": catalog(snapshot)}
        elif method == "tools/call" and state == "ready":
            try:
                data = execute(snapshot, request["params"]["name"], request["params"]["arguments"])
                answer["result"] = {"content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False)}],
                                    "isError": data.get("passed") is False}
            except (KeyError, ValueError, TypeError, RuntimeError, OSError, subprocess.SubprocessError):
                answer["result"] = {"content": [{"type": "text", "text": "Workspace operation rejected. Check base, snapshotSha256, editable paths, hashes and limits."}], "isError": True}
        else:
            answer["error"] = {"code": -32601, "message": "Unsupported method or state"}
        print(json.dumps(answer, ensure_ascii=False, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
