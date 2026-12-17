// Exercise the real CLI fixture teardown both before and after browser
// launch. The signal targets only the direct test child we just created.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

assert.equal(process.argv.length, 3);
const script = fileURLToPath(new URL("./report-kit-ui.mjs", import.meta.url));
for (const [phase, signal] of [["setup", "SIGTERM"], ["grant", "SIGINT"], ["collection", "SIGHUP"]]) {
  const dir = mkdtempSync(path.join(tmpdir(), "agat-interrupt-"));
  try {
    let reached = false, success = false, timedOut = false;
    const child = spawn(process.execPath, [script, process.argv[2]], {env: {...process.env, TMPDIR: dir},
      stdio: ["ignore", "pipe", "ignore"]});
    const status = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const lines = createInterface({input: child.stdout});
    lines.on("line", line => {
      let info;
      try { info = JSON.parse(line); } catch { return; }
      if (info.step === phase && !reached) {
        reached = true;
        child.kill(signal);
      }
      if (info.synthetic) success = true;
    });
    const timeout = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, 90000);
    try { assert.equal(await status, 130); } finally { clearTimeout(timeout); }
    assert.ok(!timedOut && reached && !success, "Expected requested signal to stop test before timeout");
    assert.ok(!readdirSync(dir).some(item => item.startsWith("agat-kit-ui-")));
    console.log(JSON.stringify({phase, signal, profileRemoved: true}));
  } finally { rmSync(dir, {recursive: true, force: true}); }
}
