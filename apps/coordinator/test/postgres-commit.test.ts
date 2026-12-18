import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { commitPostgres } from "../src/postgres-commit.js";

test("only an explicit COMMIT tag succeeds and a ROLLBACK tag is conclusive", async () => {
  const sent: string[] = [];
  const client = (command?: string) => ({
    query: async (sql: string) => {
      sent.push(sql);
      if (!command) throw Object.assign(new Error("private connection error"), {code: "08006"});
      return {command};
    },
  }) as unknown as PoolClient;
  assert.equal((await commitPostgres(client("COMMIT"))).command, "COMMIT");
  await assert.rejects(commitPostgres(client("ROLLBACK")), {code: "AGAT_COMMIT_ROLLED_BACK"});
  for (const reply of ["unexpected", undefined]) {
    await assert.rejects(commitPostgres(client(reply)), (error: unknown) => error instanceof Error
      && "code" in error && error.code === "AGAT_COMMIT_UNKNOWN" && !error.message.includes("private"));
  }
  assert.deepEqual(sent, Array(4).fill("COMMIT"));
});
