import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { POSTGRES_SCHEMA_CONTRACT, POSTGRES_SCHEMA_VERSION } from "../src/database.js";

import {
  canonicalMigrationRow,
  migrationColumnsMatch,
  migrationTableOrder,
} from "../src/sqlite-postgres-migrator.js";

function table(name: string, dependencies: string[] = []) {
  return {
    name,
    columns: [{ name: "id", type: "TEXT", primaryKeyPosition: 1 }],
    primaryKey: ["id"],
    dependencies,
  };
}

describe("SQLite to PostgreSQL migration contract", () => {
  it("keeps the operator's SQLite version check and PostgreSQL admission contract current", () => {
    const guide = (name: string) => readFileSync(new URL(`../../../docs/${name}.md`, import.meta.url), "utf8");
    const sqlite = guide("sqlite-postgresql-migration");
    const postgres = guide("postgresql-migration-job-runtime-role");
    assert.ok(sqlite.includes("schemaOnly: true"));
    assert.ok(sqlite.includes("PRAGMA user_version;"));
    assert.ok(sqlite.includes(`вернул **${POSTGRES_SCHEMA_VERSION}**`));
    assert.doesNotMatch(sqlite, /PRAGMA user_version\s*=/i);
    assert.ok(postgres.includes(POSTGRES_SCHEMA_CONTRACT));
    for (const text of [sqlite, postgres]) {
      assert.ok(text.includes(`schema v${POSTGRES_SCHEMA_VERSION}`));
    }
    assert.ok(guide("README").includes(`до схемы ${POSTGRES_SCHEMA_VERSION}]`));
    assert.ok(guide("README.en").includes(`[schema version ${POSTGRES_SCHEMA_VERSION}]`));
    assert.ok(guide("roadmap").includes(`требуется [схема ${POSTGRES_SCHEMA_VERSION}]`));
    assert.ok(guide("versioned-report-pack").includes(`требуется схема ${POSTGRES_SCHEMA_VERSION}.`));
  });

  it("canonicalizes integer and binary representations across drivers", () => {
    const columns = [
      { name: "id", type: "BIGINT", primaryKeyPosition: 1 },
      { name: "content", type: "BLOB", primaryKeyPosition: 0 },
      { name: "label", type: "TEXT", primaryKeyPosition: 0 },
    ];
    const sqlite = canonicalMigrationRow(columns, {
      id: 42n,
      content: new Uint8Array([0, 1, 2, 255]),
      label: "stable",
    });
    const postgres = canonicalMigrationRow(columns, {
      id: "42",
      content: Buffer.from([0, 1, 2, 255]),
      label: "stable",
    });
    assert.equal(sqlite, postgres);
  });

  it("orders parent tables before dependent tables deterministically", () => {
    assert.deepEqual(migrationTableOrder([
      table("artifacts", ["runs"]),
      table("stages", ["runs", "agents"]),
      table("agents", ["projects"]),
      table("runs", ["projects"]),
      table("projects"),
    ]), ["projects", "agents", "runs", "artifacts", "stages"]);
  });

  it("fails closed on cross-table dependency cycles", () => {
    assert.throws(() => migrationTableOrder([
      table("left", ["right"]),
      table("right", ["left"]),
    ]), /Циклические межтабличные foreign keys/);
  });

  it("accepts historical SQLite column order but rejects actual shape drift", () => {
    const historical = ["id", "is_builtin", "created_at", "runtime"];
    const freshPostgres = ["id", "runtime", "is_builtin", "created_at"];

    assert.equal(migrationColumnsMatch(historical, freshPostgres), true);
    assert.equal(migrationColumnsMatch(historical, ["id", "runtime", "created_at"]), false);
    assert.equal(migrationColumnsMatch(historical, [...freshPostgres, "unexpected"]), false);
  });
});
