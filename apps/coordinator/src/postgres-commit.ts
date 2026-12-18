import type { PoolClient, QueryResult } from "pg";

// Explicit and single-statement scoped transactions have the same contract.
// A caught statement error can leave an open PostgreSQL transaction aborted.
// COMMIT then succeeds on the wire with command tag ROLLBACK.
export async function commitPostgres(client: Pick<PoolClient, "query">): Promise<QueryResult> {
  let result: QueryResult;
  try {
    result = await client.query("COMMIT");
    if (result.command !== "COMMIT" && result.command !== "ROLLBACK") throw new Error("Unexpected COMMIT response");
  } catch {
    throw Object.assign(new Error("Исход PostgreSQL COMMIT неизвестен. Проверьте сохранённый результат перед повтором."),
      {code: "AGAT_COMMIT_UNKNOWN"});
  }
  if (result.command === "ROLLBACK") {
    throw Object.assign(new Error("PostgreSQL подтвердил откат транзакции при фиксации"), {code: "AGAT_COMMIT_ROLLED_BACK"});
  }
  return result;
}
