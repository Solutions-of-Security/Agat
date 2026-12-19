// The reviewer's own result for this report revision. An omitted
// assessment never counts as a successful check.
export type ReportFactCheck = "no_error_found" | "error_found" | "inconclusive";

export function isReportFactCheck(value: unknown): value is ReportFactCheck {
  return value === "no_error_found" || value === "error_found" || value === "inconclusive";
}

export function validOptionalFactCheck(input: {factCheck?: unknown}) {
  return !Object.hasOwn(input, "factCheck") || isReportFactCheck(input.factCheck);
}
