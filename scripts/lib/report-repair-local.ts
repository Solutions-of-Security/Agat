import { offlineOllama } from "./offline-ollama.js";
import { sha } from "./report-comparison-cases.js";
import type { RepairCase } from "./report-repair-case.js";
import { compareSeries, timedMeasure, type Generation, type ObservedCall } from "./report-repair-trial.js";
import { fields } from "./report-trial-checks.js";

export { localVersion } from "./offline-ollama.js";
export type RepairEvent =
  | Readonly<{ event: "dispatch"; id: string; trial: number; arm: Generation["arm"]; requestSha256: string }>
  | Readonly<{ event: "reply" } & ObservedCall>;

export async function* localComparisons(items: readonly RepairCase[], port: number,
  persist: (event: RepairEvent) => void | Promise<void>) {
  const runtime = offlineOllama(port);
  const measure = timedMeasure(async (body, signal) => {
    const { message, ...usage } = await runtime.chat(body, signal);
    fields(message, ["role", "content"]);
    return { text: message.content as string, ...usage };
  });
  yield* compareSeries(items, async generation => {
    await runtime.prepare();
    const { id, trial, arm, body } = generation;
    await persist(Object.freeze({ event: "dispatch", id, trial, arm, requestSha256: sha(body) }));
    return measure(generation);
  }, async call => {
    // Preserve known expenditure even if the runtime has changed since dispatch.
    await persist(Object.freeze({ event: "reply", ...call }));
    await runtime.confirm();
  });
}
