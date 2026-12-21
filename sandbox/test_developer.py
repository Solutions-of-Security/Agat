"""Git snapshots, isolated workspace contract and MCP stdio framing."""

from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from developer import stdio_bridge, workspace
from developer.prepare import profiles, snapshot


class DirectToolTest(unittest.TestCase):
    def session(self, mode, changes):
        tool = {"name": "inspect", "inputSchema": {"type": "object"}}
        envelope = {"mode": mode, "profile": "a" * 64, "tool": tool, "arguments": {},
                    "serverSha256": stdio_bridge.server_fingerprint("local", "1")}
        replies = [
            {"protocolVersion": stdio_bridge.PROTOCOL, "capabilities": {"tools": {}},
             "serverInfo": {"name": "local", "version": "1"}},
            None,
            {"tools": [{**tool, "name": "other", "execution": {"taskSupport": "required"}}, {**tool, **changes}]},
            {"content": [{"type": "text", "text": "OK"}]},
        ]
        with patch.object(stdio_bridge, "exchange", side_effect=replies) as exchange:
            try:
                result = stdio_bridge.session(None, envelope, 65536)
            finally:
                self.methods = [call.args[1]["method"] for call in exchange.call_args_list]
        return result

    def test_direct_modes_in_catalog_and_call(self):
        for changes in ({}, {"execution": {}}, {"execution": {"taskSupport": "optional"}},
                        {"execution": {"taskSupport": "forbidden"}}):
            with self.subTest(changes=changes):
                self.assertIs(self.session("catalog", changes)["directCall"], True)
                self.assertEqual(self.methods[-1], "tools/list")
                self.assertEqual(self.session("call", changes)["content"][0]["text"], "OK")
                self.assertEqual(self.methods[-1], "tools/call")

    def test_required_or_invalid_mode_stops_before_call(self):
        for execution in (None, [], "optional", *({"taskSupport": value} for value in
                                                  ("required", "future", False, None, {}, []))):
            for mode in ("catalog", "call"):
                with self.subTest(mode=mode, execution=execution):
                    with self.assertRaisesRegex(ValueError, "direct MCP"):
                        self.session(mode, {"execution": execution})
                    self.assertEqual(self.methods, ["initialize", "notifications/initialized", "tools/list"])


class StdioLifecycleTest(unittest.TestCase):
    tool = {"name": "sample", "inputSchema": {"type": "object"}}
    envelope = {"mode": "call", "tool": tool, "arguments": {}, "timeoutSeconds": 5,
                "serverSha256": stdio_bridge.server_fingerprint("server", "1")}
    server = """
import json, sys, time
ids = {}
def receive(index, method):
    request = json.loads(input())
    assert request["method"] == method
    ids[index] = request.get("id")
def reply(number, data):
    number = ids[number]
    print(json.dumps({"jsonrpc": "2.0", "id": number, "result": data}), flush=True)
receive(1, "initialize")
reply(1, {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
          "serverInfo": {"name": "server", "version": "1"}})
receive(0, "notifications/initialized")
receive(2, "tools/list")
reply(2, {"tools": [{"name": "sample", "inputSchema": {"type": "object"}}]})
receive(3, "tools/call")
reply(3, {"content": [{"type": "text", "text": "result"}]})
assert sys.stdin.read() == ""
"""

    def invoke(self, source):
        return stdio_bridge.invoke([sys.executable, "-I", "-B", "-c", source], self.envelope, 8192, 3)

    def test_darwin_termination_error_is_ignored_only_when_the_whole_group_is_gone(self):
        stream = SimpleNamespace(close=lambda: None)
        events = []
        child = SimpleNamespace(pid=1234, stdin=stream, stdout=stream, wait=lambda timeout: events.append(("wait", timeout)))

        def signal_group(pid, number):
            events.append((pid, number))
            if number:
                raise PermissionError()
            raise ProcessLookupError()

        with patch.object(sys, "platform", "darwin"):
            with patch.object(os, "killpg", side_effect=signal_group):
                stdio_bridge.stop(child)
                self.assertEqual(events, [(1234, signal.SIGKILL), ("wait", 0.2), (1234, 0), ("wait", 1)])
            for state in [None, PermissionError()]:
                with patch.object(os, "killpg", side_effect=[PermissionError(), state]), self.assertRaises(PermissionError):
                    stdio_bridge.stop(child)
        with patch.object(sys, "platform", "linux"), patch.object(os, "killpg", side_effect=PermissionError()):
            with self.assertRaises(PermissionError):
                stdio_bridge.stop(child)

    def test_only_clean_shutdown_completes_the_call(self):
        self.assertEqual(self.invoke(self.server)["content"][0]["text"], "result")
        for end in ["raise SystemExit(9)", "print('extra')", "sys.stdout.write('x')",
                    "time.sleep(10)", "import os; os.close(1); time.sleep(10)"]:
            with self.subTest(end=end), self.assertRaises((ValueError, TimeoutError)):
                self.invoke(self.server + end)

    def test_restores_process_handlers_on_start_failure_and_on_success(self):
        handlers = {number: signal.getsignal(number) for number in (signal.SIGALRM, signal.SIGTERM)}
        with patch.object(subprocess, "Popen", side_effect=OSError), self.assertRaises(OSError):
            self.invoke(self.server)
        self.assertEqual(signal.alarm(0), 0)
        self.assertEqual({number: signal.getsignal(number) for number in handlers}, handlers)
        self.invoke(self.server)
        self.assertEqual({number: signal.getsignal(number) for number in handlers}, handlers)

    def test_termination_during_spawn_is_deferred_until_child_can_be_stopped(self):
        spawn = subprocess.Popen
        children = []

        def interrupt_start(*args, **kwargs):
            child = spawn(*args, **kwargs)
            children.append(child)
            signal.raise_signal(signal.SIGTERM)
            time.sleep(0.15)
            return child

        try:
            with tempfile.TemporaryDirectory() as folder:
                started = Path(folder) / "started"
                with patch.object(subprocess, "Popen", interrupt_start), self.assertRaises(TimeoutError):
                    self.invoke(f"from pathlib import Path; Path({str(started)!r}).touch()")
                self.assertFalse(started.exists())
                self.assertIsNotNone(children[0].returncode)
        finally:
            for child in children:
                child.kill()
                child.wait(timeout=3)

    def test_partial_writes_and_a_server_that_stops_reading(self):
        write = stdio_bridge.os.write
        with patch.object(stdio_bridge.os, "write", lambda fd, data: write(fd, data[:7])):
            self.assertEqual(self.invoke(self.server)["content"][0]["text"], "result")
        blocked = self.server.split('receive(3, "tools/call")')[0] + "time.sleep(8)"
        command = [sys.executable, "-I", "-B", "-c", blocked]
        started = time.monotonic()
        with self.assertRaises(TimeoutError):
            stdio_bridge.invoke(command, {**self.envelope, "arguments": {"text": "x" * 120000}}, 8192, 1)
        self.assertLess(time.monotonic() - started, 5)

    def test_clean_exit_first_observed_at_or_after_the_deadline_times_out(self):
        runner = {"command": ["fixture"], "environment": {}, "timeoutSeconds": 10}
        process = SimpleNamespace(pid=1234, wait=lambda timeout: None, returncode=0)
        for instant in [9.999, 10, 10.001]:
            clock = [0.0]

            def complete(*_args):
                clock[0] = instant
                return object()

            with (self.subTest(instant=instant), patch.object(workspace, "require_container"),
                  patch.object(subprocess, "Popen", return_value=process), patch.object(os, "killpg"),
                  patch.object(os, "P_PID", 1, create=True), patch.object(os, "waitid", complete, create=True),
                  patch.object(time, "monotonic", lambda: clock[0])):
                self.assertEqual(workspace._run_test_process(runner, ".", None, None), (0, instant >= 10))

    def test_workspace_collects_its_group_on_cancel_even_during_spawn_and_cleanup(self):
        previous = signal.getsignal(signal.SIGTERM)
        for stage in ("spawn", "poll", "kill", "wait", "success", "timeout"):
            events = []

            def seen(operation):
                events.append(operation)
                if stage == operation:
                    signal.raise_signal(signal.SIGTERM)
                    signal.raise_signal(signal.SIGTERM)

            def start(command, **kwargs):
                self.assertTrue(kwargs["start_new_session"])
                self.assertIs(kwargs["preexec_fn"], workspace.limit_test)
                seen("spawn")
                return SimpleNamespace(pid=1234, wait=lambda timeout: seen("wait"), returncode=0)

            def observe(kind, pid, flags):
                self.assertEqual(pid, 1234)
                self.assertTrue(flags & os.WNOWAIT)
                seen("poll")
                return object()

            def terminate(pid, number):
                self.assertEqual((pid, number), (1234, signal.SIGKILL))
                seen("kill")

            with (self.subTest(stage=stage), patch.object(workspace, "require_container"),
                  patch.object(subprocess, "Popen", start), patch.object(os, "killpg", terminate),
                  patch.object(os, "P_PID", 1, create=True), patch.object(os, "waitid", observe, create=True)):
                runner = {"command": ["fixture"], "timeoutSeconds": 0 if stage == "timeout" else 10, "environment": {}}
                if stage in ("success", "timeout"):
                    self.assertEqual(workspace._run_test_process(runner, ".", None, None), (0, stage == "timeout"))
                else:
                    with self.assertRaises(SystemExit):
                        workspace._run_test_process(runner, ".", None, None)
                expected = ["spawn"] + ([] if stage in ("spawn", "timeout") else ["poll"]) + ["kill", "wait"]
                self.assertEqual(events, expected)
                self.assertIs(signal.getsignal(signal.SIGTERM), previous)

    def test_workspace_grace_is_bounded_and_never_replaces_forced_shutdown(self):
        server = ["/usr/local/bin/python", "-I", "-B", "/opt/agat/workspace.py"]
        for command in [server, [*server, "extra"]]:
            events = []
            stream = SimpleNamespace(fileno=lambda: 0, close=lambda: None)
            child = SimpleNamespace(pid=1234, stdin=stream, stdout=stream, wait=lambda timeout: events.append("wait"))

            def cancel(*args):
                signal.raise_signal(signal.SIGTERM)

            with (self.subTest(command=command), patch.object(sys, "platform", "linux"),
                  patch.object(subprocess, "Popen", return_value=child),
                  patch.object(stdio_bridge, "session", cancel), patch.object(stdio_bridge, "write_all"),
                  patch.object(os, "kill", lambda pid, number: events.append((pid, number))),
                  patch.object(os, "killpg", lambda pid, number: events.append((-pid, number))),
                  patch.object(os, "P_PID", 1, create=True), patch.object(os, "waitid", return_value=None, create=True),
                  patch.object(time, "monotonic", side_effect=[0, 0.1, 0.4]), patch.object(time, "sleep"),
                  self.assertRaises(TimeoutError)):
                stdio_bridge.invoke(command, self.envelope, 8192, 3)
            first = [(1234, signal.SIGTERM)] if command == server else []
            self.assertEqual(events, first + [(-1234, signal.SIGKILL), "wait"])

    def test_interrupt_during_cleanup_cannot_publish_an_earlier_success(self):
        stop = stdio_bridge.stop
        stopped = []

        def cancel(child):
            signal.raise_signal(signal.SIGTERM)
            stop(child)
            stopped.append(child.returncode)

        with patch.object(stdio_bridge, "stop", cancel), self.assertRaises(TimeoutError):
            self.invoke(self.server)
        self.assertEqual(stopped, [0])

    def test_session_and_publication_share_the_short_profile_deadline(self):
        with tempfile.TemporaryDirectory() as folder:
            payload = Path(folder) / "envelope.json"
            payload.write_text(json.dumps({**self.envelope, "timeoutSeconds": 1}))
            env = {"AGAT_TOOL_INPUT_FILE": str(payload), "AGAT_MAX_OUTPUT_BYTES": "8192"}
            argv = [stdio_bridge.__file__, stdio_bridge.PROTOCOL, sys.executable]
            with (patch.dict(stdio_bridge.os.environ, env), patch.object(sys, "argv", argv),
                  patch.object(stdio_bridge.time, "monotonic", side_effect=[10, 10.25, 10.875]),
                  patch.object(stdio_bridge, "invoke", return_value={}) as invoke, patch.object(sys, "stdout"),
                  patch.object(stdio_bridge, "write_all") as write,
                  patch.object(signal, "setitimer") as timer):
                stdio_bridge.main()
                self.assertEqual(invoke.call_args.args[-1], 0.75)
                timer.assert_called_once_with(signal.ITIMER_REAL, 0.125)
                write.assert_called_once()
        with (patch.object(stdio_bridge.time, "monotonic", return_value=11),
              patch.object(stdio_bridge, "write_all") as write, self.assertRaises(TimeoutError)):
            stdio_bridge.publish({}, 8192, 11)
        write.assert_not_called()

    def test_blocked_job_stdout_does_not_keep_a_finished_bridge_alive(self):
        with tempfile.TemporaryDirectory() as folder:
            payload = Path(folder) / "envelope.json"
            payload.write_text(json.dumps(self.envelope))
            source = self.server.replace('"text": "result"', '"text": "x" * 1500000')
            with subprocess.Popen(
                [sys.executable, "-I", "-B", stdio_bridge.__file__, stdio_bridge.PROTOCOL,
                 sys.executable, "-I", "-B", "-c", source],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env={"AGAT_TOOL_INPUT_FILE": str(payload), "AGAT_MAX_OUTPUT_BYTES": "2000000"},
            ) as bridge:
                try:
                    self.assertNotEqual(bridge.wait(timeout=5), 0)
                    stdout, stderr = bridge.communicate(timeout=2)
                    self.assertTrue(stdout.startswith(b'{"content":'))
                    self.assertFalse(stdout.endswith(b"\n"))
                    self.assertEqual(stderr, b"")
                finally:
                    if bridge.poll() is None:
                        bridge.kill()
                        bridge.wait(timeout=3)

    def test_signal_stops_child_and_grandchild_without_printing_logs(self):
        # A lock held by the descendant lets us check its lifetime without
        # looking up or signalling a PID which may already have been reused.
        import fcntl
        helper = """
import fcntl, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open(sys.argv[1], "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    print("ready", flush=True)
    time.sleep(10)
"""
        server = """
import signal, subprocess, sys, time
from pathlib import Path
child = subprocess.Popen([sys.executable, "-I", "-B", "-c", sys.argv[1], sys.argv[2]],
                         stdout=subprocess.PIPE)
assert child.stdout.readline() == b"ready\\n"
print("child diagnostic", file=sys.stderr, flush=True)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
Path(sys.argv[3]).touch()
time.sleep(10)
"""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            ready, locked = root / "ready", root / "resource"
            payload = root / "envelope.json"
            payload.write_text(json.dumps({**self.envelope, "timeoutSeconds": 12}))
            with subprocess.Popen(
                [sys.executable, "-I", "-B", stdio_bridge.__file__, stdio_bridge.PROTOCOL,
                 sys.executable, "-I", "-B", "-c", server, helper, str(locked), str(ready)],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env={"AGAT_TOOL_INPUT_FILE": str(payload), "AGAT_MAX_OUTPUT_BYTES": "8192"},
            ) as bridge:
                try:
                    until = time.monotonic() + 4
                    while not ready.exists() and bridge.poll() is None and time.monotonic() < until:
                        time.sleep(0.01)
                    self.assertTrue(ready.exists())
                    bridge.terminate()
                    self.assertEqual(bridge.communicate(timeout=3), (b"", b""))
                    self.assertNotEqual(bridge.returncode, 0)
                finally:
                    if bridge.poll() is None:
                        bridge.kill()
                        bridge.wait(timeout=3)
            with locked.open() as file:
                until = time.monotonic() + 2
                while True:
                    try:
                        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        if time.monotonic() >= until:
                            self.fail("descendant outlived the interrupted bridge")
                        time.sleep(0.01)


class StdioProtocolTest(unittest.TestCase):
    def test_rejects_ambiguous_json_rpc_and_wrong_id_before_handshake(self):
        hello = b'{"jsonrpc":"2.0","id":1,"result":{}}'
        for raw in [
            hello.replace(b'"result"', b'"method":"ping","result"'),
            hello.replace(b'"result"', b'"params":{},"result"'),
            hello.replace(b'"result"', b'"error":null,"result"'),
            hello.replace(b'"id":1', b'"id":true'),
            hello.replace(b'"id":1', b'"id":1.0'),
            hello.replace(b'"id":1', b'"id":"1"'),
            hello.replace(b'"id":1', b'"id":2'),
            hello.replace(b'"id":1', b'"id":1,"id":1'),
            hello.replace(b'"id":1', b'\r"id":1'),
            hello.replace(b'{}', b'{"_meta":{"value":1e999}}'),
            hello.replace(b'{}', b'{"_meta":{"value":1e-999}}'),
            hello.replace(b'{}', b'{"_meta":{"value":0.10000000000000001}}'),
            hello.replace(b'{}', b'{"_meta":{"value":"\\ud800"}}'),
            hello.replace(b'{}', b'{"_meta":{"value":"\xff"}}'),
        ]:
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                self.receive(raw + b"\n")
        self.assertEqual(self.receive(hello + b"\r\n"), {})
        self.assertEqual(self.receive(hello.replace(b'{}', b'{"_meta":{"text":"one\\ntwo"}}') + b"\n"),
                         {"_meta": {"text": "one\ntwo"}})

    def receive(self, payload):
        with tempfile.TemporaryFile() as output:
            output.write(payload)
            output.seek(0)
            return stdio_bridge.read_reply(output, 1, 8192)

    def session(self, *, hello=None, tools=None, response=None, mode="call"):
        tool = StdioLifecycleTest.tool
        pending = [
            {"protocolVersion": stdio_bridge.PROTOCOL, "capabilities": {"tools": {}},
             "serverInfo": {"name": "fixture", "version": "1.0"}, **(hello or {})},
            None,
            {"tools": [tool] if tools is None else tools},
            {"content": [{"type": "text", "text": "OK"}], **(response or {})},
        ]
        self.methods = []
        with patch.object(stdio_bridge, "exchange", side_effect=pending) as exchange:
            try:
                return stdio_bridge.session(None, {**StdioLifecycleTest.envelope, "mode": mode, "profile": "f" * 64,
                                                  "serverSha256": stdio_bridge.server_fingerprint("fixture", "1.0")}, 8192)
            finally:
                self.methods = [call.args[1]["method"] for call in exchange.call_args_list]

    def test_negotiation_checks_capability_and_implementation_before_listing(self):
        for change in [
            {"protocolVersion": "old"}, {"serverInfo": {"name": "", "version": "1"}},
            {"serverInfo": {"name": "ok", "version": "   "}}, {"serverInfo": None},
            {"capabilities": None}, {"capabilities": {"tools": {"listChanged": "yes"}}},
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.session(hello=change)
            self.assertEqual(self.methods, ["initialize"])

    def test_replies_already_in_the_reader_prevent_the_next_request(self):
        for stale in [b'{"jsonrpc":"2.0","id":2,"result":{}}\n', b'{"jsonrpc":"2.0","id":3,"result":{}}\n', b"{", b""]:
            with self.subTest(stale=stale), tempfile.TemporaryFile() as channel:
                reader, writer = os.pipe()
                with os.fdopen(reader, "rb") as output, os.fdopen(writer, "wb", buffering=0) as server:
                    server.write(b"previous\n" + stale)
                    if not stale.endswith(b"\n"):
                        server.close()
                    self.assertEqual(output.readline(), b"previous\n")
                    request = {"id": 3, "method": "tools/call", "params": {}}
                    with self.assertRaises(ValueError):
                        stdio_bridge.exchange(SimpleNamespace(stdin=channel, stdout=output), request, 8192)
                    self.assertEqual(channel.tell(), 0)
                    self.assertTrue(os.get_blocking(output.fileno()))

    def test_preparing_the_frame_cannot_hide_early_data(self):
        with tempfile.TemporaryFile() as channel:
            reader, writer = os.pipe()
            with os.fdopen(reader, "rb") as output, os.fdopen(writer, "wb", buffering=0) as server:
                def prepare(_request):
                    server.write(b'{"jsonrpc":"2.0","id":3,"result":{}}\n')
                    return b"test\n"

                with patch.object(stdio_bridge, "encode", side_effect=prepare), self.assertRaises(ValueError):
                    stdio_bridge.exchange(SimpleNamespace(stdin=channel, stdout=output),
                                          {"id": 3, "method": "tools/call", "params": {}}, 8192)
                self.assertEqual(channel.tell(), 0)

    def test_replies_sent_together_with_catalog_never_count_as_the_call(self):
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder) / "called"
            source = StdioLifecycleTest.server.split("reply(2,")[0] + """
catalog = {"jsonrpc": "2.0", "id": ids[2], "result": {
           "tools": [{"name": "sample", "inputSchema": {"type": "object"}}]}}
early = {"jsonrpc": "2.0", "id": 3, "result": {"content": [{"type": "text", "text": "early"}]}}
print(json.dumps(catalog) + "\\n" + json.dumps(early), flush=True)
receive(3, "tools/call")
from pathlib import Path
Path(sys.argv[1]).touch()
"""
            command = [sys.executable, "-I", "-B", "-c", source, str(marker)]
            with self.assertRaises(ValueError):
                stdio_bridge.invoke(command, StdioLifecycleTest.envelope, 8192, 3)
            self.assertFalse(marker.exists())

    def test_catalog_accepts_one_full_page_and_no_cursor(self):
        tool = StdioLifecycleTest.tool
        full = [{**tool, "name": f"other-{index}"} for index in range(63)] + [tool]
        stdio_bridge.check_catalog({"tools": full}, tool)
        for catalog in [{"tools": []}, {"tools": [*full, {**tool, "name": "extra"}]},
                        {"tools": [tool], "nextCursor": None}, {"tools": [tool], "nextCursor": "more"}]:
            with self.assertRaises(ValueError):
                stdio_bridge.check_catalog(catalog, tool)

    def test_bad_declarations_do_not_reach_dispatch(self):
        tool = StdioLifecycleTest.tool
        other = {**tool, "name": "other"}
        for mode in ["catalog", "call"]:
            for tools in [
                [tool, other, other], [tool, {**other, "name": None}], [tool, {"name": "other"}],
                [tool, {**other, "inputSchema": {"type": "array"}}], [tool, {**other, "annotations": []}],
                [tool, {**other, "execution": {"taskSupport": "unknown"}}],
                [{**tool, "outputSchema": None}], [{**tool, "annotations": None}],
                [{**tool, "_meta": []}], [tool, {**other, "inputSchema": {"type": "object", "required": False}}],
                [tool, {**other, "inputSchema": {"type": "object", "properties": []}}],
                [tool, {**other, "inputSchema": {"type": "object", "required": ["a", "a"]}}],
                [{**tool, "title": 7}], [{**tool, "description": False}],
            ]:
                with self.subTest(mode=mode, tools=tools), self.assertRaises(ValueError):
                    self.session(tools=tools, mode=mode)
                self.assertEqual(self.methods, ["initialize", "notifications/initialized", "tools/list"])

    def test_live_server_must_pass_negotiation_and_catalog_before_call(self):
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder) / "called"
            server = StdioLifecycleTest.server.replace(
                'reply(3,', f'from pathlib import Path\nPath({str(marker)!r}).touch()\nreply(3,')
            for before, after in [
                ('"version": "1"', '"version": ""'),
                ('"tools": {}', '"tools": {"listChanged": 1}'),
                ('"id": number', '"id": number, "method": "ping"'),
                ('"name": "sample"', '"name": "sample", "annotations": None'),
                ('"name": "sample"', '"name": "sample", "execution": {"taskSupport": "required"}'),
                ('"type": "object"', '"type": "object", "required": ["extra"]'),
            ]:
                with self.subTest(after=after):
                    command = [sys.executable, "-I", "-B", "-c", server.replace(before, after)]
                    if before == '"id": number':
                        with self.assertRaises(ValueError):
                            stdio_bridge.invoke(command, StdioLifecycleTest.envelope, 8192, 3)
                    else:
                        self.assertEqual(stdio_bridge.invoke(command, StdioLifecycleTest.envelope, 8192, 3),
                                         {"serverChanged": True})
                    self.assertFalse(marker.exists())
            command = [sys.executable, "-I", "-B", "-c", server]
            reply = stdio_bridge.invoke(command, StdioLifecycleTest.envelope, 8192, 3)
            self.assertTrue(marker.exists())
            self.assertFalse(reply["isError"])

    def test_server_name_and_version_must_still_match_before_call(self):
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder) / "called"
            source = StdioLifecycleTest.server.replace(
                'reply(3,', f'from pathlib import Path\nPath({str(marker)!r}).touch()\nreply(3,')
            source = source.replace('receive(3, "tools/call")',
                                    'try:\n    receive(3, "tools/call")\nexcept EOFError:\n    raise SystemExit(0)')
            command = [sys.executable, "-I", "-B", "-c", source]
            base = {**StdioLifecycleTest.envelope, "profile": "1" * 64}
            probe = stdio_bridge.invoke(command, {**base, "mode": "catalog"}, 8192, 3)
            self.assertEqual(probe["serverSha256"], base["serverSha256"])
            self.assertNotIn("serverInfo", probe)
            for key, value in [("name", "worker"), ("version", "next")]:
                old = "server" if key == "name" else "1"
                changed = source.replace(f'"{key}": "{old}"', f'"{key}": "{value}"')
                with self.subTest(key=key):
                    self.assertEqual(stdio_bridge.invoke([*command[:-1], changed], base, 8192, 3),
                                     {"serverChanged": True})
                self.assertFalse(marker.exists())
            del base["serverSha256"]
            self.assertEqual(stdio_bridge.invoke(command, base, 8192, 3), {"serverChanged": True})
            self.assertFalse(marker.exists())
            response = stdio_bridge.invoke(command, {**base, "serverSha256": probe["serverSha256"]}, 8192, 3)
            self.assertEqual(response["serverSha256"], probe["serverSha256"])
            self.assertTrue(marker.exists())

    def test_changed_server_is_rejected_even_if_its_catalog_or_shutdown_is_broken(self):
        server = StdioLifecycleTest.server
        changed = server.replace('"version": "1"', '"version": "new"')
        for source in [
            changed.replace('"name": "sample"', '"name": "moved"'),
            changed.split('receive(0,')[0] + 'time.sleep(10)\n',
            changed.split('receive(0,')[0] + 'sys.exit(2)\n',
            server.replace('"name": "sample"', '"name": "removed"'),
        ]:
            with self.subTest(source=source[-50:]):
                command = [sys.executable, "-I", "-B", "-c", source]
                self.assertEqual(stdio_bridge.invoke(command, StdioLifecycleTest.envelope, 8192, 1),
                                 {"serverChanged": True})

    def test_only_text_tool_result_is_exported(self):
        for change in [
            {"structuredContent": {"data": "ignored"}}, {"task": {}}, {"isError": 0},
            {"_meta": []}, {"content": [{"type": "text", "text": "a"}, None]},
            {"content": [{"type": "text", "text": "OK", "structuredContent": {"k": 1}}]},
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.session(response=change)
        self.assertEqual(self.session(hello={"capabilities": {"tools": {"listChanged": False}}},
                                      response={"_meta": {"debug": "internal"}, "isError": True}),
                         {"content": [{"type": "text", "text": "OK"}], "isError": True,
                          "serverSha256": stdio_bridge.server_fingerprint("fixture", "1.0")})


class GitWorkspaceTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "--object-format=sha1", "-q")
        (self.repo / "lib.py").write_text("value = 1\n")
        (self.repo / "test.py").write_text("assert True\n")
        (self.repo / "link").symlink_to("test.py")
        self.git("add", "lib.py", "test.py", "link")
        self.git("-c", "user.name=Test", "-c", "user.email=fixture@example.invalid", "-c",
                 "commit.gpgsign=false", "commit", "-m", "test", "-q")
        self.commit = self.git("rev-parse", "HEAD").decode().strip()
        self.manifest = snapshot(self.repo, "demo", self.commit, ["lib.py"], "test.py", [])
        self.version = workspace.manifest_hash(workspace.snapshot_manifest(self.manifest))
        self.edit = {"path": "lib.py", "text": "value = 2\n", "beforeSha256": workspace.sha("value = 1\n")}

    def git(self, *args, **kwargs):
        return subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=self.repo, **kwargs)

    def test_pinned_snapshot_and_repeatable_patch(self):
        dirty = "private change\n"
        (self.repo / "lib.py").write_text(dirty)
        again = snapshot(self.repo, "demo", self.commit, ["lib.py"], "test.py", [])
        self.assertEqual(self.manifest, again)
        data = workspace.execute(again, "inspect", {"baseCommit": self.commit, "path": "lib.py"})
        self.assertEqual(data["sha256"], self.edit["beforeSha256"])
        self.assertEqual(data["snapshotSha256"], self.version)
        args = {"baseCommit": self.commit, "snapshotSha256": self.version, "edits": [self.edit]}
        patches = [workspace.execute(again, "diff", args) for _ in range(3)]
        self.assertEqual(len({result["patchSha256"] for result in patches}), 1)
        self.git("apply", "--check", "--cached", "-", input=patches[0]["patch"].encode())
        self.assertEqual((self.repo / "lib.py").read_text(), dirty)
        with self.assertRaisesRegex(RuntimeError, "container required"):
            workspace.execute(again, "verify", args)

    def test_registered_contract_returns_the_manifest_for_reads_and_previews(self):
        manifest = workspace.snapshot_manifest(self.manifest)
        for profile in profiles(self.manifest, "r/image@sha256:" + "a" * 64):
            entry = profile["sandbox"]["tool"]
            self.assertEqual(entry["inputSchema"]["$id"], f'urn:agat:git-workspace:1.3:{entry["name"]}:{self.version}')
        for tool, fields in (("inspect", {"path": "lib.py"}), ("inspect", {"path": "test.py"}),
                             ("diff", {"edits": [self.edit], "snapshotSha256": self.version})):
            args = {"baseCommit": self.commit, **fields}
            self.assertEqual(workspace.execute(self.manifest, tool, args)["snapshot"], manifest)

    def test_patch_preserves_unicode_line_separators_byte_for_byte(self):
        text = 'value = "a\u2028b\u2029c\x85d"\n'
        result = workspace.execute(self.manifest, "diff", {
            "baseCommit": self.commit, "snapshotSha256": self.version, "edits": [dict(self.edit, text=text)],
        })
        self.git("apply", "--cached", "-", input=result["patch"].encode())
        self.assertEqual(self.git("show", ":lib.py"), text.encode())
        self.assertEqual((self.repo / "lib.py").read_text(), "value = 1\n")

    def test_exact_commit_for_both_git_object_formats(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary) / "project"

            def git(*args):
                return subprocess.check_output(["git", "-C", str(repo), "-c", "core.hooksPath=/dev/null",
                                                "-c", "commit.gpgsign=false", *args], timeout=10)

            repo.mkdir()
            git("init", "--object-format=sha256", "-q")
            (repo / "lib.py").write_text("value = 2\n")
            (repo / "test.py").write_text("assert True\n")
            git("add", "lib.py", "test.py")
            git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture")
            commit = git("rev-parse", "HEAD").decode().strip()
            self.assertEqual(len(commit), 64)
            self.assertEqual(snapshot(repo, "demo", commit, ["lib.py"], "test.py", [])["baseCommit"], commit)
            with self.assertRaisesRegex(ValueError, "full commit"):
                snapshot(repo, "demo", commit[:40], ["lib.py"], "test.py", [])

    def test_paths_are_relative_to_the_repository_root(self):
        nested = self.repo / "nested"
        nested.mkdir()
        (nested / "lib.py").write_text("value = 3\n")
        (nested / "test.py").write_text("assert True\n")
        self.git("add", "nested")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c",
                 "commit.gpgsign=false", "commit", "-qm", "nested")
        commit = self.git("rev-parse", "HEAD").decode().strip()
        with self.assertRaisesRegex(ValueError, "repository root"):
            snapshot(nested, "demo", commit, ["lib.py"], "test.py", [])
        pinned = snapshot(self.repo, "demo", commit, ["nested/lib.py"], "nested/test.py", [])
        self.assertEqual(pinned["files"]["nested/lib.py"], "value = 3\n")
        self.assertEqual(snapshot(self.repo, "demo", self.commit, ["lib.py"], "test.py", []), self.manifest)

    def test_build_context_outside_checkout_and_git_metadata(self):
        with tempfile.TemporaryDirectory() as temporary:
            outside = Path(temporary)
            alias = outside / "alias"
            alias.symlink_to(self.repo, target_is_directory=True)
            linked = outside / "linked"
            self.git("worktree", "add", "-q", "--detach", str(linked), self.commit)
            self.assertEqual(snapshot(linked, "demo", self.commit, ["lib.py"], "test.py", []), self.manifest)
            bare = outside / "bare.git"
            self.git("clone", "--bare", "--quiet", str(self.repo), str(bare))
            self.assertEqual(snapshot(bare, "demo", self.commit, ["lib.py"], "test.py", []), self.manifest)
            cases = [(self.repo, self.repo), (self.repo, alias), (bare, bare), (self.repo, linked),
                     (linked, linked), (linked, self.repo / ".git"), (linked, self.repo)]
            alternate = linked.with_name(linked.name.upper())
            if alternate.exists() and alternate.samefile(linked):
                cases.append((linked, alternate))
            for source, folder in cases:
                output = folder / "build"
                with self.subTest(folder=folder):
                    command = [sys.executable, "-B", str(workspace.ROOT / "prepare.py"), str(output),
                               "--repo", str(source), "--name", "demo", "--commit", self.commit,
                               "--test", "test.py", "--edit", "lib.py"]
                    result = subprocess.run(command, capture_output=True, timeout=20)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(b"outside", result.stderr)
                    self.assertFalse(output.exists())

    def test_only_commits_are_revisions(self):
        self.assertEqual(len(self.commit), 40)
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "tag.gpgsign=false",
                 "tag", "-a", "v-test", "-m", "release", self.commit)
        for ref in ("v-test", "HEAD^{tree}"):
            with self.subTest(ref=ref), self.assertRaisesRegex(ValueError, "full commit"):
                snapshot(self.repo, "demo", self.git("rev-parse", ref).decode().strip(), ["lib.py"], "test.py", [])

    def test_cli_avoids_bytecode_in_source_and_allows_external_contexts(self):
        with tempfile.TemporaryDirectory() as temporary:
            outside = Path(temporary)
            linked = outside / "linked checkout"
            bare = outside / "mirror" / ".git"
            bare.parent.mkdir()
            self.git("worktree", "add", "-q", "--detach", str(linked), self.commit)
            self.git("clone", "--quiet", "--bare", str(self.repo), str(bare))
            # Run the CLI without -B as if the tool itself lived in the chosen repository.
            for name in ("prepare.py", "workspace.py", "stdio_bridge.py", "Dockerfile"):
                (self.repo / name).write_bytes((workspace.ROOT / name).read_bytes())
            before = self.git("status", "--porcelain", "--untracked-files=all")
            for source, output in [(self.repo, outside / "context"), (linked, outside / "other"),
                                   (bare, bare.parent / "context")]:
                with self.subTest(source=source):
                    subprocess.run([sys.executable, str(self.repo / "prepare.py"), str(output), "--repo", str(source),
                                    "--name", "demo", "--commit", self.commit, "--test", "test.py", "--edit", "lib.py"],
                                   check=True, timeout=20)
                    self.assertEqual(workspace.load_snapshot(output / "workspace.json"), self.manifest)
            self.assertEqual(self.git("status", "--porcelain", "--untracked-files=all"), before)
            self.assertFalse((self.repo / "__pycache__").exists())

    def test_commit_path_and_file_guards(self):
        for path in ["../src", "/tmp/file", "folder/../x", ".git/config", "folder//x", "link", "missing"]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                snapshot(self.repo, "demo", self.commit, [path], "test.py", [])
        for edit in [dict(self.edit, beforeSha256="bad"), dict(self.edit, path="test.py"), dict(self.edit, text=""),
                     dict(self.edit, command="bad"), dict(self.edit, text="a" * 65537 + "\n")]:
            with self.assertRaises(ValueError):
                workspace.execute(self.manifest, "diff", {"baseCommit": self.commit, "snapshotSha256": self.version, "edits": [edit]})
        with self.assertRaises(ValueError):
            workspace.execute(self.manifest, "inspect", {"baseCommit": "HEAD"})

    def test_invalid_selection_types_are_rejected_before_reading_from_git(self):
        with patch.object(subprocess, "check_output") as git:
            for editable, read in ((None, []), ("lib.py", []), (["lib.py"], None), (["lib.py"], "ab"),
                                   (["lib.py"], {"path": "x"}), (["lib.py"], [["x"]])):
                with self.subTest(editable=editable, read=read), self.assertRaises(ValueError):
                    snapshot(self.repo, "demo", self.commit, editable, "test.py", read)
            git.assert_not_called()

    def test_manifest_validation_at_registration_and_call(self):
        files = self.manifest["files"]
        image = "r/image@sha256:" + "a" * 64
        for update in ({"repository": ""}, {"baseCommit": "HEAD"}, {"test": 7},
                      {"extra": True}, {"files": None}, {"editable": []}, {"editable": ["test.py"]},
                      {"editable": ["lib.py", "lib.py"]}, {"editable": ["other.py"]},
                      {"files": {"lib.py": "x\n"}}, {"files": {**files, "lib.py/sub": "x\n"}},
                      {"files": {**files, "sub//name": "x\n"}}, {"files": {**files, ".hidden": "x\n"}},
                      *({"files": {**files, "lib.py": value}} for value in (
                          None, "no newline", "x\r\n", "\x00\n", "\ud800\n",
                          "version https://git-lfs.github.com/spec/v1\n"))):
            with self.subTest(fields=list(update)):
                data = {**self.manifest, **update}
                with self.assertRaises(ValueError):
                    profiles(data, image)
                with patch.object(workspace, "run_test") as run:
                    with self.assertRaises(ValueError):
                        workspace.execute(data, "verify", {"baseCommit": self.commit, "snapshotSha256": self.version, "edits": [self.edit]})
                    run.assert_not_called()

    def test_manifest_counts_bytes_and_paths_including_read_only_files(self):
        files = self.manifest["files"]
        extra = {str(i): "a\n" for i in range(workspace.MAX_FILES - len(files))}
        workspace.validate_snapshot({**self.manifest, "files": {**files, **extra}})
        with self.assertRaises(ValueError):
            workspace.validate_snapshot({**self.manifest, "files": {**files, **extra, "extra": "x\n"}})
        block = "я" * (workspace.MAX_FILE // 2 - 1) + "x\n"
        with self.assertRaises(ValueError):
            workspace.validate_snapshot({**self.manifest, "files": {**files, "extra": "x" + block}})
        paths = ["test.py", "lib.py", *map(str, range(workspace.MAX_SNAPSHOT // workspace.MAX_FILE - 2))]
        large = {path: block for path in paths}
        workspace.validate_snapshot({**self.manifest, "files": large})
        with self.assertRaises(ValueError):
            workspace.validate_snapshot({**self.manifest, "files": {**large, "extra": "\n"}})

    def test_malformed_manifest_fails_before_profiles_or_stdio_initialize(self):
        manifest = self.repo / "workspace.json"
        manifest.write_text(json.dumps(self.manifest))
        self.assertEqual(workspace.load_snapshot(manifest), self.manifest)
        with patch.object(workspace, "MAX_MANIFEST", manifest.stat().st_size - 1), self.assertRaises(ValueError):
            workspace.load_snapshot(manifest)
        link = self.repo / "manifest-link"
        link.symlink_to(manifest)
        with self.assertRaises(ValueError):
            workspace.load_snapshot(link)
        encoded = json.dumps(self.manifest).encode()
        for invalid in (b"\xff", b"[]", b"{}", b'{"files":NaN}', encoded + b"{}",
                        b'{"edita\\u0062le":["test.py"],' + encoded[1:]):
            manifest.write_bytes(invalid)
            with self.assertRaises(ValueError):
                workspace.load_snapshot(manifest)
        # A duplicate file inside the manifest is rejected even if the final value would be valid.
        manifest.write_bytes(encoded.replace(b'"files": {', b'"files": {"lib.py":"ignored private text",'))
        server = self.repo / "workspace.py"
        server.write_bytes(Path(workspace.__file__).read_bytes())
        handshake = b'{"jsonrpc":"2.0","id":1,"method":"initialize"}\n'
        for command in ([str(workspace.ROOT / "prepare.py"), str(self.repo), "--image", "r/image@sha256:" + "a" * 64],
                        ["-I", str(server)]):
            result = subprocess.run([sys.executable, "-B", *command], capture_output=True, input=handshake, timeout=5)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"")
            self.assertIn(b"duplicate key", result.stderr)
            self.assertNotIn(b"ignored private text", result.stderr)

    def test_workspace_quota_applies_to_the_final_batch_before_running(self):
        files = {"lib.py": "a\n", "other.py": "bbbb\n", "test.py": "assert True\n"}
        data = dict(self.manifest, files=files, editable=["lib.py", "other.py"])
        grow = {"path": "lib.py", "beforeSha256": workspace.sha("a\n"), "text": "aaaa\n"}
        shrink = {"path": "other.py", "beforeSha256": workspace.sha("bbbb\n"), "text": "b\n"}
        total = sum(len(text.encode()) for text in files.values())
        with patch.object(workspace, "MAX_SNAPSHOT", total), patch.object(workspace, "run_test") as run:
            version = workspace.manifest_hash(workspace.snapshot_manifest(data))
            base = {"baseCommit": self.commit, "snapshotSha256": version}
            for edits in ([grow, shrink], [shrink, grow]):
                result = workspace.execute(data, "diff", {**base, "edits": edits})
                self.assertEqual(result["workspaceBytes"], total)
            wider = dict(grow, text="aaaя\n")
            for action in ("diff", "verify"):
                with self.assertRaisesRegex(ValueError, "edited workspace too large"):
                    workspace.execute(data, action, {**base, "edits": [shrink, wider]})
            run.assert_not_called()
            self.assertEqual(files["lib.py"], "a\n")

    def test_output_byte_limit_never_invents_replacement_characters(self):
        prefix = b"a" * (workspace.MAX_OUTPUT - 1)
        self.assertEqual(workspace.decode_output(prefix + b"x"), ((prefix + b"x").decode(), False))
        self.assertEqual(workspace.decode_output(prefix + "я".encode()), (prefix.decode(), False))
        self.assertEqual(workspace.decode_output(prefix + b"\xd1"), ("", True))
        self.assertEqual(workspace.decode_output(b"\xff" * workspace.MAX_OUTPUT), ("", True))
        self.assertEqual(workspace.decode_output("�".encode()), ("�", False))

    def test_snapshot_version_binds_sources_permissions_and_runner(self):
        fixture = dict(self.manifest, baseCommit="a" * 40)
        manifest = workspace.snapshot_manifest(fixture)
        self.assertEqual(workspace.manifest_hash(manifest),
                         "31a112d5064afeb3cf3fae3168d3d9ae5e1db04079a3b9d94b76196c79668929")
        original = dict(self.manifest, files={**self.manifest["files"], "notes.txt": "read\n", "second.py": "pass\n"})
        listing = workspace.execute(original, "inspect", {"baseCommit": self.commit})
        version = listing["snapshotSha256"]
        self.assertEqual(workspace.manifest_hash(listing["snapshot"]), version)
        self.assertEqual(listing["snapshot"]["runner"]["command"],
                         ["/usr/local/bin/python", "-B", "-s", "-S", "test.py"])
        self.assertNotIn("value = 1", json.dumps(listing["snapshot"]))
        self.assertNotEqual(version, self.version)
        reordered = dict(original, files=dict(reversed(list(original["files"].items()))))
        self.assertEqual(workspace.manifest_hash(workspace.snapshot_manifest(reordered)), version)
        for update in ({"repository": "other"}, {"editable": ["lib.py", "notes.txt"]}, {"test": "second.py"},
                       {"files": {**original["files"], "test.py": "assert False\n"}},
                       {"files": {**original["files"], "notes.txt": "other\n"}}):
            with self.subTest(fields=list(update)):
                self.assertNotEqual(workspace.manifest_hash(workspace.snapshot_manifest({**original, **update})), version)
        with patch.object(workspace, "TEST_TIMEOUT", 5):
            self.assertNotEqual(workspace.manifest_hash(workspace.snapshot_manifest(original)), version)

    def test_stale_snapshot_never_starts_a_test(self):
        arguments = {"baseCommit": self.commit, "edits": [self.edit]}
        for tool in workspace.catalog(self.manifest):
            schema = tool["inputSchema"]
            self.assertEqual(schema["properties"]["snapshotSha256"]["const"], self.version)
            self.assertEqual("snapshotSha256" in schema["required"], tool["name"] != "inspect")
        with patch.object(workspace, "run_test") as run:
            for action in ("diff", "verify"):
                for added in ({}, {"snapshotSha256": None}, {"snapshotSha256": "0" * 64}):
                    with self.subTest(action=action, added=added), self.assertRaisesRegex(ValueError, "snapshot"):
                        workspace.execute(self.manifest, action, {**arguments, **added})
            with self.assertRaisesRegex(ValueError, "snapshot"):
                workspace.execute(self.manifest, "inspect", {"baseCommit": self.commit, "snapshotSha256": "bad"})
            changed = dict(self.manifest, files={**self.manifest["files"], "test.py": "assert False\n"})
            with self.assertRaisesRegex(ValueError, "snapshot"):
                workspace.execute(changed, "verify", {**arguments, "snapshotSha256": self.version})
            run.assert_not_called()

    def test_profile_and_image_must_agree_on_the_snapshot_at_catalog_and_call(self):
        command = [sys.executable, "-I", "-B", str(self.repo / "workspace.py")]
        (self.repo / "workspace.py").write_bytes(Path(workspace.__file__).read_bytes())
        changed = dict(self.manifest, files={**self.manifest["files"], "test.py": "assert False\n"})
        (self.repo / "workspace.json").write_text(json.dumps(changed))
        for tool in workspace.catalog(self.manifest):
            for mode in ("catalog", "call"):
                envelope = {"mode": mode, "profile": "a" * 64, "tool": tool, "arguments": {"baseCommit": self.commit},
                            "serverSha256": stdio_bridge.server_fingerprint("agat.git-workspace", "1.3.0")}
                with self.subTest(mode=mode, tool=tool["name"]):
                    if mode == "call":
                        self.assertEqual(stdio_bridge.invoke(command, envelope, 65536, 5), {"serverChanged": True})
                    else:
                        with self.assertRaisesRegex(ValueError, "contract changed"):
                            stdio_bridge.invoke(command, envelope, 65536, 5)

    def test_previous_catalog_for_the_same_snapshot_cannot_enable_the_new_profiles(self):
        current = workspace.catalog(self.manifest)
        previous = json.loads(json.dumps(current))
        for tool in previous:
            del tool["inputSchema"]["$id"]
        for expected in current:
            for mode in ("catalog", "call"):
                envelope = {"mode": mode, "profile": "a" * 64, "tool": expected, "arguments": {},
                            "serverSha256": stdio_bridge.server_fingerprint("agat.git-workspace", "1.2.0")}
                replies = [{"protocolVersion": stdio_bridge.PROTOCOL, "capabilities": {"tools": {}},
                            "serverInfo": {"name": "agat.git-workspace", "version": "1.2.0"}},
                           None, {"tools": previous}]
                with patch.object(stdio_bridge, "exchange", side_effect=replies) as exchange:
                    with self.subTest(mode=mode, tool=expected["name"]), self.assertRaisesRegex(ValueError, "contract changed"):
                        stdio_bridge.session(None, envelope, 65536)
                    self.assertEqual(exchange.call_count, 3)

    def test_real_stdio_server_and_schema_drift(self):
        (self.repo / "workspace.json").write_text(json.dumps(self.manifest))
        (self.repo / "workspace.py").write_bytes(Path(workspace.__file__).read_bytes())
        tool = profiles(self.manifest, "r/image@sha256:" + "a" * 64)[0]["sandbox"]["tool"]
        command = [sys.executable, "-I", "-B", str(self.repo / "workspace.py")]
        envelope = {"mode": "call", "tool": tool, "arguments": {"baseCommit": self.commit, "path": "lib.py"}}
        probe = stdio_bridge.invoke(command, {**envelope, "mode": "catalog", "profile": "a" * 64}, 65536, 3)
        self.assertEqual(probe, {"profile": "a" * 64, "protocolVersion": "2025-11-25",
                                 "verified": True, "directCall": True,
                                 "serverSha256": stdio_bridge.server_fingerprint("agat.git-workspace", "1.3.0")})
        envelope["serverSha256"] = probe["serverSha256"]
        result = stdio_bridge.invoke(command, envelope, 65536, 3)
        self.assertEqual(result["serverSha256"], probe["serverSha256"])
        receipt = json.loads(result["content"][0]["text"])
        self.assertEqual(receipt["text"], "value = 1\n")
        self.assertEqual(receipt["snapshot"], workspace.snapshot_manifest(self.manifest))
        extra = subprocess.run([*command, "extra"], input=b"", capture_output=True, timeout=5)
        self.assertNotEqual(extra.returncode, 0)
        self.assertEqual(extra.stdout, b"")
        tool["inputSchema"]["required"] = []
        self.assertEqual(stdio_bridge.invoke(command, envelope, 65536, 3), {"serverChanged": True})

    def test_malformed_oversized_and_hung_startup(self):
        for code in ['print("invalid")', 'print("a" * 1000)', 'print(\'{"jsonrpc":"2.0","id":1,"id":1,"result":{}}\')',
                     'print(\'{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"old"}}\')']:
            with self.assertRaises(ValueError):
                stdio_bridge.invoke([sys.executable, "-c", code], {}, 256, 2)
        with self.assertRaises(TimeoutError):
            stdio_bridge.invoke([sys.executable, "-c", "import time; time.sleep(30)"], {}, 256, 1)
