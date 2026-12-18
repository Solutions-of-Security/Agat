#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${repo_root}"
if [[ "${1:-}" == --local-mcp-model ]]; then
  if [[ $# != 1 || "${AGAT_TEST_TEMPORAL_FIXTURE_ONLY:-false}" == true || "${AGAT_TEST_TEMPORAL_STATE_STORE:-sqlite}" != sqlite ]]; then
    echo "Run --local-mcp-model separately with SQLite and no test filters" >&2
    exit 2
  fi
  if [[ ! "${AGAT_TEST_REPORT_OLLAMA_PORT:-}" =~ ^[1-9][0-9]{3,4}$ ]] || (( AGAT_TEST_REPORT_OLLAMA_PORT < 1024 || AGAT_TEST_REPORT_OLLAMA_PORT > 65535 )); then
    echo "Set AGAT_TEST_REPORT_OLLAMA_PORT to the local Ollama port (1024–65535)" >&2
    exit 2
  fi
fi

temporal_container="agat-temporal-rag-${$}-$(date +%s)"
cleanup() {
  docker rm --force --volumes "${temporal_container}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

npm run build --workspace @agat/coordinator
npm run build --workspace @agat/temporal-worker
docker run --detach --name "${temporal_container}" \
  --publish 127.0.0.1::7233 temporalio/temporal:1.8.1 \
  server start-dev --ip 0.0.0.0 --headless >/dev/null
temporal_port="$(docker port "${temporal_container}" 7233/tcp | sed -E 's/.*:([0-9]+)$/\1/')"
ready=false
for _ in $(seq 1 60); do
  if docker exec "${temporal_container}" temporal operator cluster health --address 127.0.0.1:7233 >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "${ready}" != true ]]; then
  docker logs --tail 30 "${temporal_container}" >&2
  exit 1
fi

test_files=(apps/coordinator/test/temporal-*.integration.test.ts)
if [[ "${1:-}" == --local-mcp-model ]]; then
  # Keep host proxies, credentials, telemetry and deployment settings out of the test and its workers.
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-C.UTF-8}" \
    NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost no_grpc_proxy=127.0.0.1,localhost \
    AGAT_TEST_TEMPORAL_ADDRESS="127.0.0.1:${temporal_port}" AGAT_TEST_REPORT_OLLAMA_PORT="$AGAT_TEST_REPORT_OLLAMA_PORT" \
    node --import tsx --test apps/coordinator/test/qualify-temporal-tool.ts
  exit 0
fi
if [[ "${AGAT_TEST_TEMPORAL_FIXTURE_ONLY:-false}" == true ]]; then
  if [[ "${AGAT_TEST_TEMPORAL_STATE_STORE:-sqlite}" == postgresql ]]; then
    test_files=(apps/coordinator/test/temporal-rag.integration.test.ts)
  else
    test_files=()
    for test_file in apps/coordinator/test/temporal-*.integration.test.ts; do
      if [[ "${test_file}" != */temporal-real-rag.integration.test.ts ]]; then
        test_files+=("${test_file}")
      fi
    done
  fi
fi
AGAT_TEST_TEMPORAL_ADDRESS="127.0.0.1:${temporal_port}" \
  node --import tsx --test "$@" "${test_files[@]}"
