import { parseStrictJson } from "./strict-json.js";
import { contextLimitHints } from "./context-limits.js";

export const MODEL_CALL_TIMEOUT_MS = 90_000;
export const DEFAULT_SERVER_WINDOW = 16_384;
export const MAX_SERVER_WINDOW = 2_000_000;

type GenerationLimit = "model_input" | "model_output" | "incomplete_output" | "a2a_input" | "a2a_output";

export class ModelContextError extends Error {
  constructor(readonly limit: GenerationLimit) {
    super(contextLimitHints[limit]);
  }
}

export function incomplete(): never {
  throw new ModelContextError("incomplete_output");
}

export interface GenerationBudget {
  contextWindow: number;
  maxTokens: number;
  requestBytes: number;
  estimatedInputTokens: number;
}

// Keep the same conservative upper estimate as the Python worker. The actual
// JSON sent by each adapter includes the provider's options and routing policy.
export function generationBudget(body: string, messages: number, maxTokens: number, contextWindow = DEFAULT_SERVER_WINDOW): GenerationBudget {
  const requestBytes = Buffer.byteLength(body);
  const estimatedInputTokens = requestBytes + 512 + 16 * messages;
  if (!Number.isSafeInteger(contextWindow) || contextWindow > MAX_SERVER_WINDOW ||
      !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 32_768 ||
      estimatedInputTokens + maxTokens > contextWindow) {
    throw new ModelContextError("model_input");
  }
  return { contextWindow, maxTokens, requestBytes, estimatedInputTokens };
}

export function checkedCount(...values: unknown[]): number | undefined {
  let count: number | undefined;
  for (const n of values) {
    if (n == null) continue;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || (count !== undefined && count !== n)) incomplete();
    count = n;
  }
  return count;
}

export function tokenUsage(input?: number, output?: number, total?: number) {
  if (total !== undefined) {
    if (input !== undefined && output !== undefined && input + output !== total) incomplete();
    if (input !== undefined) output = checkedCount(total - input);
    if (output !== undefined) input = checkedCount(total - output);
  }
  return { inputTokens: input, outputTokens: output, totalTokens: total };
}

export function checkGenerationUsage(budget: GenerationBudget, usage: {
  inputTokens?: number; outputTokens?: number; totalTokens?: number;
}): void {
  if (usage.inputTokens !== undefined && usage.inputTokens + budget.maxTokens > budget.contextWindow) {
    throw new ModelContextError("model_input");
  }
  if ((usage.outputTokens !== undefined && usage.outputTokens > budget.maxTokens) ||
      (usage.totalTokens !== undefined && usage.totalTokens > budget.contextWindow)) {
    throw new ModelContextError("model_output");
  }
}

export function parseModelJson(body: Uint8Array): unknown {
  try {
    return parseStrictJson(body);
  } catch {
    return incomplete();
  }
}
