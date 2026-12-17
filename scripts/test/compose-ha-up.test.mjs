import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const docker = `#!/bin/bash
set -euo pipefail
[[ "$AGAT_STATE_STORE_DRIVER" = postgresql ]] || exit 61
step() {
  echo "$1" >> "$LOG"
  if [[ "$MODE" == "$1" ]]; then exit 52; fi
}
case "$*" in
  "compose --profile ha ps --all --quiet coordinator")
    step list
    if [[ "$MODE" != fresh ]]; then echo container; fi;;
  "inspect --format "*)
    step inspect
    if [[ "$MODE" != sqlite ]]; then echo postgresql; fi;;
  "compose --profile ha build postgres-migrate coordinator") step build;;
  *"postgres-migrate node apps/coordinator/dist/compose-admission.js prepare-migration") step prepare-migration;;
  *"coordinator node apps/coordinator/dist/compose-admission.js prepare") step prepare;;
  "compose --profile ha stop coordinator") step stop;;
  "compose --profile ha up -d --wait --wait-timeout 150 postgres") step postgres;;
  *"run -T --rm --no-deps postgres-role-bootstrap") step roles;;
  *"run -T --rm --no-deps postgres-migrate") step migration; echo result;;
  *"coordinator node apps/coordinator/dist/compose-admission.js receipt")
    read -r receipt; [[ "$receipt" == result ]]; step receipt;;
  "compose --profile ha up -d --no-build --wait --wait-timeout 150 coordinator") step start;;
  *"exec -T coordinator node apps/coordinator/dist/compose-admission.js health")
    read -r receipt; [[ "$receipt" == result ]]; step health;;
  *) echo "Unexpected command: $*" >&2; exit 72;;
esac
`;

const ready = ["postgres", "roles", "migration", "receipt", "start", "health"];
const update = ["list", "inspect", "build", "prepare", "prepare-migration", "stop", ...ready];
for (const mode of ["fresh", "upgrade", "sqlite", ...update]) {
  test("Compose admission sequence " + mode, t => {
    const dir = mkdtempSync(path.join(tmpdir(), "agat-compose-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const log = path.join(dir, "commands");
    writeFileSync(path.join(dir, "docker"), docker, { mode: 0o700 });
    const result = spawnSync("/bin/bash", ["scripts/compose-ha-up.sh"], {
      cwd: new URL("../../", import.meta.url), timeout: 15_000, encoding: "utf8",
      env: { HOME: dir, PATH: dir + ":/usr/bin:/bin", LOG: log, MODE: mode },
    });
    const planned = mode === "fresh" ? ["list", "build", "prepare", "prepare-migration", ...ready] : update;
    const stop = mode === "sqlite" ? "inspect" : mode;
    assert.equal(result.status, mode === "fresh" || mode === "upgrade" ? 0 : mode === "sqlite" ? 1 : 52, result.stderr);
    const expected = planned.includes(stop) ? planned.slice(0, planned.indexOf(stop) + 1) : planned;
    if (stop === "start" || stop === "health") expected.push("stop");
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), expected);
  });
}
