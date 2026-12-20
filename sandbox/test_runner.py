"""Run tiny WASI Preview 1 programs with the same guest ABI as the Job."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from wasmtime import wat2wasm


class RunnerTests(unittest.TestCase):
    def invoke(self, output: bytes, exit_code: int | None, maximum: int = 1024,
               *, arguments: bytes = b"{}", credential: bytes = b"null"):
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
            (root / "input.json").write_bytes(arguments)
            (root / "credential.json").write_bytes(credential)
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

    def test_ambiguous_and_lossy_output_never_reaches_the_job_log(self):
        for payload in (
            b'{"private-marker":false,"\\u0070rivate-marker":true}',
            b'[{"x":1,"x":2}]', b'"\xff"', b'"\\udc00"', b"1e-999", b"1.00000000000000001",
            b"9007199254740993", b'{"n":Infinity}', b"{}[]", b"\xef\xbb\xbf{}",
            '{"x":1}'.encode("utf-16"), '{"x":1}'.encode("utf-32"),
        ):
            with self.subTest(payload=payload):
                result = self.invoke(payload, 0)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, b"")
                self.assertNotIn(b"private-marker", result.stderr)

    def test_invalid_input_or_credential_stops_before_a_successful_guest(self):
        invalid = b'{"private-marker":1,"private-marker":2}'
        for field in ("arguments", "credential"):
            with self.subTest(field=field):
                result = self.invoke(b'{"ok":true}', None, **{field: invalid})
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, b"")
                self.assertNotIn(b"private-marker", result.stderr)

    def test_round_trip_numbers_unicode_and_both_byte_limits(self):
        payload = b'{"n":[0.1,1.25e-3,9007199254740992],"message":"\\ud83d\\ude80"}'
        result = self.invoke(payload, 0)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), json.loads(payload))
        self.assertEqual(result.stdout.count(b"\n"), 1)
        text = '"ёж"'.encode("utf-8")
        self.assertEqual(self.invoke(text, None, maximum=len(text)).stdout, text + b"\n")
        # Raw output may be too large even if whitespace would disappear,
        # and a small number token can grow on serialization.
        for raw, maximum in [(text, len(text) - 1), (b" {} ", 2), (b"1e3", 3)]:
            with self.subTest(raw=raw):
                result = self.invoke(raw, None, maximum=maximum)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, b"")

    def test_invalid_payload_is_rejected_before_creating_the_engine(self):
        if __package__:
            from . import runner
        else:
            import runner
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            args = root / "input.json"
            credential = root / "credential.json"
            env = {"AGAT_WASM_MODULE": str(root / "unused.wasm"), "AGAT_TOOL_INPUT_FILE": str(args),
                   "AGAT_TOOL_CREDENTIAL_FILE": str(credential)}
            for target in (args, credential):
                with self.subTest(target=target.name), patch.dict(os.environ, env), patch.object(runner, "Engine") as engine:
                    args.write_bytes(b"{}")
                    credential.write_bytes(b"null")
                    target.write_bytes(b'{"duplicate":1,"duplicate":2}')
                    with self.assertRaisesRegex(ValueError, "duplicate"):
                        runner.main()
                    engine.assert_not_called()

    def test_exact_zero_does_not_underflow_at_extreme_exponents(self):
        result = self.invoke(b"[0e10000000000000000000,-0.00E-100000000000000000000]", 0)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), [0, 0])
        underflow = self.invoke(b"1e-100000000000000000000", 0)
        self.assertEqual(underflow.returncode, 1)
        self.assertEqual(underflow.stdout, b"")
