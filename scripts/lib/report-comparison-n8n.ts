import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {execFileSync, spawn} from "node:child_process";
import {readFileSync} from "node:fs";
import {createInterface} from "node:readline";
import {parseStrictJsonText} from "../../apps/coordinator/src/strict-json.js";
import {image, inputRoot, workflow} from "./report-comparison-workflow.js";
import {preservesNumbers} from "./report-comparison-answer.js";
import {protocol, sha} from "./report-comparison-cases.js";

export const version = "3.6.8";
export const driver = ["report-comparison-literals.mjs", "report-comparison-container.mjs"]
  .map(file => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
export const workflowHash = sha(JSON.stringify(workflow));
export const args = ["run", "--pull=never", "--rm", "--network=none", "--cap-drop=ALL", "--security-opt=no-new-privileges",
  "--memory=1600m", "--cpus=2", "--pids-limit=160", "-e", "N8N_DIAGNOSTICS_ENABLED=false",
  "-e", "N8N_VERSION_NOTIFICATIONS_ENABLED=false", "-e", "N8N_TEMPLATES_ENABLED=false",
  "-e", "N8N_PERSONALIZATION_ENABLED=false", "-e", "N8N_DIAGNOSTICS_CONFIG_FRONTEND=",
  "-e", "N8N_DIAGNOSTICS_CONFIG_BACKEND=", "-i", "--entrypoint", "node", image, "--input-type=module", "-e", driver];

export function setup(csv: string) {
  return JSON.stringify({workflow, directory: inputRoot, csv, timeoutMs: protocol.timeoutMs});
}

export function readObservation(line: string, input: string, requestId: string, seen: Set<string>) {
  const data = parseStrictJsonText(line) as {requestId: string; inputSha256: string; runId?: string; status: string; answer: unknown; elapsedMs: number};
  assert.equal(data.requestId, requestId);
  assert.ok(!seen.has(requestId));
  assert.equal(data.inputSha256, sha(input));
  if (data.status === "invalid_record") throw new Error("Cannot verify the n8n execution record");
  assert.ok(preservesNumbers(line));
  assert.ok(Number.isSafeInteger(data.elapsedMs) && data.elapsedMs >= 0);
  assert.ok(typeof data.requestId === "string" && data.requestId.length > 0);
  if (data.status === "success") {
    assert.ok(data.answer && typeof data.answer === "object" && !Array.isArray(data.answer));
    assert.ok(data.elapsedMs <= protocol.timeoutMs);
    assert.ok(typeof data.runId === "string" && /^[1-9][0-9]*$/.test(data.runId) && !seen.has(data.runId));
    seen.add(data.runId);
  } else {
    assert.ok(data.status === "timeout" || data.status === "unavailable");
    assert.ok(data.status === "timeout" ? data.elapsedMs >= protocol.timeoutMs : data.elapsedMs <= protocol.timeoutMs);
    assert.equal(data.answer, null);
    assert.equal(data.runId, undefined);
  }
  seen.add(requestId);
  return data;
}

// Resolve the endpoint before transferring any input. Pin that socket on
// the run command so a change of active context cannot redirect the data.
export function localEndpoint(endpoint: string) {
  if (!/^unix:\/\/\/[^\s?#]+$/.test(endpoint)) throw new Error("Use a local Docker Unix socket");
  return endpoint;
}

export async function bounded<T>(work: Promise<T>, limit: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("n8n transport timed out")), limit);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// Keep the answer key on the host. Send the next question only after the
// current result, and close the stream even when a receipt fails validation.
export async function withWorkflow(csv: string, run: (
  setupMs: number, execute: (input: string) => Promise<ReturnType<typeof readObservation>>,
) => Promise<void>) {
  const start = performance.now();
  const {DOCKER_HOST, DOCKER_CONTEXT, ...env} = process.env;
  const endpoint = localEndpoint(!DOCKER_CONTEXT && DOCKER_HOST ? DOCKER_HOST :
    execFileSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
      {encoding:"utf8", timeout:10_000, stdio:["ignore","pipe","ignore"]}).trim());
  const child = spawn("docker", ["--host", endpoint, ...args], {env, stdio: ["pipe", "pipe", "ignore"]});
  const closed = new Promise(resolve => {
    child.once("error", () => resolve(null));
    child.once("close", code => resolve(code));
  });
  // A missing image can close the pipe before the first request.
  child.stdin.on("error", () => child.stdin.destroy());
  const lines = createInterface({input: child.stdout, crlfDelay: Infinity})[Symbol.asyncIterator]();
  const exchange = async (body: string) => {
    assert.ok(!/[\r\n]/.test(body));
    child.stdin.write(body + "\n");
    const line = await bounded(lines.next(), protocol.timeoutMs + 20_000);
    if (line.done) throw new Error("n8n did not return a receipt. Check Docker and the pinned image.");
    return line.value;
  };
  try {
    const ready = parseStrictJsonText(await exchange(setup(csv)));
    assert.deepEqual(ready, {version, workflow:workflowHash, source:sha(csv)});
    const seen = new Set<string>();
    await run(Math.ceil(performance.now() - start), async input => {
      const requestId = randomUUID();
      const line = await exchange(JSON.stringify({requestId, request:input}));
      return readObservation(line, input, requestId, seen);
    });
  } finally {
    child.stdin.end();
    try {
      await bounded(closed, 15_000);
    } catch (error) {
      child.kill("SIGTERM");
      await bounded(closed, 5_000).catch(() => child.kill("SIGKILL"));
      throw error;
    }
  }
  assert.ok((await bounded(lines.next(), 5_000)).done, "Unexpected additional response");
  assert.equal(await closed, 0, "n8n did not shut down normally");
}
