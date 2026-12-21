"""Fixed WASI Preview 1 host used by one-shot AGAT tool Jobs."""

from __future__ import annotations

import base64
from decimal import Decimal
import json
import math
import os
from pathlib import Path
import sys
import tempfile

from wasmtime import Config, Engine, ExitTrap, Linker, Module, Store, WasiConfig


def required_path(name: str) -> Path:
    value = os.environ.get(name, "")
    if not value:
        raise RuntimeError(f"missing {name}")
    return Path(value)


def bounded_bytes(path: Path, maximum: int) -> bytes:
    with path.open("rb") as source:
        payload = source.read(maximum + 1)
    if len(payload) > maximum:
        raise RuntimeError("invocation payload is too large")
    return payload


def unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def checked_number(token: str) -> float:
    # The coordinator stores JSON numbers as binary64. Compare decimal
    # values before normalization can erase precision or underflow.
    value = float(token)
    if value == 0:
        # A zero coefficient stays zero for any exponent, including values
        # outside Decimal's exponent range. Reject nonzero underflow.
        if any(c in "123456789" for c in token.lower().partition("e")[0]):
            raise ValueError("JSON number underflow")
        return value
    if not math.isfinite(value) or Decimal(token) != Decimal(str(value)):
        raise ValueError("JSON number cannot round-trip")
    return value


def checked_integer(token: str) -> int:
    checked_number(token)
    return int(token)


def normalized_json(payload: bytes) -> bytes:
    value = json.loads(payload.decode("utf-8"), object_pairs_hook=unique_object,
                       parse_float=checked_number, parse_int=checked_integer, parse_constant=checked_number)
    # Encoding also rejects unpaired surrogates introduced by JSON escapes.
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def main() -> None:
    module_path = required_path("AGAT_WASM_MODULE")
    input_bytes = bounded_bytes(required_path("AGAT_TOOL_INPUT_FILE"), 128 * 1024)
    credential_bytes = bounded_bytes(required_path("AGAT_TOOL_CREDENTIAL_FILE"), 128 * 1024)
    normalized_json(input_bytes)
    normalized_json(credential_bytes)

    max_output = max(1, min(4 * 1024 * 1024, int(os.environ.get("AGAT_MAX_OUTPUT_BYTES", "1048576"))))
    fuel = max(1_000_000, int(os.environ.get("AGAT_WASM_FUEL", "100000000")))

    config = Config()
    config.consume_fuel = True
    engine = Engine(config)
    module = Module.from_file(engine, str(module_path))
    linker = Linker(engine)
    linker.define_wasi()
    wasi = WasiConfig()
    wasi.argv = ["agat-tool"]
    wasi.env = [
        ("AGAT_TOOL_INPUT_B64", base64.b64encode(input_bytes).decode("ascii")),
        ("AGAT_TOOL_CREDENTIAL_B64", base64.b64encode(credential_bytes).decode("ascii")),
    ]
    with tempfile.TemporaryDirectory(prefix="agat-wasi-") as directory:
        stdout_path = Path(directory) / "stdout.json"
        wasi.stdout_file = str(stdout_path)
        wasi.stderr_file = str(Path(directory) / "stderr.txt")
        with Store(engine) as store:
            store.set_wasi(wasi)
            store.set_fuel(fuel)
            instance = linker.instantiate(store, module)
            start = instance.exports(store).get("_start")
            if start is None:
                raise RuntimeError("WASI module does not export _start")
            try:
                start(store)
            except ExitTrap as exit_status:
                # WASI programs may return from _start or explicitly call proc_exit(0).
                if exit_status.code != 0:
                    raise
        output = bounded_bytes(stdout_path, max_output)
    encoded = normalized_json(output)
    if len(encoded) > max_output:
        raise RuntimeError("tool output is too large")
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.write(b"\n")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:  # The guest stderr is intentionally never copied to the Job log.
        print(f"WASI sandbox failed ({type(error).__name__})", file=sys.stderr)
        raise SystemExit(1)
