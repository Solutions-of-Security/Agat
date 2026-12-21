#!/usr/local/bin/python -I
"""One MCP stdio session per isolated OCI job. No process pooling or retries."""
from __future__ import annotations

from decimal import Decimal
import hashlib
import json
import math
import os
from pathlib import Path
import secrets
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


def checked_float(text: str) -> float:
    # The coordinator supplies binary64 values. A rounded number could make
    # two distinct schemas compare equal, even before tools/call.
    number = float(text)
    if number == 0:
        if any(digit in "123456789" for digit in text.lower().partition("e")[0]):
            raise ValueError("number underflow")
    elif not math.isfinite(number) or Decimal(text) != Decimal(str(number)):
        raise ValueError("number cannot round-trip")
    return number


def checked_integer(text: str) -> int:
    checked_float(text)
    return int(text)


def decode(payload: bytes) -> dict:
    value = json.loads(payload.decode("utf-8"), object_pairs_hook=unique, parse_float=checked_float,
                       parse_int=checked_integer, parse_constant=checked_float)
    if not isinstance(value, dict):
        raise ValueError("expected object")
    # Reject unpaired surrogates, including in keys and unused metadata.
    encode(value)
    return value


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


def expect_idle(stream) -> None:
    # select alone misses a second line already prefetched by BufferedReader.
    # Nonblocking read returns None for an idle pipe and b"" for EOF.
    fd = stream.fileno()
    blocking = os.get_blocking(fd)
    try:
        os.set_blocking(fd, False)
        if stream.read(1) is not None:
            raise ValueError("unexpected data or EOF before request")
    finally:
        os.set_blocking(fd, blocking)


def request_id(step: int) -> int:
    # Fresh ids distinguish delayed or premature replies. The low bits
    # distinguish all three requests even if the random parts coincide.
    return (secrets.randbits(50) << 2) | step


def exchange(child: subprocess.Popen, request: dict, maximum: int) -> dict:
    frame = encode({"jsonrpc": "2.0", **request})
    expect_idle(child.stdout)
    write_all(child.stdin.fileno(), frame)
    if "id" not in request:
        return {}
    return read_reply(child.stdout, request["id"], maximum)


def read_reply(stream, expected_id: int, maximum: int) -> dict:
    line = stream.readline(maximum + 1)
    if len(line) > maximum or not line.endswith(b"\n") or b"\r" in line.removesuffix(b"\r\n"):
        raise ValueError("invalid framing")
    response = decode(line)
    if (set(response) != {"jsonrpc", "id", "result"} or response["jsonrpc"] != "2.0"
            or type(response["id"]) is not int or response["id"] != expected_id
            or not isinstance(response["result"], dict) or not isinstance(response["result"].get("_meta", {}), dict)):
        raise ValueError("invalid response")
    return response["result"]


def valid_label(value: object) -> bool:
    return (isinstance(value, str) and bool(value.strip())
            and all(ord(char) >= 32 and not 127 <= ord(char) <= 159 for char in value))


class ProbeChanged(ValueError):
    """The live handshake or declaration no longer supports the checked tool."""


def check_hello(hello: dict) -> None:
    capabilities = hello.get("capabilities")
    tools = capabilities.get("tools") if isinstance(capabilities, dict) else None
    server = hello.get("serverInfo")
    if (hello.get("protocolVersion") != PROTOCOL or not isinstance(tools, dict)
            or not isinstance(tools.get("listChanged", False), bool)
            or not isinstance(server, dict) or not valid_label(server.get("name"))
            or not valid_label(server.get("version"))):
        raise ProbeChanged("incompatible handshake")


def object_schema(schema: object) -> bool:
    if not isinstance(schema, dict) or schema.get("type") != "object" or not isinstance(schema.get("$schema", ""), str):
        return False
    properties, required = schema.get("properties", {}), schema.get("required", [])
    return (isinstance(properties, dict) and all(isinstance(value, (dict, bool)) for value in properties.values())
            and isinstance(required, list) and all(isinstance(key, str) for key in required)
            and len(set(required)) == len(required))


def check_catalog(catalog: dict, expected: dict) -> None:
    tools = catalog.get("tools")
    if "nextCursor" in catalog or not isinstance(tools, list) or not 1 <= len(tools) <= 64:
        raise ProbeChanged("expected single page")
    by_name = {}
    for tool in tools:
        if not isinstance(tool, dict) or not valid_label(tool.get("name")) or tool["name"] in by_name:
            raise ProbeChanged("invalid or duplicate tool")
        schema = tool.get("inputSchema")
        hints = tool.get("annotations", {})
        if (not object_schema(schema) or not isinstance(tool.get("_meta", {}), dict)
                or ("outputSchema" in tool and not object_schema(tool["outputSchema"]))
                or not isinstance(tool.get("title", ""), str) or not isinstance(tool.get("description", ""), str)
                or not isinstance(hints, dict) or not isinstance(hints.get("title", ""), str)
                or any(not isinstance(hints.get(key, False), bool) for key in
                       ("readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"))):
            raise ProbeChanged("invalid declaration")
        # Other tools may require tasks. We never dispatch them.
        execution = tool.get("execution", {})
        if not isinstance(execution, dict) or execution.get("taskSupport", "forbidden") not in (
                "forbidden", "optional", "required"):
            raise ProbeChanged("expected direct MCP tool")
        by_name[tool["name"]] = tool
    selected = by_name.get(expected["name"])
    if not selected:
        raise ProbeChanged("tool missing")
    if selected.get("execution", {}).get("taskSupport") == "required":
        raise ProbeChanged("expected direct MCP tool")
    for key in ("inputSchema", "outputSchema", "annotations"):
        if json.dumps(expected.get(key), sort_keys=True) != json.dumps(selected.get(key), sort_keys=True):
            raise ProbeChanged("contract changed")


def server_fingerprint(name: str, version: str) -> str:
    identity = ["agat.stdio.server.v1", PROTOCOL, name, version]
    return hashlib.sha256(json.dumps(identity, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()


def session(child: subprocess.Popen, envelope: dict, maximum: int) -> dict:
    hello = exchange(child, {"id": request_id(1), "method": "initialize", "params": {
        "protocolVersion": PROTOCOL, "capabilities": {},
        "clientInfo": {"name": "agat.managed-stdio", "version": "1.0.0"}}}, maximum)
    check_hello(hello)
    server = hello["serverInfo"]
    identity = server_fingerprint(server["name"], server["version"])
    if envelope["mode"] == "call" and envelope.get("serverSha256") != identity:
        raise ProbeChanged("server changed")
    exchange(child, {"method": "notifications/initialized"}, maximum)
    catalog = exchange(child, {"id": request_id(2), "method": "tools/list", "params": {}}, maximum)
    expected = envelope["tool"]
    check_catalog(catalog, expected)
    if envelope["mode"] == "catalog":
        return {"protocolVersion": PROTOCOL, "profile": envelope["profile"], "verified": True, "directCall": True,
                "serverSha256": identity}
    if envelope["mode"] != "call":
        raise ValueError("invalid action")
    response = exchange(child, {"id": request_id(3), "method": "tools/call",
                                "params": {"name": expected["name"], "arguments": envelope["arguments"]}}, maximum)
    if (set(response) - {"content", "isError", "_meta"} or not isinstance(response.get("_meta", {}), dict)
            or not isinstance(response.get("content"), list) or not response["content"]
            or not isinstance(response.get("isError", False), bool)
            or any(not isinstance(item, dict) or item.get("type") != "text" or not isinstance(item.get("text"), str)
                   or set(item) - {"type", "text", "_meta", "annotations"}
                   or not isinstance(item.get("_meta", {}), dict) or not isinstance(item.get("annotations", {}), dict)
                   for item in response["content"])):
        raise ValueError("expected text tool result")
    return {"content": [{"type": "text", "text": item["text"]} for item in response["content"]],
            "isError": response.get("isError", False), "serverSha256": identity}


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


def interrupt_workspace(child: subprocess.Popen) -> None:
    # The Git server owns a separate test group. Let it terminate that group
    # first, reserving the server PID for the unconditional group kill in stop.
    try:
        os.kill(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    deadline = time.monotonic() + 0.35
    while time.monotonic() < deadline:
        if os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG) is not None:
            return
        time.sleep(0.01)


def stop(child: subprocess.Popen) -> None:
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError:
        # Darwin can return EPERM for a group containing only the exited
        # leader. Reap it first and require the entire group to be gone.
        if sys.platform != "darwin":
            raise
        child.wait(timeout=0.2)
        try:
            os.killpg(child.pid, 0)
        except ProcessLookupError:
            pass
        else:
            raise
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
            try:
                result = session(child, envelope, maximum)
            except ProbeChanged:
                if envelope.get("mode") != "call":
                    raise
                # A changed server cannot suppress revocation by hanging or
                # closing badly. Send no tool result. Always stop it below.
                result = {"serverChanged": True}
            else:
                finish(child)
        finally:
            active = False
    finally:
        signal.alarm(0)
        try:
            if child is not None:
                try:
                    if (cancelled and sys.platform == "linux" and
                            command == ["/usr/local/bin/python", "-I", "-B", "/opt/agat/workspace.py"]):
                        interrupt_workspace(child)
                finally:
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
    envelope = decode(payload)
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
