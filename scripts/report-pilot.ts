import { productUsageMetrics, usageWindow } from "../apps/coordinator/src/product-usage-metrics.js";
import { assessReports } from "./lib/report-pilot-eval.js";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgatApiClient, AgatApiError } from "../apps/coordinator/src/api-client.js";
import { getInternalReportPack, isDocumentReportPack, type ProcessPackInstallation, type ProcessPackPreview } from "../apps/coordinator/src/process-packs.js";
import { KNOWLEDGE_DOCX_MEDIA_TYPE, KNOWLEDGE_MAX_FILE_BYTES } from "../apps/coordinator/src/knowledge-files.js";
import { KNOWLEDGE_CSV_MEDIA_TYPE, KNOWLEDGE_XLSX_MEDIA_TYPE } from "../apps/coordinator/src/knowledge-tables.js";
import { backupPilot, initPilot, lockPilotServices, readSecret, restorePilot } from "./lib/report-pilot-profile.js";

const help = `npm run report:pilot -- COMMAND
  init NEW_DIR USER
  serve STATE VAULT PORT | worker VAULT PORT MODEL EMBEDDING [LOOPBACK_API_URL]
  backup STATE VAULT NEW_SNAPSHOT --stopped
  upgrade|restore|rollback SNAPSHOT SHA256 VAULT NEW_STATE --stopped
  id | collection [--compact-table] NAME EMBEDDING | upload COLLECTION FILE
  install [--single|--table] [--usage REQUEST_UUID] MODEL COLLECTION... | activate VERSION EXPECTED_ACTIVE_SHA256 | health
  start REQUEST_UUID REQUEST.json | repeat REQUEST_UUID REQUEST.json PREVIOUS.json
  status RUN | inspect RUN NEW_PRIVATE_FILE | approve STAGE | reject STAGE REASON_FILE
  decide REQUEST_UUID ARTIFACT SHA256 REVISION accepted|rework_requested [REASON_FILE]
  usage-start VERSION REQUEST_UUID | usage SAMPLE COHORT_UUID|- FROM TO AS_OF TIME_ZONE
  usage-open ARTIFACT_UUID | usage-snapshot FILE.json
  metrics | assess CASES.json | remember PREVIOUS.json CLAIM_ID TTL_SECONDS | forget MEMORY_ID
См. ${import.meta.url.endsWith(".ts") ? "docs/report-pilot.md" : "docs/report-kit.md"}. Адрес и ключ читаются из окружения клиента Agat.`;
const usage = () => new Error(help);
const file = (filename: string, max = 100_000) => {
  const info = lstatSync(filename);
  if (!info.isFile() || info.size > max || info.size === 0) throw new Error("Ожидается непустой обычный файл допустимого размера");
  return readFileSync(filename);
};
const formats = new Map([[".csv", KNOWLEDGE_CSV_MEDIA_TYPE], [".xlsx", KNOWLEDGE_XLSX_MEDIA_TYPE],
  [".pdf", "application/pdf"], [".docx", KNOWLEDGE_DOCX_MEDIA_TYPE]]);
function client() {
  const env = process.env;
  const bearer = env.AGAT_ACCESS_TOKEN_FILE || env.AGAT_ACCESS_TOKEN;
  return new AgatApiClient({ url: env.AGAT_URL, projectId: env.AGAT_PROJECT_ID,
    accessToken: env.AGAT_ACCESS_TOKEN_FILE ? undefined : env.AGAT_ACCESS_TOKEN, accessTokenFile: env.AGAT_ACCESS_TOKEN_FILE,
    adminToken: bearer || env.AGAT_ADMIN_TOKEN_FILE ? undefined : env.AGAT_ADMIN_TOKEN,
    adminTokenFile: bearer ? undefined : env.AGAT_ADMIN_TOKEN_FILE });
}

export function localModelUrl(value = "http://127.0.0.1:11434/v1") {
  const url = new URL(value);
  if (!["127.0.0.1", "[::1]"].includes(url.hostname) || !["https:", "http:"].includes(url.protocol)
      || url.username || url.password || url.search || url.hash) {
    throw new Error("Пилоту требуется локальный адрес API модели без параметров и ключей");
  }
  return url.href.replace(/\/+$/, "");
}

export function pilotService(kind: string, args: string[], inherited = process.env) {
  const coordinator = kind === "serve", [state, vault, port, model, embedding] = coordinator ? args : ["", ...args];
  if (!/^\d+$/.test(port!) || Number(port) < 1024 || Number(port) > 65535) throw usage();
  const origin = "http://127.0.0.1:" + Number(port);
  const env = Object.fromEntries(Object.entries(inherited).filter(([k]) => !k.startsWith("AGAT_")));
  env.AGAT_REPORT_VAULT = path.resolve(vault!);
  env.AGAT_ENROLLMENT_TOKEN = readSecret(vault!, "enrollment.token");
  if (coordinator) {
    if (lstatSync(path.resolve(state!, "snapshot.json"), {throwIfNoEntry: false})) {
      throw new Error("Сначала восстановите резервную копию в новый каталог");
    }
    const db = path.resolve(state!, "agat.db");
    if (!lstatSync(db).isFile()) throw new Error("Нужен подготовленный каталог SQLite");
    Object.assign(env, { AGAT_HOST: "127.0.0.1", AGAT_PORT: port, AGAT_DB_PATH: db,
      AGAT_ARTIFACTS_DIR: path.resolve(state!, "artifacts"), AGAT_LOCAL_AUTH_ORIGIN: origin,
      AGAT_AUTH_MODE: "local", AGAT_DEPLOYMENT_PROFILE: "lite", AGAT_MCP_ENABLED: "false",
      AGAT_A2A_ENABLED: "false", AGAT_CREDENTIALS_KEY: readSecret(vault!, "credentials.key"),
      AGAT_REPORT_PILOT_KEY: readSecret(vault!, "participant.key") });
    for (const name of ["SAMPLE", "PROJECT", "COHORT_ID", "PARTICIPANTS"]) {
      const key = "AGAT_REPORT_USAGE_" + name;
      if (inherited[key] !== undefined) env[key] = inherited[key];
    }
  } else {
    // Both endpoints were restricted to loopback. Keep local model inputs
    // and worker registration off inherited HTTP proxies, including macOS.
    for (const key of Object.keys(env)) if (/^(?:https?|all|no)_proxy$/i.test(key)) delete env[key];
    Object.assign(env, { NO_PROXY: "*", no_proxy: "*",
      AGAT_COORDINATOR_URL: origin, AGAT_WORKER_NAME: "report-pilot",
      AGAT_MODEL_BASE_URL: localModelUrl(args[4]),
      AGAT_WORKER_MODELS: model, AGAT_EMBEDDING_MODELS: embedding,
      AGAT_WORKER_CREDENTIALS: path.resolve(vault!, "worker.json") });
  }
  const command = coordinator ? process.execPath : "python3";
  const server = import.meta.url.endsWith(".ts") ? ["--import", "tsx", "apps/coordinator/src/server.ts"]
    : ["apps/coordinator/src/server.js"];
  const argv = coordinator ? server : ["-B", "workers/agat_worker.py"];
  return {command, argv, env, cwd: fileURLToPath(new URL("../", import.meta.url))};
}

async function withStopped<T>(states: string[], vault: string, operation: () => Promise<T>) {
  const release = lockPilotServices(states, vault, "maintenance");
  try { return await operation(); } finally { release(); }
}

async function launch(kind: string, args: string[]) {
  const {command, argv, env, cwd} = pilotService(kind, args);
  const release = lockPilotServices(kind === "serve" ? [args[0]!] : [], args[kind === "serve" ? 1 : 0]!, kind === "worker" ? "worker" : "serve");
  try {
    env.AGAT_REPORT_CONTROL = "monitor-v1";
    await forwardSignals(spawn(command, argv, {env, cwd, stdio: kind === "serve"
      ? ["ignore", "inherit", "inherit", "ipc"] : ["pipe", "inherit", "inherit"]}), kind);
  } finally { release(); }
}

async function forwardSignals(child: ReturnType<typeof spawn>, kind: string) {
  const stop = () => child.kill("SIGTERM");
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  try {
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code, signal) => code === 0 || signal === "SIGTERM" || signal === "SIGINT" ? resolve() : reject(new Error("Ошибка процесса " + kind)));
    });
  } finally { process.off("SIGTERM", stop); process.off("SIGINT", stop); }
}

export async function reportPilot(args: string[], supplied?: AgatApiClient): Promise<unknown> {
  const [command, ...rest] = args;
  const offline = !command || ["help", "--help", "id", "init", "serve", "worker", "upgrade", "backup", "restore", "rollback", "usage-snapshot"].includes(command);
  const api = supplied ?? (offline ? new AgatApiClient() : client());
  const [first, second, third, fourth, fifth, sixth] = rest as [string, string, string, string, string, string];
  const count = (n: number) => { if (rest.length !== n || rest.some(x => !x)) throw usage(); };
  const id = (value: string) => {
    if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(value)) throw usage();
    return value;
  };
  const get = <T>(route: string) => api.request("GET", route) as Promise<T>;
  const post = <T>(route: string, value: unknown) => api.request("POST", route, value) as Promise<T>;
  const catalog = () => get<{activeInstallation: ProcessPackInstallation | null}>("/process-packs");
  const usagePath = "/process-packs/internal-report/usage";
  switch (command) {
    case "usage-start": {
      count(2);
      if (!["2", "3", "4"].includes(first)) throw usage();
      return post(usagePath + "/start", { requestId: id(second), entryPoint: "pack",
        manifestSha256: getInternalReportPack(Number(first)).manifestSha256 });
    }
    case "usage-open": count(1); return post(usagePath + "/open", { artifactId: id(first) });
    case "usage": {
      count(6);
      const filters = { sample: first, cohortId: second === "-" ? null : second,
        from: third, to: fourth, asOf: fifth, timeZone: sixth };
      usageWindow({ ...filters, projectId: "selected" });
      return get(usagePath + "?" + new URLSearchParams({ ...filters, cohortId: filters.cohortId ?? "" }));
    }
    case "usage-snapshot": {
      count(1);
      let packet;
      try { packet = JSON.parse(file(first, 12 * 1024 * 1024).toString("utf8")); }
      catch { throw new Error("Не удалось прочитать JSON со снимком событий"); }
      if (!packet || typeof packet !== "object" || Object.keys(packet).sort().join(",") !== "events,window") {
        throw new Error("Ожидаются только окно наблюдения и события");
      }
      return { source: "provided_snapshot", ...productUsageMetrics(packet.events, usageWindow(packet.window)) };
    }
    case "id": count(0); return randomUUID();
    case "init": count(2); return initPilot(first, second);
    case "serve": count(3); return launch(command, rest);
    case "worker": count(rest.length === 5 ? 5 : 4); return launch(command, rest);
    case "backup":
      count(4); if (fourth !== "--stopped") throw usage();
      return withStopped([first], second, () => backupPilot(first, third, second));
    case "upgrade": case "restore": case "rollback":
      count(5); if (fifth !== "--stopped") throw usage();
      return withStopped([], third, () => restorePilot(first, second, fourth, third, command === "upgrade"));
    case "remember": {
      count(3);
      if (!/^\d+$/.test(third)) throw usage();
      const { artifactId, expectedSha256, expectedRevision, decisionId } = JSON.parse(file(first, 2048).toString("utf8"));
      return post("/knowledge/memory/report-facts", { artifactId, expectedSha256, expectedRevision, decisionId,
        claimId: second, ttlSeconds: Number(third) });
    }
    case "forget":
      count(1); if (!/^rf-[a-f0-9]{64}$/.test(first)) throw usage();
      return api.request("DELETE", "/knowledge/memory/" + first);
    case "collection": {
      const compact = first === "--compact-table";
      count(compact ? 3 : 2);
      const [name, embeddingModel] = compact ? [second, third] : [first, second];
      if ([name, embeddingModel].some(value => !value.trim() || value.trimStart().startsWith("--"))) throw usage();
      const { id } = await post<{id: string}>("/knowledge/collections", { name, embeddingModel,
        ...(compact ? { chunkSize: 400, chunkOverlap: 80, topK: 3 } : {}) });
      return { collectionId: id };
    }
    case "upload": {
      count(2);
      const mediaType = formats.get(path.extname(second).toLowerCase());
      if (!mediaType) throw new Error("Поддерживаются PDF, DOCX, CSV и XLSX");
      const doc = await post<{id: string; status: string; upload: {disposition: string}}>(
        `/knowledge/collections/${id(first)}/documents/upload`,
        { name: path.basename(second), mediaType, contentBase64: file(second, KNOWLEDGE_MAX_FILE_BYTES).toString("base64") });
      if (doc.status === "failed") throw new Error("Разбор документа завершился с ошибкой. Откройте Знания");
      return { documentId: doc.id, status: doc.status, disposition: doc.upload.disposition };
    }
    case "activate": {
      count(2);
      if (!["1", "2", "3", "4"].includes(first) || !/^[a-f0-9]{64}$/.test(second)) throw usage();
      const target = getInternalReportPack(Number(first));
      const result = await post<ProcessPackPreview>("/process-packs/internal-report/activate",
        { version: target.version, manifestSha256: target.manifestSha256, expectedActiveManifestSha256: second });
      return { active: result.activeInstallation?.version, sha256: result.activeInstallation?.manifestSha256 };
    }
    case "install": {
      const version = first === "--table" ? 4 : first === "--single" ? 3 : 2;
      const options = version === 2 ? rest : rest.slice(1);
      const usageRequestId = options[0] === "--usage" ? id(options[1]!) : undefined;
      const [model, ...collections] = options.slice(usageRequestId ? 2 : 0);
      if (!model || model.startsWith("--") || !collections.length || collections.length > 20) throw usage();
      const pack = getInternalReportPack(version);
      const result = await post<ProcessPackPreview>("/process-packs/internal-report/install", { version: pack.version,
        manifestSha256: pack.manifestSha256, model, knowledgeCollectionIds: collections.map(id), usageRequestId });
      return { processId: result.installation?.processId, installed: result.installation?.version, active: result.activeInstallation?.version,
        activeSha256: result.activeInstallation?.manifestSha256, ready: result.preflight.runnableNow,
        blockers: result.preflight.blockers.map(b => b.code) };
    }
    case "health": {
      count(0);
      const { activeInstallation: active } = await catalog();
      const deployment = await get<{ profile: string; ready: boolean; blockers: {code: string}[] }>("/deployment");
      const result = { profile: deployment.profile, deploymentReady: deployment.ready,
        active: active?.version ?? null, activeSha256: active?.manifestSha256 ?? null };
      if (!isDocumentReportPack(active)) {
        return { ...result, ready: false, blockers: ["internal_report_documents_required"] };
      }
      const { preflight } = await post<ProcessPackPreview>("/process-packs/internal-report/preflight", {
        version: active.version, manifestSha256: active.manifestSha256, model: active.model, knowledgeCollectionIds: active.knowledgeCollectionIds });
      return { ...result, ready: deployment.ready && preflight.runnableNow,
        scenarioVerified: preflight.scenarioVerified, blockers: [...deployment.blockers, ...preflight.blockers].map(b => b.code) };
    }
    case "assess": {
      count(1);
      const { activeInstallation: active } = await catalog();
      if (!isDocumentReportPack(active)) throw new Error("Нужен активный пакет отчётов по документам v2, v3 или v4");
      return assessReports(api, active, JSON.parse(file(first).toString("utf8")));
    }
    case "start": case "repeat": case "metrics": {
      count(command === "repeat" ? 3 : command === "start" ? 2 : 0);
      const { activeInstallation: active } = await catalog();
      if (!isDocumentReportPack(active)) throw new Error("Нужен активный пакет отчётов по документам v2, v3 или v4");
      const route = `/processes/${id(active.processId)}/report-tasks`;
      if (command === "metrics") return get(route);
      return post(route, { requestId: id(first), input: file(second).toString("utf8"), manifestSha256: active.manifestSha256,
        ...(command === "repeat" ? { previous: JSON.parse(file(third, 2048).toString("utf8")) } : {}) });
    }
    case "status": case "inspect": {
      count(command === "inspect" ? 2 : 1);
      const route = "/runs/" + id(first);
      const run = await get<{ status: string; stages: { id: string; status: string; processNodeId: string; output: string }[] }>(route);
      const approval = run.stages.find(s => s.status === "waiting_approval" && s.processNodeId === "approval");
      const { artifacts } = await get<{artifacts: {id: string; sha256: string; name: string; kind: string}[]}>(route + "/artifacts");
      const report = artifacts.find(a => a.kind === "process_artifact" && a.name === "internal-report.md");
      const history = report ? await get<{revision: number; decisions: {id: string}[]}>(`/artifacts/${id(report.id)}/decisions`) : null;
      if (command === "inspect") {
        const output = run.stages.find(s => s.processNodeId === "reviewer" && s.status === "completed")?.output;
        if (!output || (!approval && !report)) throw new Error("Нет отчёта для проверки");
        writeFileSync(second, JSON.stringify({ report: JSON.parse(output), knowledge: await get(route + "/knowledge") }, null, 2),
          { flag: "wx", mode: 0o600 });
      }
      return { runId: first, status: run.status, approvalId: approval?.id, artifactId: report?.id,
        sha256: report?.sha256, revision: history?.revision, decisionId: history?.decisions[0]?.id };
    }
    case "approve": case "reject":
      count(command === "approve" ? 1 : 2);
      return post("/approvals/" + id(first), { decision: command, ...(second ? { reason: file(second, 16000).toString("utf8") } : {}) });
    case "decide": {
      count(fifth === "accepted" ? 5 : 6);
      if (!["accepted", "rework_requested"].includes(fifth) || !/^\d+$/.test(fourth)) throw usage();
      const { decision } = await post<{decision: {id: string; revision: number; sourceSha256: string}}>(
        `/artifacts/${id(second)}/decisions`, { requestId: id(first), decision: fifth, expectedSha256: third,
          expectedRevision: Number(fourth), ...(sixth ? { reason: file(sixth, 16000).toString("utf8") } : {}) });
      return { artifactId: second, expectedSha256: decision.sourceSha256, expectedRevision: decision.revision, decisionId: decision.id };
    }
    case "help": case "--help": case undefined: return help;
    default: throw usage();
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.umask(0o077);
  try {
    const result = await reportPilot(process.argv.slice(2));
    if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
    if (process.argv[2] === "health" && !(result as {ready:boolean}).ready) process.exitCode = 2;
    if (process.argv[2] === "assess") {
      const report = result as Awaited<ReturnType<typeof assessReports>>;
      if (!report.complete || !report.allPassed) process.exitCode = 2;
    }
  } catch (error) {
    if (error instanceof AgatApiError) console.error("Agat", error.status ?? error.code, "Проверьте health, права и состояние задачи перед повтором.");
    else if (error instanceof SyntaxError) console.error("Проверьте формат JSON");
    else console.error(error instanceof Error ? error.message : "Ошибка пилота");
    process.exitCode = 1;
  }
}
