#!/usr/local/bin/python -I
"""One MCP stdio session per isolated OCI job. No process pooling or retries."""
from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

PROTOCOL = "2025-11-25"

# Start only the same isolated interpreter until the parent owns the session
# handle. The configured server (including its exec) starts under the alarm.
# Read exactly one byte, leaving subsequent MCP frames for the new executable.
LAUNCH = """
import os, signal, sys
if os.read(0, 1) != b"+":
    raise SystemExit(1)
# Match Popen(restore_signals=True) for non-Python servers, too.
for name in ("SIGPIPE", "SIGXFZ", "SIGXFSZ"):
    if hasattr(signal, name):
        signal.signal(getattr(signal, name), signal.SIG_DFL)
os.execve(sys.argv[1], sys.argv[1:], {"LANG": "C.UTF-8"})
"""


def unique(pairs: list[tuple]) -> dict:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate key")
    return result


def invalid_constant(_value: str) -> None:
    raise ValueError("non-finite JSON")


def encode(value: dict) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8") + b"\n"


def write_all(fd: int, data: bytes) -> None:
    # A buffered flush interrupted by SIGTERM can be retried by close()
    # against a full pipe. Never queue bytes outside the interruptible loop.
    pending = memoryview(data)
    while pending:
        written = os.write(fd, pending)
        if not written:
            raise BrokenPipeError()
        pending = pending[written:]


def exchange(child: subprocess.Popen, request: dict, maximum: int) -> dict:
    write_all(child.stdin.fileno(), encode({"jsonrpc": "2.0", **request}))
    if "id" not in request:
        return {}
    line = child.stdout.readline(maximum + 1)
    if len(line) > maximum or not line.endswith(b"\n"):
        raise ValueError("invalid framing")
    response = json.loads(line.decode("utf-8"), object_pairs_hook=unique, parse_constant=invalid_constant)
    if (not isinstance(response, dict) or response.get("jsonrpc") != "2.0"
            or type(response.get("id")) is not int or response["id"] != request["id"]
            or "error" in response or not isinstance(response.get("result"), dict)):
        raise ValueError("invalid response")
    return response["result"]


def session(child: subprocess.Popen, envelope: dict, maximum: int) -> dict:
    hello = exchange(child, {"id": 1, "method": "initialize", "params": {
        "protocolVersion": PROTOCOL, "capabilities": {},
        "clientInfo": {"name": "agat.managed-stdio", "version": "1.0.0"}}}, maximum)
    if (hello.get("protocolVersion") != PROTOCOL or not isinstance(hello.get("capabilities", {}).get("tools"), dict)
            or not isinstance(hello.get("serverInfo", {}).get("name"), str)
            or not isinstance(hello["serverInfo"].get("version"), str)):
        raise ValueError("incompatible handshake")
    exchange(child, {"method": "notifications/initialized"}, maximum)
    catalog = exchange(child, {"id": 2, "method": "tools/list", "params": {}}, maximum)
    tools = catalog["tools"]
    if "nextCursor" in catalog or not isinstance(tools, list) or not 1 <= len(tools) <= 64:
        raise ValueError("expected single page")
    expected = envelope["tool"]
    hits = [tool for tool in tools if tool["name"] == expected["name"]]
    if len(hits) != 1:
        raise ValueError("tool missing or ambiguous")
    # Each tool call starts a new child. Check the selected tool again even
    # when an earlier catalog session allowed a regular tools/call.
    execution = hits[0].get("execution", {})
    if not isinstance(execution, dict) or execution.get("taskSupport", "forbidden") not in ("forbidden", "optional"):
        raise ValueError("expected direct MCP tool")
    for key in ["inputSchema", "outputSchema", "annotations"]:
        if json.dumps(expected.get(key), sort_keys=True) != json.dumps(hits[0].get(key), sort_keys=True):
            raise ValueError("contract changed")
    if envelope["mode"] == "catalog":
        return {"protocolVersion": PROTOCOL, "profile": envelope["profile"], "verified": True, "directCall": True}
    if envelope["mode"] != "call":
        raise ValueError("invalid action")
    response = exchange(child, {"id": 3, "method": "tools/call",
                                "params": {"name": expected["name"], "arguments": envelope["arguments"]}}, maximum)
    if (not isinstance(response.get("content"), list) or not response["content"]
            or not isinstance(response.get("isError", False), bool)
            or any(item.get("type") != "text" or not isinstance(item.get("text"), str) for item in response["content"])):
        raise ValueError("expected text tool result")
    return {"content": [{"type": "text", "text": item["text"]} for item in response["content"]],
            "isError": response.get("isError", False)}


def finish(child: subprocess.Popen) -> None:
    # The server must finish the single session on EOF, with no further
    # messages or diagnostics on stdout. Keep the original alarm as a cap.
    remaining, _ = signal.getitimer(signal.ITIMER_REAL)
    if remaining <= 0:
        raise TimeoutError()
    signal.setitimer(signal.ITIMER_REAL, min(remaining, 0.5))
    child.stdin.close()
    if child.stdout.read(1):
        raise ValueError("unexpected stdout after response")
    if hasattr(os, "waitid") and hasattr(os, "WNOWAIT"):
        # Keep the session leader's PID reserved until its group is stopped.
        status = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
        success = status.si_code == os.CLD_EXITED and status.si_status == 0
    else:
        success = child.wait() == 0
    if not success:
        raise ValueError("server exit")


def stop(child: subprocess.Popen) -> None:
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    finally:
        child.stdin.close()
        child.stdout.close()
        child.wait(timeout=1)


def invoke(command: list[str], envelope: dict, maximum: int, seconds: float) -> dict:
    child = None
    active = cancelled = False

    def interrupt(*_args) -> None:
        # Do not raise between fork and assignment of the process handle,
        # or while cleaning up a previous interrupt.
        nonlocal cancelled, active
        cancelled = True
        if active:
            active = False
            raise TimeoutError()

    previous = {number: signal.signal(number, interrupt) for number in (signal.SIGALRM, signal.SIGTERM)}
    try:
        if seconds <= 0:
            raise TimeoutError()
        signal.setitimer(signal.ITIMER_REAL, seconds)
        launcher = [sys.executable, "-I", "-S", "-B", "-c", LAUNCH, *command]
        child = subprocess.Popen(launcher, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 env={"LANG": "C.UTF-8"}, start_new_session=True)
        try:
            active = True
            if cancelled:
                raise TimeoutError()
            write_all(child.stdin.fileno(), b"+")
            result = session(child, envelope, maximum)
            finish(child)
        finally:
            active = False
    finally:
        signal.alarm(0)
        try:
            if child is not None:
                stop(child)
        finally:
            for number, handler in previous.items():
                signal.signal(number, handler)
    if cancelled:
        raise TimeoutError()
    return result


def publish(result: dict, maximum: int, deadline: float) -> None:
    # Write without buffering so exiting after a partial write never retries it.
    # Short profiles may have less than a second left after the session.
    def interrupt(*_args) -> None:
        raise TimeoutError()

    previous = {number: signal.signal(number, interrupt) for number in (signal.SIGALRM, signal.SIGTERM)}
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError()
        signal.setitimer(signal.ITIMER_REAL, min(1.0, remaining))
        encoded = encode(result)
        if len(encoded) > maximum:
            raise ValueError("output too large")
        write_all(sys.stdout.fileno(), encoded)
    finally:
        signal.alarm(0)
        for number, handler in previous.items():
            signal.signal(number, handler)


def main() -> None:
    started = time.monotonic()
    if sys.argv[1] != PROTOCOL or not os.path.isabs(sys.argv[2]):
        raise ValueError("unsupported revision or executable")
    maximum = min(4 * 1024 * 1024, max(1, int(os.environ["AGAT_MAX_OUTPUT_BYTES"])))
    with Path(os.environ["AGAT_TOOL_INPUT_FILE"]).open("rb") as stream:
        payload = stream.read(128 * 1024 + 1)
    if len(payload) > 128 * 1024:
        raise ValueError("input too large")
    envelope = json.loads(payload.decode("utf-8"), object_pairs_hook=unique, parse_constant=invalid_constant)
    duration = int(envelope["timeoutSeconds"])
    deadline = started + duration
    seconds = min(115, max(1, duration - 2), deadline - time.monotonic())
    result = invoke(sys.argv[2:], envelope, maximum, seconds)
    publish(result, maximum, deadline)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Neither host errors nor subprocess logs are copied to the Kubernetes log.
        raise SystemExit(1)
