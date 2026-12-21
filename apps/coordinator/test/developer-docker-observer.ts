import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export type DockerTiming = { runMs: number; absenceCheckMs: number };

function listing(cid: string, timeout: number) {
  return execFileSync("docker", ["container", "ls", "--all", "--quiet", "--no-trunc", "--filter", "id=" + cid],
    { encoding: "utf8", timeout, killSignal: "SIGKILL" }).trim();
}

// --rm is a request. Do not accept a reply until the engine stops listing
// the exact container, including exited containers. Also observe a failed
// command if Docker assigned its container an ID before the failure.
export async function observeDocker<T>(cidFile: string, run: () => Promise<T>, inspect = listing,
  now = () => performance.now()): Promise<{ output: T; timing: DockerTiming }> {
  const started = now();
  const result = await Promise.resolve().then(run).then(
    output => ({ ok: true, output } as const),
    (error: unknown) => ({ ok: false, error } as const),
  );
  const ended = now();
  if (!result.ok && !existsSync(cidFile)) throw result.error;
  const deadline = ended + 5000;
  const timeoutMessage = "Timed out waiting for the test container to be removed";
  try {
    const cid = readFileSync(cidFile, "utf8").trim();
    assert.match(cid, /^[0-9a-f]{64}$/);
    for (;;) {
      const budget = Math.floor(deadline - now());
      assert.ok(budget > 0, timeoutMessage);
      const remaining = inspect(cid, budget);
      const left = deadline - now();
      assert.ok(left > 0, timeoutMessage);
      if (!remaining) break;
      assert.equal(remaining, cid, "Unexpected container listing");
      await delay(Math.min(100, left));
    }
  } catch (error) {
    if (result.ok) throw error;
    throw new AggregateError([result.error, error], "Docker command and removal check both failed", { cause: result.error });
  }
  if (!result.ok) throw result.error;
  return { output: result.output, timing: { runMs: Math.round(ended - started), absenceCheckMs: Math.round(now() - ended) } };
}
