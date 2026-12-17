import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Run the actual shell renderer, with no access to a cluster or Docker.
const kubectl = `#!/bin/bash
set -eu
case "$*" in
  "config current-context") echo docker-desktop ;;
  "get nodes "*) echo amd64 ;;
  "get deployment/agat-coordinator "*) test "$MODE" != first ;;
  "get configmap/agat-coordinator-config "*) echo postgresql ;;
  "get deployment/"*) exit 1 ;;
  "get secret/"*"jsonpath="*) echo dGVzdA== ;;
  "get secret/"*) exit 1 ;;
  "apply --filename -") cat >/dev/null ;;
  "scale deployment/agat-coordinator "*)
    echo "scale \${!#}" >> "$LOG"
    if [[ "\${!#}" != --replicas=0 ]]; then exit 73; fi ;;
  "wait --for=delete pod "*)
    echo stopped >> "$LOG"
    if [[ "$MODE" == terminating ]]; then exit 9; fi ;;
  "apply --kustomize "*)
    cp -R "$3" "$HOME/rendered"
    echo apply >> "$LOG" ;;
  "wait --for=condition=Complete job/agat-postgres-schema-"*)
    echo admission >> "$LOG"
    if [[ "$MODE" == rejected ]]; then exit 9; fi ;;
  "patch configmap/agat-worker-config "*) printf '%s' "\${!#}" > "$HOME/worker-config.json" ;;
  "set image deployment/agat-coordinator "*) echo image >> "$LOG" ;;
  "set env deployment/agat-coordinator "*) echo env >> "$LOG" ;;
esac
`;

for (const mode of ["first", "restart", "rejected", "terminating"]) {
  test("k8s:up holds the coordinator at zero through schema admission: " + mode, t => {
    const root = mkdtempSync(path.join(tmpdir(), "agat-test-k8s-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const log = path.join(root, "commands");
    for (const [name, body] of Object.entries({ kubectl, docker: "#!/bin/sh\nexit 0\n", curl: "#!/bin/sh\nexit 5\n" })) {
      writeFileSync(path.join(root, name), body, { mode: 0o700 });
    }
    symlinkSync(process.execPath, path.join(root, "node"));
    const result = spawnSync("/bin/bash", ["scripts/k8s-up.sh"], {
      cwd: new URL("../../", import.meta.url), timeout: 30_000, encoding: "utf8",
      env: {
        HOME: root, TMPDIR: root, PATH: root + ":/usr/bin:/bin", KUBECONFIG: "/dev/null", LOG: log, MODE: mode,
        AGAT_K8S_COORDINATOR_REPLICAS: "3", AGAT_K8S_IMAGE_TAG: "probe", AGAT_WORKER_MODELS: "synthetic",
        AGAT_K8S_SKIP_BUILD: "true",
        ...(mode === "restart" ? { AGAT_EMBEDDING_PROFILES_JSON: '{"embeddinggemma":{"contextWindow":512}}' } : {}),
      },
    });
    const stopped = mode === "first" ? [] : ["scale --replicas=0", "stopped"];
    const prepared = mode === "terminating" ? [] : ["apply", "admission"];
    const started = mode === "first" || mode === "restart";
    // The double exits with 73 exactly at the first nonzero coordinator scale.
    assert.equal(result.status, started ? 73 : mode === "terminating" ? 9 : 1, result.stderr);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"),
      [...stopped, ...prepared, ...(started ? ["image", "env", "scale --replicas=3"] : [])]);
    if (started) {
      const config = JSON.parse(readFileSync(path.join(root, "worker-config.json"), "utf8"));
      assert.equal(config.data.AGAT_EMBEDDING_PROFILES_JSON,
        mode === "restart" ? '{"embeddinggemma":{"contextWindow":512}}' : "");
    }
    if (mode === "terminating") return;
    const manifest = file => readFileSync(path.join(root, "rendered", file), "utf8");
    assert.deepEqual(manifest("coordinator-deployment.yaml").match(/^  replicas: .+$/gm), ["  replicas: 0"]);
    assert.match(manifest("coordinator-deployment.yaml"), /^    type: Recreate$/m);
    assert.doesNotMatch(manifest("coordinator-deployment.yaml"), /rollingUpdate:/);
    const job = manifest("coordinator-postgres-migration.yaml");
    assert.match(job, /image: agat-local\/coordinator:probe\s/);
    assert.match(job, /AGAT_POSTGRES_EXPECTED_REPLICAS\s+value: "3"/);
  });
}
