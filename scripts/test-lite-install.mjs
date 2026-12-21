import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkLite } from "./check-local-acceptance.mjs";

const cwd = fileURLToPath(new URL("../", import.meta.url));
for (const app of ["coordinator", "web", "temporal-worker"]) {
  assert.ok(!lstatSync(join(cwd, "apps", app, "dist"), { throwIfNoEntry: false }),
    "Use a clean checkout after npm ci, before building any workspace");
}
const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: "en_US.UTF-8",
  NODE_USE_ENV_PROXY: "0", NO_PROXY: "*", no_proxy: "*" };
const build = spawnSync("npm", ["run", "build"], {
  cwd, env, stdio: "inherit", timeout: 300000, killSignal: "SIGKILL",
});
assert.equal(build.status, 0, "Build required for the lite installation test");
const result = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=tap",
  "apps/coordinator/test/lite-install.integration.test.ts", "apps/coordinator/test/lite-readiness.integration.test.ts",
  "apps/coordinator/test/lite-interruption.integration.test.ts",
  "apps/coordinator/test/lite-failures.integration.test.ts", "apps/coordinator/test/lite-chat.integration.test.ts"], {
  cwd, env: { ...env, AGAT_TEST_LITE_INSTALL: "1" }, encoding: "utf8", timeout: 480000, killSignal: "SIGKILL",
});
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
assert.equal(result.status, 0, "Lite installation test failed");
checkLite(Buffer.from(result.stdout));
