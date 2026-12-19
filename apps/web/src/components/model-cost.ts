import type { ModelSpend } from "../types";

const number = new Intl.NumberFormat("ru-RU");

// The invoice may contain an amount above the configured limit. Formatting
// the integer and fraction separately keeps the last microdollar exact.
export function microsAsInteger(value:number|string) {
  if (typeof value === "string" ? !/^[0-9]{1,40}$/.test(value) : !Number.isSafeInteger(value) || value < 0) return null;
  return BigInt(value);
}

export function usd(value:number|string) {
  const exact = microsAsInteger(value);
  if (exact === null) return "Нет данных";
  const digits = String(exact).padStart(7,"0");
  const fraction = digits.slice(-6).replace(/0+$/,"").padEnd(2,"0");
  return number.format(BigInt(digits.slice(0,-6))) + "," + fraction + "\u00a0$";
}

export function splitSpend(value:ModelSpend) {
  if (value.confirmedMicros == null || value.heldMicros == null) return null;
  return "Подтверждено " + usd(value.confirmedMicros) + " · в резерве " + usd(value.heldMicros);
}
