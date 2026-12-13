#!/usr/bin/env bash
set -euo pipefail

if (( $# > 1 )); then
  echo 'Usage: bash scripts/test-decision-mlx.sh [pinned-model-manifest]' >&2
  exit 2
fi

if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo 'MLX integration requires macOS on Apple Silicon.' >&2
  exit 1
fi

manifest="${1:-}"
if [[ -n "$manifest" ]]; then
  manifest="$(python3 -c 'from pathlib import Path; import sys; print(Path(sys.argv[1]).resolve(strict=True))' "$manifest")"
fi

cd "$(dirname "${BASH_SOURCE[0]}")/.."
python3 - <<'PY'
import mlx.core as mx

if not mx.metal.is_available() or mx.default_device() != mx.gpu:
    raise SystemExit("MLX integration requires Metal as the default GPU device.")
PY

work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/agat-mlx-test.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT

if [[ -z "$manifest" ]]; then
  HF_HOME="$work/models/hf-home" HF_HUB_DISABLE_IMPLICIT_TOKEN=1 HF_HUB_DISABLE_TELEMETRY=1 \
    python3 -m decision_runtime download decider-2b --store "$work/models"
  manifest="$work/models/decider-2b.json"
fi

export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
python3 - "$manifest" <<'PY'
import json
import sys
from pathlib import Path

from decision_runtime.model_store import verify_manifest

catalog = json.loads(Path("decision_runtime/models.json").read_text())
manifest, _ = verify_manifest(Path(sys.argv[1]))
expected = catalog["decider-2b"]
if any(manifest[key] != expected[key] for key in ("repository", "revision")):
    raise SystemExit("Model does not match the pinned decider-2b revision.")
print(f"Verified {manifest['repository']}@{manifest['revision']} ({manifest['artifactSha256']})")
PY

calibration_dir=docs/qualification/local-decisions/calibration
dataset="$calibration_dir/smoke.v1.json"
python3 -m decision_runtime profile --manifest "$manifest" --output "$work/profile.json"
python3 -m decision_runtime freeze --manifest "$manifest" --dataset "$dataset" \
  --criteria "$calibration_dir/criteria.example.v1.json" --runtime-profile "$work/profile.json" \
  --output "$work/plan.json"
python3 -m decision_runtime evaluate --manifest "$manifest" --dataset "$dataset" \
  --split calibration --plan "$work/plan.json" --output "$work/scores.json"
python3 -m decision_runtime calibrate --dataset "$dataset" --plan "$work/plan.json" \
  --scores "$work/scores.json" --output "$work/temperature.json"

export AGAT_DECISION_TEST_MANIFEST="$manifest"
export AGAT_DECISION_TEST_CALIBRATION="$work/temperature.json"
export AGAT_DECISION_TEST_EVIDENCE="$work/integration.json"
python3 - <<'PY'
import unittest

suite = unittest.defaultTestLoader.loadTestsFromName("decision_runtime.tests.test_mlx_integration")
if suite.countTestCases() != 3:
    raise SystemExit("Expected all three real MLX integration tests.")

result = unittest.TextTestRunner(verbosity=2).run(suite)
if result.skipped:
    raise SystemExit("Real MLX integration tests cannot be skipped in this run.")
raise SystemExit(0 if result.wasSuccessful() and result.testsRun == 3 else 1)
PY
