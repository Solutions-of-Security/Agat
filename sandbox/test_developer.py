"""Git snapshots, isolated workspace contract and MCP stdio framing."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from developer import stdio_bridge, workspace
from developer.prepare import profiles, snapshot


class DirectToolTest(unittest.TestCase):
    def session(self, mode, changes):
        tool = {"name": "inspect", "inputSchema": {"type": "object"}}
        envelope = {"mode": mode, "profile": "a" * 64, "tool": tool, "arguments": {}}
        replies = [
            {"protocolVersion": stdio_bridge.PROTOCOL, "capabilities": {"tools": {}},
             "serverInfo": {"name": "local", "version": "1"}},
            None,
            {"tools": [{"name": "other", "execution": {"taskSupport": "required"}}, {**tool, **changes}]},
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


class GitWorkspaceTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "-q")
        (self.repo / "lib.py").write_text("value = 1\n")
        (self.repo / "test.py").write_text("assert True\n")
        (self.repo / "link").symlink_to("test.py")
        self.git("add", "lib.py", "test.py", "link")
        self.git("-c", "user.name=Test", "-c", "user.email=fixture@example.invalid", "-c",
                 "commit.gpgsign=false", "commit", "-m", "test", "-q")
        self.commit = self.git("rev-parse", "HEAD").decode().strip()
        self.manifest = snapshot(self.repo, "demo", self.commit, ["lib.py"], "test.py", [])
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
        args = {"baseCommit": self.commit, "edits": [self.edit]}
        patches = [workspace.execute(again, "diff", args) for _ in range(3)]
        self.assertEqual(len({result["patchSha256"] for result in patches}), 1)
        self.git("apply", "--check", "--cached", "-", input=patches[0]["patch"].encode())
        self.assertEqual((self.repo / "lib.py").read_text(), dirty)
        with self.assertRaisesRegex(RuntimeError, "container required"):
            workspace.execute(again, "verify", args)

    def test_patch_preserves_unicode_line_separators_byte_for_byte(self):
        text = 'value = "a\u2028b\u2029c\x85d"\n'
        result = workspace.execute(self.manifest, "diff", {
            "baseCommit": self.commit, "edits": [dict(self.edit, text=text)],
        })
        self.git("apply", "--cached", "-", input=result["patch"].encode())
        self.assertEqual(self.git("show", ":lib.py"), text.encode())
        self.assertEqual((self.repo / "lib.py").read_text(), "value = 1\n")

    def test_commit_path_and_file_guards(self):
        for path in ["../src", "/tmp/file", "folder/../x", ".git/config", "folder//x", "link", "missing"]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                snapshot(self.repo, "demo", self.commit, [path], "test.py", [])
        for edit in [dict(self.edit, beforeSha256="bad"), dict(self.edit, path="test.py"), dict(self.edit, text=""),
                     dict(self.edit, command="bad"), dict(self.edit, text="a" * 65537 + "\n")]:
            with self.assertRaises(ValueError):
                workspace.execute(self.manifest, "diff", {"baseCommit": self.commit, "edits": [edit]})
        with self.assertRaises(ValueError):
            workspace.execute(self.manifest, "inspect", {"baseCommit": "HEAD"})

    def test_real_stdio_server_and_schema_drift(self):
        (self.repo / "workspace.json").write_text(json.dumps(self.manifest))
        (self.repo / "workspace.py").write_bytes(Path(workspace.__file__).read_bytes())
        tool = profiles(self.manifest, "r/image@sha256:" + "a" * 64)[0]["sandbox"]["tool"]
        command = [sys.executable, "-I", "-B", str(self.repo / "workspace.py")]
        envelope = {"mode": "call", "tool": tool, "arguments": {"baseCommit": self.commit, "path": "lib.py"}}
        probe = stdio_bridge.invoke(command, {**envelope, "mode": "catalog", "profile": "a" * 64}, 65536, 3)
        self.assertEqual(probe, {"profile": "a" * 64, "protocolVersion": "2025-11-25",
                                 "verified": True, "directCall": True})
        result = stdio_bridge.invoke(command, envelope, 65536, 3)
        self.assertEqual(json.loads(result["content"][0]["text"])["text"], "value = 1\n")
        tool["inputSchema"]["required"] = []
        with self.assertRaisesRegex(ValueError, "changed"):
            stdio_bridge.invoke(command, envelope, 65536, 3)

    def test_malformed_oversized_and_hung_startup(self):
        for code in ['print("invalid")', 'print("a" * 1000)', 'print(\'{"jsonrpc":"2.0","id":1,"id":1,"result":{}}\')',
                     'print(\'{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"old"}}\')']:
            with self.assertRaises(ValueError):
                stdio_bridge.invoke([sys.executable, "-c", code], {}, 256, 2)
        with self.assertRaises(TimeoutError):
            stdio_bridge.invoke([sys.executable, "-c", "import time; time.sleep(30)"], {}, 256, 1)
