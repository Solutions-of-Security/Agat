import type { GenerationBudget } from "./model-context.js";
import type { ModelReceipt } from "./model-providers.js";

type Price = { local: boolean; provider: string; inputMicros: number; outputMicros: number; priceMicros: number };

export type ModelReservation =
  | { kind: "local"; reservedMicros: 0 }
  | { kind: "fixed"; reservedMicros: number }
  | { kind: "tokens"; reservedMicros: number; inputMicros: number; outputMicros: number;
      inputLimit: number; outputLimit: number };

function validBound(value: number, limit: number) {
  return Number.isSafeInteger(value) && value > 0 && value <= limit;
}

function validTokenPrice(value:unknown):value is number {
  return typeof value==="number" && validBound(value,1_000_000);
}

export function openRouterPriceLimit(price:{inputMicros?:unknown;outputMicros?:unknown}) {
  const {inputMicros,outputMicros}=price;
  if (!validTokenPrice(inputMicros) || !validTokenPrice(outputMicros)) {
    throw new Error("Подключение OpenRouter не позволяет подтвердить верхнюю границу тарифа");
  }
  // One microdollar per token equals one USD per million tokens.
  // The reservation has no separate allowance for a per-request fee.
  return {prompt:String(inputMicros),completion:String(outputMicros),request:"0"};
}

// All amounts are integer microdollars. Token prices are contractual ceilings.
// Never use a tokenizer estimate as a billing limit. Allow the full input
// window and the complete output limit even if the provider shares the window.
export function modelReservation(price: Price, budget?: GenerationBudget | Pick<GenerationBudget,"contextWindow"|"maxTokens">): ModelReservation {
  if (price.provider === "a2a") {
    if (!price.local && validBound(price.priceMicros, 2_000_000_000)) {
      return { kind: "fixed", reservedMicros: price.priceMicros };
    }
  } else if (price.local) {
    return { kind: "local", reservedMicros: 0 };
  } else if (budget && validBound(budget.contextWindow, 2_000_000) && validBound(budget.maxTokens, 32_768)
    && budget.maxTokens < budget.contextWindow && validTokenPrice(price.inputMicros)
    && validTokenPrice(price.outputMicros)) {
    const {inputMicros, outputMicros} = price;
    const inputLimit = budget.contextWindow, outputLimit = budget.maxTokens;
    const reservedMicros = inputLimit * inputMicros + outputLimit * outputMicros;
    return { kind: "tokens", reservedMicros, inputMicros, outputMicros, inputLimit, outputLimit };
  }
  throw new Error("Невозможно подтвердить верхнюю границу стоимости вызова");
}

function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

// A confirmed amount above the reservation must still be accounted for.
// Without a usable receipt the original reservation remains on the ledger.
export function modelCharge(reservation: ModelReservation, receipt?: ModelReceipt): number | null {
  if (reservation.kind === "local") return 0;
  if (!receipt) return null;
  if (receipt.costMicros !== undefined) return count(receipt.costMicros) ? receipt.costMicros : null;
  // Token counters cannot settle a receipt that may include other fees.
  if (receipt.serverTools) return null;
  if (reservation.kind !== "tokens" || !count(receipt.inputTokens) || !count(receipt.outputTokens)) return null;
  const charge = receipt.inputTokens * reservation.inputMicros + receipt.outputTokens * reservation.outputMicros;
  return count(charge) ? charge : null;
}

// Read the immutable ceiling with the same rules as the original reservation.
export function validReservation(raw: unknown, budget: unknown, held: number): raw is ModelReservation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const saved = raw as ModelReservation;
  if (saved.reservedMicros !== held) return false;
  if (saved.kind === "fixed") {
    return Object.keys(saved).length === 2 && validBound(held, 2_000_000_000) && budget === undefined;
  }
  if (saved.kind !== "tokens" || Object.keys(saved).length !== 6 || !budget || typeof budget !== "object") return false;
  const limits = budget as GenerationBudget;
  if (saved.inputLimit !== limits.contextWindow || saved.outputLimit !== limits.maxTokens) return false;
  try {
    return modelReservation({...saved,local:false,provider:"tokens",priceMicros:0}, limits).reservedMicros === held;
  } catch { return false; }
}
