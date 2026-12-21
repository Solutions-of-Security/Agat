"""Local, opt-in integration check. Builds a synthetic repository, never pushes an image."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import uuid

from prepare import profiles
from workspace import ROOT, load_snapshot, manifest_hash, sha, snapshot_manifest


# Test-only PID 1 stays alive after the actual bridge exits. Container teardown
# must not hide a surviving test group or an implicit retry.
STOP_CHECK = """
import json, os, signal, subprocess, sys, time
from pathlib import Path

envelope = json.load(sys.stdin)
assert os.getpid() == 1
for reason in ("terminate", "timeout", "test-timeout"):
    marker = Path("/tmp/started")
    marker.unlink(missing_ok=True)
    payload = dict(envelope, timeoutSeconds=4 if reason == "timeout" else 25)
    source = Path("/tmp/input")
    source.write_text(json.dumps(payload))
    started = time.monotonic()
    bridge = subprocess.Popen(sys.argv[1:], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              env={**os.environ, "AGAT_TOOL_INPUT_FILE": str(source)})
    deadline = time.monotonic() + 4
    while not marker.is_file() or not marker.read_text().endswith("\\n"):
        assert bridge.poll() is None and time.monotonic() < deadline, "missing test"
        time.sleep(0.01)
    pids = list(map(int, marker.read_text().split()))
    assert len(pids) == 2 and len(set(pids)) == 2
    assert os.getpgid(pids[0]) == os.getpgid(pids[1]) == pids[0]
    if reason == "terminate":
        bridge.send_signal(signal.SIGTERM)
    output, errors = bridge.communicate(timeout=15 if reason == "test-timeout" else 5)
    elapsed = time.monotonic() - started
    assert errors == b""
    if reason == "test-timeout":
        assert elapsed >= 10, "test ended before its declared timeout"
        assert bridge.returncode == 0
        reply = json.loads(output)
        assert reply["serverSha256"] == envelope["serverSha256"] and reply["isError"] is True
        assert len(reply["content"]) == 1 and reply["content"][0]["type"] == "text"
        receipt = json.loads(reply["content"][0]["text"])
        for key in ("baseCommit", "snapshotSha256"):
            assert receipt[key] == payload["arguments"][key]
        assert receipt["timedOut"] and not receipt["passed"] and receipt["exitCode"] == -signal.SIGKILL
    else:
        if reason == "timeout":
            assert elapsed >= 2, "bridge ended before its timeout"
        assert bridge.returncode == 1 and output == b"", "unexpected bridge response"
    deadline = time.monotonic() + 1
    while True:
        try:
            os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            break
        assert time.monotonic() < deadline, "test group still present after " + reason
        time.sleep(0.01)
    assert all(not Path("/proc", str(pid)).exists() for pid in pids)
    assert len(marker.read_text().splitlines()) == 1, "replayed test"
    print(reason, "one test, both processes stopped", round(elapsed, 3), flush=True)
"""

WAITING_TEST = """
import os, subprocess, sys, time
subprocess.Popen([sys.executable, "-I", "-B", "-c", '''
import os, time
with open("/tmp/started", "a") as stream:
    print(os.getppid(), os.getpid(), file=stream)
time.sleep(20)
'''])
time.sleep(20)
"""


def main() -> None:
    if not __debug__:
        raise RuntimeError("run this test without Python optimization")
    with tempfile.TemporaryDirectory(prefix="agat-workspace-") as tmp:
        repo, context = Path(tmp) / "repo", Path(tmp) / "context"
        repo.mkdir()
        git = ["git", "-C", str(repo), "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"]
        subprocess.run([*git, "init", "-q"], check=True)
        original = "def add(a,b):\n    return a-b\n"
        (repo / "lib.py").write_text(original)
        (repo / "test.py").write_text("import lib\nassert lib.add(3,2) == 5\nprint('ok')\n")
        subprocess.run([*git, "add", "lib.py", "test.py"], check=True)
        subprocess.run([*git, "-c", "user.name=test", "-c", "user.email=test@example.invalid",
                        "commit", "-m", "fixture", "-q"], check=True)
        base = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()
        subprocess.run([sys.executable, "-B", str(ROOT / "prepare.py"), str(context), "--repo", str(repo),
                        "--name", "demo", "--commit", base, "--test", "test.py", "--edit", "lib.py"], check=True)
        data = load_snapshot(context / "workspace.json")
        name = "agat-workspace-test:" + uuid.uuid4().hex
        subprocess.run(["docker", "buildx", "build", "--load", "--network=none", "-t", name, str(context)],
                       check=True, timeout=180)
        try:
            digest = subprocess.check_output(["docker", "image", "inspect", "--format", "{{.Id}}", name], text=True).strip()
            definitions = {p["sandbox"]["tool"]["name"]: p["sandbox"] for p in profiles(data, "test/image@" + digest)}
            tools = {name: profile["tool"] for name, profile in definitions.items()}
            docker = ["docker", "run", "--rm", "--network=none", "--read-only", "--cap-drop=ALL",
                      "--pids-limit=40", "--memory=256m", "--cpus=1", "--security-opt=no-new-privileges",
                      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=16m", "-e", "AGAT_TOOL_INPUT_FILE=/dev/stdin",
                      "-e", "AGAT_MAX_OUTPUT_BYTES=1000000", "-i", name]

            identities = {}

            def invoke(mode: str, tool: str, args: dict, failure: bool = False) -> dict:
                payload = json.dumps({"mode": mode, "profile": "check", "tool": tools[tool],
                                      "arguments": args, "timeoutSeconds": 25,
                                      **({"serverSha256": identities[tool]} if mode == "call" else {})})
                result = json.loads(subprocess.check_output(docker, input=payload.encode(), timeout=35))
                if mode == "catalog":
                    assert result["verified"] is True and result["protocolVersion"] == "2025-11-25"
                    assert result["directCall"] is True and result["profile"] == "check"
                    identities[tool] = result["serverSha256"]
                    return result
                assert result["serverSha256"] == identities[tool]
                assert result["isError"] is failure
                return json.loads(result["content"][0]["text"])

            for tool in ("inspect", "diff", "verify"):
                invoke("catalog", tool, {})
            assert len(set(identities.values())) == 1 and len(identities["verify"]) == 64
            mismatch = json.dumps({"mode": "call", "profile": "check", "tool": tools["inspect"],
                                   "arguments": {"baseCommit": base, "path": "lib.py"}, "timeoutSeconds": 25,
                                   "serverSha256": "0" * 64})
            assert json.loads(subprocess.check_output(docker, input=mismatch.encode(), timeout=35)) == {"serverChanged": True}
            read = invoke("call", "inspect", {"baseCommit": base, "path": "lib.py"})
            assert read["text"] == original and read["sha256"] == sha(original)
            edit = {"path": "lib.py", "text": original.replace("a-b", "a+b"), "beforeSha256": read["sha256"]}
            manifest = snapshot_manifest(data)
            version = manifest_hash(manifest)
            assert read["snapshotSha256"] == version and read["snapshot"] == manifest
            args = {"baseCommit": base, "snapshotSha256": version, "edits": [edit]}
            preview = invoke("call", "diff", args)
            assert preview["snapshotSha256"] == version and preview["snapshot"] == manifest
            subprocess.run([*git, "apply", "--check", "-"], input=preview["patch"].encode(), check=True)
            for _ in range(3):
                check = invoke("call", "verify", args)
                assert check["snapshotSha256"] == version and check["snapshot"] == manifest
                assert check["command"] == manifest["runner"]["command"]
                assert check["workspaceBytes"] == preview["workspaceBytes"] and not check["invalidUtf8"]
                assert check["passed"] and check["exitCode"] == 0 and check["stdout"] == "ok\n"
                assert check["patch"] == preview["patch"] and check["patchSha256"] == sha(preview["patch"])
            for replacement in ["    return a", "    print('x' * 9000)\n    return a+b"]:
                edit["text"] = "def add(a,b):\n" + replacement + "\n"
                failed = invoke("call", "verify", args, failure=True)
                assert not failed["passed"] and (failed["exitCode"] != 0 or failed["truncated"])
                assert len(failed["stdout"].encode()) <= 8192 and len(failed["stderr"].encode()) <= 8192
            for stream in ("stdout", "stderr"):
                edit["text"] = f"import sys\ndef add(a,b):\n    sys.{stream}.buffer.write(b'\\xff')\n    return a+b\n"
                invalid = invoke("call", "verify", args, failure=True)
                assert not invalid["passed"] and invalid["exitCode"] == 0 and invalid["invalidUtf8"]
                assert invalid[stream] == "" and not invalid["truncated"]
            edit["text"] = WAITING_TEST
            waiting = {"mode": "call", "profile": "check", "tool": tools["verify"], "arguments": args,
                       "serverSha256": identities["verify"]}
            subprocess.run([*docker[:-1], "--init=false", "--entrypoint", "/usr/local/bin/python", name,
                            "-I", "-B", "-c", STOP_CHECK, *definitions["verify"]["command"]],
                           input=json.dumps(waiting).encode(), check=True, timeout=35)
            assert (repo / "lib.py").read_text() == original
            print(json.dumps({"digest": digest, "patchSha256": check["patchSha256"],
                              "verified": 3, "negative": 4, "sourceUnchanged": True}))
        finally:
            subprocess.run(["docker", "image", "rm", name], check=True, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    main()
