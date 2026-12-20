#!/usr/local/bin/python -I
"""One MCP stdio session per isolated OCI job. No process pooling or retries."""
from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import subprocess
import sys

PROTOCOL = "2025-11-25"


def unique(pairs: list[tuple]) -> dict:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate key")
    return result


def invalid_constant(_value: str) -> None:
    raise ValueError("non-finite JSON")


def encode(value: dict) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8") + b"\n"


def exchange(child: subprocess.Popen, request: dict, maximum: int) -> dict:
    child.stdin.write(encode({"jsonrpc": "2.0", **request}))
    child.stdin.flush()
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


def interrupt(*_args) -> None:
    raise TimeoutError()


def invoke(command: list[str], envelope: dict, maximum: int, seconds: int) -> dict:
    signal.signal(signal.SIGALRM, interrupt)
    signal.signal(signal.SIGTERM, interrupt)
    signal.alarm(seconds)
    child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             env={"LANG": "C.UTF-8"}, start_new_session=True)
    try:
        return session(child, envelope, maximum)
    finally:
        signal.alarm(0)
        # Never block flushing a pipe to a hung server.
        try:
            child.stdin.close()
            child.wait(timeout=0.25)
        except (OSError, subprocess.TimeoutExpired):
            pass
        finally:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.stdout.close()
            child.wait(timeout=1)


def main() -> None:
    if sys.argv[1] != PROTOCOL or not os.path.isabs(sys.argv[2]):
        raise ValueError("unsupported revision or executable")
    maximum = min(4 * 1024 * 1024, max(1, int(os.environ["AGAT_MAX_OUTPUT_BYTES"])))
    with Path(os.environ["AGAT_TOOL_INPUT_FILE"]).open("rb") as stream:
        payload = stream.read(128 * 1024 + 1)
    if len(payload) > 128 * 1024:
        raise ValueError("input too large")
    envelope = json.loads(payload.decode("utf-8"), object_pairs_hook=unique, parse_constant=invalid_constant)
    result = invoke(sys.argv[2:], envelope, maximum, min(115, max(1, int(envelope["timeoutSeconds"]) - 2)))
    encoded = encode(result)
    if len(encoded) > maximum:
        raise ValueError("output too large")
    sys.stdout.buffer.write(encoded)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Neither host errors nor subprocess logs are copied to the Kubernetes log.
        raise SystemExit(1)
