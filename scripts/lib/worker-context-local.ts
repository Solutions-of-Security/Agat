import { offlineOllama } from "./offline-ollama.js";
import { sha } from "./report-comparison-cases.js";
import { contextSchedule, type ContextSlot } from "./worker-context-cases.js";
import { checkContextMeasurement, contextLimits, runContextTrial, type ContextMeasurement, type ContextRead, type Turn }
  from "./worker-context-trial.js";

type Coordinates = Pick<ContextSlot, "ref" | "trial" | "arm"> & { turn: Turn; requestSha256: string };
export type ContextEvent = ContextRead | Readonly<Coordinates & (
  { event: "dispatch" } | ({ event: "reply" } & ContextMeasurement)
)>;

// Fixed synthetic tasks only. Even a valid first answer and successful read
// must not hide the cost of a lost second answer.
export async function* localContextComparisons(port: number,
  record: (event: ContextEvent) => void | Promise<void>) {
  const slots = contextSchedule();
  const runtime = offlineOllama(port, "tools");
  for (const slot of slots) {
    const { ref, trial, arm } = slot;
    yield await runContextTrial(slot, async (turn, body) => {
      await runtime.prepare();
      const identity = { ref, trial, arm, turn, requestSha256: sha(body) };
      await record(Object.freeze({ event: "dispatch", ...identity }));
      const start = performance.now();
      const response = await runtime.chat(body, AbortSignal.timeout(contextLimits.timeoutMs));
      const data = { ...response, elapsedMs: Math.ceil(performance.now() - start) };
      checkContextMeasurement(data);
      await record(Object.freeze({ event: "reply", ...identity, ...structuredClone(data) }));
      await runtime.confirm();
      return data;
    }, record);
  }
}
