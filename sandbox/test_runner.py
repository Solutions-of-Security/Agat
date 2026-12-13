"""Run tiny WASI Preview 1 programs with the same guest ABI as the Job."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from wasmtime import wat2wasm


class RunnerTests(unittest.TestCase):
    def invoke(self, output: bytes, exit_code: int | None, maximum: int = 1024):
        encoded = "".join(f"\\{byte:02x}" for byte in output)
        finish = "" if exit_code is None else f"(call $exit (i32.const {exit_code}))"
        module = wat2wasm(f"""
            (module
              (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
              (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
              (memory (export "memory") 1)
              (data (i32.const 32) "{encoded}")
              (data (i32.const 2048) "guest diagnostic")
              (func (export "_start")
                (i32.store (i32.const 0) (i32.const 2048))
                (i32.store (i32.const 4) (i32.const 16))
                (drop (call $write (i32.const 2) (i32.const 0) (i32.const 1) (i32.const 8)))
                (i32.store (i32.const 0) (i32.const 32))
                (i32.store (i32.const 4) (i32.const {len(output)}))
                (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
                {finish}))
        """)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "module.wasm").write_bytes(module)
            (root / "input.json").write_text("{}", encoding="utf-8")
            (root / "credential.json").write_text("null", encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(Path(__file__).with_name("runner.py").resolve())],
                cwd=root, capture_output=True, timeout=10, check=False,
                env={**os.environ, "AGAT_WASM_MODULE": str(root / "module.wasm"),
                     "AGAT_TOOL_INPUT_FILE": str(root / "input.json"), "TMPDIR": directory,
                     "AGAT_TOOL_CREDENTIAL_FILE": str(root / "credential.json"),
                     "AGAT_MAX_OUTPUT_BYTES": str(maximum)},
            )
        self.assertNotIn(b"guest diagnostic", result.stdout + result.stderr)
        return result

    def test_explicit_success_matches_return_and_preserves_utf8(self):
        value = {"message": "готово"}
        payload = json.dumps(value, ensure_ascii=False).encode("utf-8")
        for code in (None, 0):
            with self.subTest(exit_code=code):
                result = self.invoke(payload, code)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), value)
                self.assertEqual(result.stderr, b"")

    def test_nonzero_exit_never_publishes_output(self):
        result = self.invoke(b'{"partial":true}', 2)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b"")

    def test_invalid_nonfinite_and_oversized_output_are_rejected(self):
        for payload in (b"NaN", b"1e999", b"not JSON", b"12345"):
            with self.subTest(payload=payload):
                result = self.invoke(payload, None, maximum=4 if payload == b"12345" else 1024)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, b"")
