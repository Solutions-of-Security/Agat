import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { POSTGRES_SCHEMA_CONTRACT, POSTGRES_SCHEMA_VERSION, resolveWorkerTrustPolicy } from "./database.js";
import { deploymentSnapshot } from "./deployment.js";
import { postgresMigrationPlan } from "./postgres-schema-migrator.js";
import { validateRemoteBinding } from "./server.js";

export function checkedReceipt(input: string) {
  let result;
  try {
    result = JSON.parse(input);
  } catch {
    throw new Error("Нет корректного отчёта миграции PostgreSQL");
  }
  const { schemaVersion, contractId, admissionReportSha256 } = result ?? {};
  if (schemaVersion !== POSTGRES_SCHEMA_VERSION || contractId !== POSTGRES_SCHEMA_CONTRACT ||
      typeof admissionReportSha256 !== "string" || !/^[a-f0-9]{64}$/.test(admissionReportSha256)) {
    throw new Error("Допуск PostgreSQL не соответствует сборке координатора");
  }
  return { schemaVersion, contractId, admissionReportSha256 };
}

export function verifyRunningStore(receipt: ReturnType<typeof checkedReceipt>, live: Record<string, unknown> | undefined) {
  if (live?.driver !== "postgresql" || live.admissionStatus !== "passed" || live.reachable !== true ||
      live.schemaVersion !== receipt.schemaVersion || live.schemaContract !== receipt.contractId ||
      live.admissionReportSha256 !== receipt.admissionReportSha256) {
    throw new Error("Действующий координатор не подтвердил допуск PostgreSQL");
  }
}

function requireLocalDatabase(raw: string, role: string) {
  const url = new URL(raw);
  if (url.hostname !== "postgres" || (url.port && url.port !== "5432") || url.pathname !== "/agat" ||
      url.username !== role || url.search || url.hash) {
    throw new Error(`Для локального Compose нужен PostgreSQL postgres:5432/agat и роль ${role} без параметров URL`);
  }
}

export function prepareMigration() {
  const { config } = postgresMigrationPlan();
  requireLocalDatabase(config.migrationUrl, "agat_migrator");
  requireLocalDatabase(config.runtimeUrl, "agat_system");
  requireLocalDatabase(config.tenantUrl, "agat_tenant");
}

export function prepareCoordinator(config = loadConfig()) {
  if (config.stateStoreDriver !== "postgresql") throw new Error("Для этого запуска выберите PostgreSQL");
  if (lstatSync(config.dbPath, { throwIfNoEntry: false })) {
    throw new Error("В томе найдена база SQLite. Сначала перенесите данные по docs/sqlite-postgresql-migration.md.");
  }
  requireLocalDatabase(config.postgresUrl, "agat_system");
  requireLocalDatabase(config.postgresTenantUrl, "agat_tenant");
  validateRemoteBinding(config);
  resolveWorkerTrustPolicy(config);
  const deployment = deploymentSnapshot(config, {
    runtime: { mode: config.temporalEnabled ? "temporal" : "database", connected: true },
  });
  if (deployment.blockers.length) throw new Error(deployment.blockers.map(blocker => blocker.message).join(" "));
}

async function checkCompose(mode: string | undefined) {
  if (mode === "prepare") return prepareCoordinator();
  if (mode === "prepare-migration") return prepareMigration();
  if (mode !== "receipt" && mode !== "health") throw new Error("Неизвестный режим проверки Compose");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const receipt = checkedReceipt(Buffer.concat(chunks).toString("utf8"));
  if (mode === "receipt") {
    console.log(JSON.stringify(receipt));
    return;
  }
  const response = await fetch("http://127.0.0.1:8787/api/v1/health", { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Координатор не готов");
  verifyRunningStore(receipt, (await response.json()).stateStore);
  console.log("Координатор готов. PostgreSQL", receipt.schemaVersion, receipt.contractId);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  checkCompose(process.argv[2]).catch(error => {
    console.error(error instanceof Error ? error.message : "Ошибка проверки Compose");
    process.exitCode = 1;
  });
}
