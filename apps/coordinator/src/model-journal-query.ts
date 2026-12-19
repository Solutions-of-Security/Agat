export interface ModelJournalQuery {
  calls: "all" | "held";
  before?: string;
}

export function parseModelJournalQuery(params: URLSearchParams): ModelJournalQuery | null {
  if ([...params.keys()].some(key=>key !== "calls" && key !== "before")
      || params.getAll("calls").length > 1 || params.getAll("before").length > 1) return null;
  const calls = params.get("calls") ?? "all";
  const before = params.get("before");
  if (calls !== "all" && calls !== "held") return null;
  if (before === null) return {calls};
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(before)) return null;
  return {calls,before};
}
