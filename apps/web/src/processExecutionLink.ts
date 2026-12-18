// A link selects a row for review. No operation follows from navigation.
export function processExecutionLink(processId: string, instanceId?: string) {
  const query = new URLSearchParams({processId, tab: "executions"});
  if (instanceId) query.set("instanceId", instanceId);
  return "#processes?" + query;
}

export function linkedInstanceId(query: URLSearchParams) {
  if (query.get("tab") !== "executions" || !query.has("instanceId")) return undefined;
  const id = query.get("instanceId")!;
  if (["tab", "processId", "instanceId"].some(key => query.getAll(key).length !== 1)
    || !query.get("processId") || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return null;
  return id;
}
