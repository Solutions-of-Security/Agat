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

// Keep a lossy literal with its field, so copying a receipt or replacing a
// value cannot separate the number from its source. Only the adapter reads
// these internal fields. A JSON string or object cannot stand in for a number.
class ReceiptDecimal {
  constructor(readonly source:string) {}
}
const serverUseFields = new Set(["server_tool_use","server_tool_use_details"]);
const serverCounts = new Set(["tool_calls_executed","tool_calls_requested","web_search_requests"]);
const receiptNames = new Set([...serverCounts,"cost","prompt_tokens","input_tokens","completion_tokens","output_tokens","total_tokens",
  "cache_creation_input_tokens","cache_read_input_tokens","prompt_eval_count","eval_count"]);
function rememberNumber(parent:Record<string,unknown>, key:string, value:number, source:string) {
  if (receiptNames.has(key) && source!==String(value)) parent[key]=Object.freeze(new ReceiptDecimal(source));
}

// Move the decimal point on the original JSON digits. Convert at most
// 16 significant integer digits, even for a very large exponent. A charge
// rounds up to micros; token counts must already be whole.
function receiptUnits(fields:Record<string,unknown>, key:string, scale:0|6) {
  const value=fields[key];
  if (value==null) return undefined;
  if (typeof value==="number") {
    if (!Number.isFinite(value) || value<0 || Object.is(value,-0)) incomplete();
    if (scale===0) return checkedCount(value);
  } else if (!(value instanceof ReceiptDecimal)) incomplete();
  const source=typeof value==="number" ? String(value) : value.source;
  if (source.startsWith("-")) incomplete();
  const [mantissa, exponent="0"]=source.split(/[eE]/);
  const [whole,fraction=""]=mantissa!.split(".");
  const digits=whole!+fraction;
  const first=digits.search(/[1-9]/);
  if (first<0) return 0;
  const point=whole!.length+Number(exponent)+scale;
  if (point<=first) return scale===6 ? 1 : incomplete();
  if (point-first>16) incomplete();
  const remainder=/[1-9]/.test(digits.slice(point));
  if (remainder && scale===0) incomplete();
  const amount=Number(digits.slice(first,point).padEnd(point-first,"0"));
  return checkedCount(amount+Number(remainder));
}

export function reportedCount(fields:Record<string,unknown>, ...keys:string[]) {
  return checkedCount(...keys.map(key=>receiptUnits(fields,key,0)));
}

// A duplicate key or a partial response can defeat normal decoding. In that
// case a field name alone may tighten reconciliation, never authorize a
// charge. Match bounded JSON keys, including escaped ASCII spellings.
export function hasServerToolMarker(body:Buffer) {
  const source=body.toString("utf8");
  for (const match of source.matchAll(/("(?:[a-z_]|\\u00[0-9a-fA-F]{2}){15,23}")\s*:/g)) {
    if (serverUseFields.has(JSON.parse(match[1]!))) return true;
  }
  return false;
}

// A reported request alone is unexpected in the text-only profile. Counts
// can overlap and must not be summed. Never treat malformed usage as zero.
export function serverToolActivity(usage:Record<string,unknown>) {
  let uncertain=false;
  for (const name of serverUseFields) {
    const value=usage[name];
    if (value==null) continue;
    if (typeof value!=="object" || Array.isArray(value)) { uncertain=true; continue; }
    const fields=value as Record<string,unknown>;
    for (const key of Object.keys(fields)) {
      if (!serverCounts.has(key)) { uncertain=true; continue; }
      try {
        const count=reportedCount(fields,key);
        if (count!==undefined && count>0) return "reported" as const;
      } catch { uncertain=true; }
    }
  }
  return uncertain ? "unverified" as const : undefined;
}

export function reportedCostMicros(usage:Record<string,unknown>) {
  return receiptUnits(usage,"cost",6);
}

export function parseModelJson(body: Uint8Array, receipt=true): unknown {
  try {
    return parseStrictJson(body,receipt ? {child:"usage",details:serverUseFields,record:rememberNumber} : undefined);
  } catch {
    return incomplete();
  }
}
