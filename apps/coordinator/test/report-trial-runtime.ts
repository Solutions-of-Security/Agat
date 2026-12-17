import { setTimeout as delay } from "node:timers/promises";

interface TrialControls {
  running(): boolean;
  status(signal: AbortSignal): Promise<string>;
  cancel(): void;
}

// The caller owns a single disposable lab. Cancel only its current run before moving on.
export async function waitForTrial(limitMs: number, control: TrialControls) {
  const deadline = AbortSignal.timeout(limitMs);
  let failure: "wait_timeout" | "worker_exited" | "status_unavailable" = "wait_timeout";
  while (!deadline.aborted) {
    if (!control.running()) { failure = "worker_exited"; break; }
    try {
      const status = await control.status(deadline);
      if (deadline.aborted) break;
      if (["failed", "cancelled", "completed", "waiting_approval"].includes(status)) return;
      await delay(650, undefined, { signal: deadline });
    } catch {
      if (!deadline.aborted) failure = "status_unavailable";
      break;
    }
  }
  control.cancel();
  return failure;
}

export async function activeWindow(origin: string, name: string, digest: string, request = fetch): Promise<number | null> {
  try {
    const response = await request(origin + "/api/ps", { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    const running = await response.json() as {models: Array<{name: string; digest: string; context_length: number}>};
    const matches = running.models.filter(m => m.name === name && m.digest === digest);
    const window = matches[0]?.context_length;
    return matches.length === 1 && window !== undefined && Number.isSafeInteger(window) && window > 0 ? window : null;
  } catch {
    return null;
  }
}

interface StartReceipt { runId: string; created: boolean }

// A dropped HTTP response can still have committed the run. The caller resolves
// it by its unique request in the private store before continuing the series.
export async function observeTrial<T>(actions: {
  start(): Promise<StartReceipt>;
  wait(id: string): ReturnType<typeof waitForTrial>;
  read(id: string): Promise<T>;
  cleanup(): void;
}) {
  let first: StartReceipt, replay: StartReceipt;
  try {
    first = await actions.start();
    replay = await actions.start();
  } catch {
    actions.cleanup();
    return { ok: false, stop: "start_unavailable" } as const;
  }
  if (!first.created || replay.created || first.runId !== replay.runId) {
    throw new Error("Trial start did not replay the original receipt");
  }
  const id = first.runId;
  const stop = await actions.wait(id);
  try {
    return { ok: true, id, stop, data: await actions.read(id) } as const;
  } catch {
    actions.cleanup();
    return { ok: false, stop: stop ?? "trace_unavailable", traceUnavailable: true } as const;
  }
}

// A partial trace cannot substantiate an outcome, even on HTTP 200.
export async function readTrialEvidence<T extends { truncated: boolean }, S>(
  getTrace: () => Promise<T>, getHistory: () => Promise<S[]>,
) {
  const trace = await getTrace();
  if (trace.truncated !== false) throw new Error("Incomplete trial trace");
  const history = await getHistory();
  if (!Array.isArray(history)) throw new Error("Missing trial history");
  return { trace, history };
}
