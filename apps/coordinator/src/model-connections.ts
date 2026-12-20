import { dispatchA2A, prepareA2ADraft, requireA2AAgent, supportsDraft } from "./a2a-agent.js";
import type { A2AOutboundPolicy } from "./a2a-transport.js";
import { createHash, randomUUID } from "node:crypto";
import { launchReviewContent, launchReviewLimit, modelReviewContent, type LaunchReview } from "./model-review-contract.js";
import { externalMessages, modelGrantDigest, modelLeaseContext, modelReviewDigest, modelStageInput,
  readApproval, sourceDigest, type LaunchActor, type LaunchConfirmation, type LaunchProcess,
  type ModelHistory, type ModelSource } from "./model-approval.js";
import { ApprovalConflict } from "./approval-decisions.js";
import { approvedReference, decodeModelPolicy, modelPolicy } from "./model-transfer-policy.js";
import { modelCharge, modelReservation, openRouterPriceLimit, type ModelReservation } from "./model-billing.js";
import { costColumns, fitsModelBudget, modelCallPage, modelSpend } from "./model-journal.js";
import type { ModelJournalQuery } from "./model-journal-query.js";
import { encryptCredential, decryptCredential, providerCredentialsKey } from "./credentials.js";
import type { AgatStore } from "./database.js";
import { allowedTextProfile, requireOpenRouterAdapter, requireOpenRouterTextModel } from "./openrouter-profile.js";
import { openRouterEndpoints, openRouterEndpointsPath } from "./openrouter-endpoints.js";
import { ModelProviderError } from "./model-provider-error.js";
import { modelRequestProfile } from "./model-manifest.js";
import { configuredFormat } from "./openrouter-output.js";
import { type CatalogRequest, approvedEndpoint, isLocal, modelCatalog, prepareGeneration, previewGenerationBudget, providerRequest, type ProviderConfig, type ModelReceipt } from "./model-providers.js";
import { contextSha256, detectDataCategories, type PreparedMessage } from "./data-policy.js";
import type { LeasePayload, ProcessGraph } from "./types.js";
import {
  checkGenerationUsage, DEFAULT_SERVER_WINDOW, MAX_SERVER_WINDOW, ModelContextError, type GenerationBudget,
} from "./model-context.js";

export class ModelRevisionConflict extends Error {
  constructor(scope:"connection"|"budget"="connection") {
    super(scope==="budget" ? "Лимиты проекта изменились. Сверьте значения и подтвердите заново."
      : "Проверьте версию подключения. Другой сеанс изменил настройки.");
  }
}

export class ModelBudgetError extends Error {
  constructor() { super("Недостаточный бюджет проекта, запуска или подключения"); }
}

export const EXECUTOR = "__agat_server_models__";
export const MODEL_SCHEMA = `
CREATE TABLE IF NOT EXISTS model_connections (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL,
  name TEXT NOT NULL, config_json TEXT NOT NULL, secret_blob TEXT NOT NULL,
  enabled INTEGER NOT NULL, budget_micros BIGINT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(project_id,name)
);
CREATE TABLE IF NOT EXISTS model_budgets (
  project_id TEXT PRIMARY KEY REFERENCES projects(id), budget_micros BIGINT NOT NULL, run_micros BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS model_approvals (
  project_id TEXT NOT NULL REFERENCES projects(id), run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  targets_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS model_calls (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), connection_id TEXT NOT NULL REFERENCES model_connections(id),
  revision INTEGER NOT NULL, run_id TEXT NOT NULL, stage_id TEXT NOT NULL, context_sha256 TEXT NOT NULL,
  status TEXT NOT NULL, charged_micros BIGINT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(stage_id)
);
CREATE INDEX IF NOT EXISTS idx_model_calls_project ON model_calls(project_id, connection_id, run_id);
CREATE INDEX IF NOT EXISTS idx_model_calls_history ON model_calls(project_id, connection_id, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS model_audit (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), target TEXT NOT NULL,
  actor TEXT NOT NULL, action TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_setting_changes ON model_audit(project_id, target, revision DESC, created_at DESC, id DESC);`;

type Fields = Record<string,unknown>;
type ModelConfig = (ProviderConfig | (Omit<ProviderConfig,"provider"> & {provider:"a2a";skillId?:string;tenant?:string|null})) & {
  inputMicros: number; outputMicros: number; priceMicros: number;
  archive?: { at: string; requiresKey: boolean };
};
function integer(x: unknown, min = 0, max = 2_000_000_000) {
  if (typeof x !== "number" || !Number.isSafeInteger(x) || x < min || x > max) throw new Error("Проверьте целочисленные лимиты и тарифы");
  return x;
}
function required(x: unknown, max = 160) {
  if (typeof x !== "string" || !x.trim() || x.length > max || /[\r\n\0]/.test(x)) throw new Error("Проверьте обязательные поля подключения");
  return x.trim();
}
function generationSettings(body: Fields, previous?: Pick<ProviderConfig, "maxTokens" | "contextWindow">) {
  const contextWindow = body.contextWindow === undefined ? previous?.contextWindow ?? DEFAULT_SERVER_WINDOW : body.contextWindow;
  const maxTokens = body.maxTokens === undefined ? previous?.maxTokens ?? 1024 : body.maxTokens;
  if (typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow < 2 || contextWindow > MAX_SERVER_WINDOW ||
      typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 32_768 ||
      maxTokens >= contextWindow) {
    throw new Error("Проверьте окно контекста (до 2 000 000) и резерв ответа (от 1 до 32 768, меньше окна).");
  }
  return { contextWindow, maxTokens };
}
function describeRecipient(config: ModelConfig) {
  const skill = config.provider === "a2a" ? [config.skillId, config.tenant] : [];
  const format=config.answerFormat==="json_schema" ? "ответ по JSON-схеме"
    : config.answerFormat==="answer_tool" ? "ответ через return_answer" : undefined;
  return [config.provider, ...skill, config.upstream, config.model, new URL(config.endpoint).host,format].filter(Boolean).join(" · ");
}

function decode(row: Fields) {
  const config = JSON.parse(String(row.config_json)) as ModelConfig;
  if (config.provider !== "a2a" && config.contextWindow === undefined) config.contextWindow = DEFAULT_SERVER_WINDOW;
  const recipient = describeRecipient(config);
  return { ...config, recipient, id: String(row.id), reference: "connection:" + row.id, name: String(row.name),
    revision: Number(row.revision), enabled: !config.archive && Number(row.enabled) === 1, hasKey: Boolean(row.secret_blob),
    local: config.provider !== "a2a" && isLocal(config.endpoint), budgetMicros: Number(row.budget_micros), ...modelSpend(row),
    updatedAt: String(row.updated_at) };
}
type Connection = ReturnType<typeof decode>;
export const SERVER_REPORT_CONSTRAINT = "Серверная модель и внешний агент работают без доступа к коллекциям. Для отчёта с проверяемыми ссылками выберите модель на воркере.";
export const isBinding = (model: unknown): model is string => typeof model === "string" && model.startsWith("connection:");
export const pinned = (c: Connection) => c.reference + ":" + c.revision;

type LaunchTargets = {
  targets: string[];
  external: {agent: ModelSource; c: Connection; reference: string; peer: string | null}[];
  policyRevision: number;
};

type DispatchGuard = { approval: string | null; peerRevision: string | null; context: string; amount: number };

function destination(c: Connection, peerRevision: string | null) {
  return [c.provider,c.endpoint,c.model,c.upstream ?? null,
    c.provider === "a2a" ? c.skillId ?? null : null,c.provider === "a2a" ? c.tenant ?? null : null,peerRevision,
    ...(c.answerFormat!==undefined ? [c.answerFormat] : [])];
}

type ModelMemory = Pick<LeasePayload["knowledge"],"memory"|"memoryLimited">;

function agentMessages(local:boolean, prompt:string, input:string, history:ModelHistory, memory:ModelMemory) {
  const messages: PreparedMessage[] = local ? [
    { role:"system",content:prompt },
    { role:"user",content:[...(memory.memoryLimited ? ["Передана только часть доступной памяти. Не делай выводов об остальных записях."] : []),
      ...memory.memory.map(entry=>"Память: "+entry.content),
      ...history.map(entry=>entry.agentName+": "+entry.output),input].join("\n\n") }
  ] : externalMessages(prompt,input,history);
  if (!local && (memory.memoryLimited || memory.memory.length || detectDataCategories(messages).length))
    throw new Error("Контекст содержит память или защищённые данные. Внешняя передача запрещена");
  return messages;
}

export class ModelConnections {
  constructor(private readonly store: AgatStore, private readonly key: string, readonly allowlist: string[], private readonly a2aPolicy?: A2AOutboundPolicy) {}
  private get db() { return this.store.db; }
  get draftLoopbackPolicy() { return this.a2aPolicy?.allowLoopback; }
  // Only read configuration metadata. Historical overrides still refer
  // to this registration when a model is disabled or its channel is closed.
  *remoteBindings(project: string, remoteId: string, after = "") {
    const statement = this.db.prepare(`SELECT id, name, config_json, revision, enabled FROM model_connections
      WHERE project_id = ? AND id > ? AND config_json LIKE ? ORDER BY id`);
    for (const row of statement.iterate(project, after, "%" + remoteId + "%")) {
      let config;
      try { config = JSON.parse(String(row.config_json)); } catch { continue; }
      if (config?.provider !== "a2a" || config.model !== remoteId) continue;
      yield { id: String(row.id), name: String(row.name), revision: Number(row.revision), enabled: !config.archive && Number(row.enabled) === 1 };
    }
  }
  hasRemoteBinding(project: string, id: string): boolean {
    for (const binding of this.remoteBindings(project, id)) if (binding) return true;
    return false;
  }
  private row(project: string, id: string) {
    const row = this.db.prepare("SELECT * FROM model_connections WHERE id = ? AND project_id = ?").get(id, project);
    if (!row) throw new Error("Подключение проекта не найдено");
    return row;
  }
  private audit(project: string, actor: string, action: string, target: string, revision: number) {
    const result=this.db.prepare("INSERT INTO model_audit(id,project_id,target,actor,action,revision,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(randomUUID(),project,target,actor,action,revision,new Date().toISOString());
    if (Number(result.changes)!==1) throw new Error("Не удалось сохранить запись об изменении настроек");
  }
  // Legacy rows carry the immutable peer id and card hash. Enrich a transient
  // view for consent and settings without changing config_json or its revision.
  private present(project: string, rows: Fields[]): Connection[] {
    const connections = rows.map(decode);
    const legacy = connections.filter(c => c.provider === "a2a" && c.skillId === undefined);
    if (!legacy.length) return connections;
    const registrations = new Map(this.db.prepare(`SELECT id, skill_id, tenant, interface_url, card_sha256
      FROM a2a_remotes WHERE project_id=?`).all(project).map(row => [String(row.id),row]));
    for (const c of legacy) {
      const peer = registrations.get(c.model);
      if (c.provider !== "a2a" || !peer || peer.interface_url !== c.endpoint || peer.card_sha256 !== c.upstream) continue;
      c.skillId = String(peer.skill_id);
      c.tenant = typeof peer.tenant === "string" && peer.tenant ? peer.tenant : null;
      c.recipient = describeRecipient(c);
    }
    return connections;
  }
  list(project: string) {
    return this.withSpend(project);
  }
  transferPolicy(project: string) {
    return modelPolicy(this.store, project);
  }
  runOptions(project: string) {
    const policy = this.transferPolicy(project);
    return this.list(project).map(({reference,name,provider,endpoint,model,enabled,local,revision,recipient}) => ({
      reference,name,provider,model,local,revision,recipient,
      enabled:enabled && (local || policy.enabled) && allowedTextProfile(provider,endpoint,model),
      ...(!local && policy.enabled && policy.revision ? { consentReference:approvedReference(policy,reference + ":" + revision) } : {}),
    }));
  }
  private withSpend(project: string, id?: string) {
    const filter = id === undefined ? "" : " AND c.id = ?";
    const calls = id === undefined ? "" : " AND connection_id = ?";
    const args = id === undefined ? [project] : [project,id];
    return this.present(project, this.db.prepare(`SELECT c.*, totals.spent_high, totals.spent_low, totals.confirmed_high, totals.confirmed_low
      FROM model_connections c LEFT JOIN (
        SELECT connection_id, ${costColumns} FROM model_calls WHERE project_id = ?${calls} GROUP BY connection_id
      ) totals ON totals.connection_id = c.id
      WHERE c.project_id = ?${filter} ORDER BY c.name`).all(...args,...args));
  }
  summary(project: string, query: ModelJournalQuery = {calls:"all"}) {
    return this.store.modelCostRead(()=>this.readSummary(project,query));
  }
  private readSummary(project: string, query: ModelJournalQuery) {
    const budget = this.db.prepare("SELECT * FROM model_budgets WHERE project_id = ?").get(project);
    const connections = this.list(project);
    const remotes = this.a2aPolicy ? this.store.listA2ARemotes(project).flatMap(r=>{
      if (!supportsDraft(r) || !this.allowlist.includes(r.interfaceUrl)) return [];
      return [{ id:r.id, name:r.name, skill:r.skillName, skillId:r.skillId, tenant:r.tenant,
        endpoint:r.interfaceUrl, cardSha256:r.cardSha256 }];
    }) : [];
    return { connections, remotes, openRouterFormats:["json_schema","answer_tool"] as const,
      budgetRevision: budget ? this.budgetRevision(project) : 0,
      budgetMicros: Number(budget?.budget_micros ?? 0), runMicros: Number(budget?.run_micros ?? 0),
      ...modelSpend(this.db.prepare(`SELECT ${costColumns} FROM model_calls WHERE project_id=?`).get(project)!),
      audit: this.db.prepare("SELECT target,actor,action,revision,created_at FROM model_audit WHERE project_id = ? ORDER BY created_at DESC,id DESC LIMIT 30").all(project),
      ...modelCallPage(this.db,project,query) };
  }
  // Budget changes and their append-only audit entry share a transaction.
  // Existing installations recorded revision zero. Treat an existing row
  // as at least version one, even when the original audit is unavailable.
  private budgetRevision(project:string) {
    const last=this.db.prepare(`SELECT revision FROM model_audit
      WHERE project_id=? AND target=? AND action='limits' ORDER BY revision DESC LIMIT 1`).get(project,project);
    return Math.max(1,integer(Number(last?.revision ?? 0)));
  }
  limits(project: string, body: Fields, actor: string) {
    if (!body || typeof body!=="object" || Array.isArray(body)
        || Object.keys(body).some(k=>!["budgetMicros","runMicros","revision"].includes(k))) {
      throw new Error("Проверьте параметры лимитов проекта");
    }
    const budget = integer(body.budgetMicros), run = integer(body.runMicros,0,budget);
    // A legacy request may initialize an empty project but never replace limits.
    const expected=body.revision===undefined ? 0 : integer(body.revision,0,1_999_999_999);
    const write=()=>{
      if (expected===0) {
        try {
          const added=this.db.prepare(`INSERT INTO model_budgets(project_id,budget_micros,run_micros) VALUES (?,?,?)
            ON CONFLICT(project_id) DO NOTHING`).run(project,budget,run);
          if (Number(added.changes)!==1) throw new ModelRevisionConflict("budget");
        } catch (error) {
          // A repeatable snapshot cannot see a competing commit. PostgreSQL
          // reports serialization failure instead of a zero-row insertion.
          if (error instanceof Error && "code" in error && error.code==="40001") throw new ModelRevisionConflict("budget");
          throw error;
        }
      } else {
        // Take the same row lock used for reservations, then read the revision
        // in a separate statement so a waiting writer sees the committed audit.
        const lock=this.db.dialect==="postgresql" ? " FOR UPDATE" : "";
        const current=this.db.prepare("SELECT project_id FROM model_budgets WHERE project_id=?"+lock).get(project);
        if (!current || this.budgetRevision(project)!==expected) throw new ModelRevisionConflict("budget");
        const changed=this.db.prepare("UPDATE model_budgets SET budget_micros=?, run_micros=? WHERE project_id=?")
          .run(budget,run,project);
        if (Number(changed.changes)!==1) throw new ModelRevisionConflict("budget");
      }
      const budgetRevision=expected+1;
      this.audit(project,actor,"limits",project,budgetRevision);
      return { budgetMicros: budget, runMicros: run, budgetRevision };
    };
    // Creation is an insert-only change. The unique project key arbitrates it
    // even inside a settings transaction with a stable snapshot. Replacement
    // must see the latest audit revision after waiting for the budget row.
    return expected===0 ? this.store.modelLimitInsert(write) : this.store.modelCostWrite(write);
  }
  private checkPublicFields(key:string,fields:Pick<ModelConfig,"model"|"upstream">) {
    if (key && (fields.model.includes(key) || fields.upstream?.includes(key))) {
      throw new Error("Подключение содержит ключ в идентификаторе модели или поставщика");
    }
  }
  private secret(apiKey: unknown, needed: boolean,fields:Pick<ModelConfig,"model"|"upstream">) {
    if (!needed && !apiKey) return "";
    const key = required(apiKey,4096);
    if (key.length < 8 || !/^[!-~]+$/.test(key)) throw new Error("Недопустимый ключ провайдера");
    this.checkPublicFields(key,fields);
    if (!providerCredentialsKey(this.key)) throw new Error("Нужен отдельный AGAT_CREDENTIALS_KEY длиной от 24 символов");
    return encryptCredential({ key },this.key);
  }
  private lockRegistration(project: string, id: string) {
    // Serialize both creating and restoring a binding with peer deactivation.
    if (this.db.dialect === "postgresql" && !this.db.prepare(`SELECT id FROM a2a_remotes
      WHERE id = ? AND project_id = ? AND enabled = 1 FOR SHARE`).get(id,project)) {
      throw new Error("Регистрация A2A отключена или удалена");
    }
  }
  create(project: string, body: Fields, actor: string) {
    const provider = required(body.provider) as ModelConfig["provider"];
    const a2a = provider === "a2a";
    if (a2a && (!this.a2aPolicy || body.apiKey)) throw new Error("Нужен включённый A2A с собственными credentials");
    const endpoint = approvedEndpoint(a2a ? "openai-compatible" : provider, String(body.endpoint ?? ""),this.allowlist);
    const local = !a2a && isLocal(endpoint);
    const model = required(body.model), name = required(body.name,80);
    const upstream = provider === "openrouter" || a2a ? required(body.upstream,100) : "";
    if (!/^[a-z0-9._/@:+-]+$/i.test(model) || upstream && !/^[a-z0-9._/-]+$/i.test(upstream)) throw new Error("Некорректный идентификатор модели или поставщика");
    if (provider==="openrouter") requireOpenRouterTextModel(model);
    if (a2a && body.contextWindow !== undefined) throw new Error("Окно контекста задаётся на стороне агента A2A");
    const answerFormat=configuredFormat(provider,body.answerFormat);
    const config: ModelConfig = { provider, endpoint, model, upstream,...(answerFormat && {answerFormat}),
      ...(a2a ? { maxTokens: integer(body.maxTokens ?? 1024,1,32768) } : generationSettings(body)),
      priceMicros: a2a ? integer(body.priceMicros,1) : 0,
      inputMicros: local || a2a ? 0 : integer(body.inputMicros,1,1000000),
      outputMicros: local || a2a ? 0 : integer(body.outputMicros,1,1000000) };
    if (answerFormat && config.provider==="openrouter") openRouterEndpointsPath(config);
    const id = randomUUID();
    return this.store.modelSettingsWrite(()=>{
      if (config.provider === "a2a") {
        this.lockRegistration(project,config.model);
        const remote = requireA2AAgent(this.store,project,config);
        if ((body.skillId !== undefined && body.skillId !== remote.skillId) ||
            (body.tenant !== undefined && body.tenant !== remote.tenant)) {
          throw new Error("Навык или получатель A2A не совпадает с регистрацией");
        }
        config.skillId = remote.skillId;
        config.tenant = remote.tenant;
      }
      this.db.prepare(`INSERT INTO model_connections(id,project_id,revision,name,config_json,secret_blob,enabled,budget_micros,updated_at)
        VALUES (?,?,1,?,?,?,1,?,?)`).run(id,project,name,JSON.stringify(config),this.secret(body.apiKey,!local && !a2a,config),
          local ? 0 : integer(body.budgetMicros,1),new Date().toISOString());
      this.audit(project,actor,"create",id,1);
      return this.present(project, [this.row(project,id)])[0]!;
    });
  }
  retire(project: string, id: string, revision: number, actor: string) {
    if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Укажите текущую версию подключения");
    return this.store.modelCostWrite(() => {
      const lock = this.db.dialect === "postgresql" ? " FOR UPDATE" : "";
      const row = this.db.prepare("SELECT * FROM model_connections WHERE id=? AND project_id=?" + lock).get(id,project);
      if (!row) return null;
      const c = decode(row);
      if (revision !== c.revision) throw new ModelRevisionConflict();
      if (c.archive && Number(row.enabled) === 0 && !c.hasKey) return { id, revision, archived: true };
      // Preserve the original configuration for old manifests and cost reconciliation.
      // A peer's shared credentials are managed separately in the A2A registry.
      const at = new Date().toISOString();
      const requiresKey = c.provider !== "a2a" && (!c.local || c.hasKey || c.archive?.requiresKey === true);
      const config = JSON.stringify({ ...JSON.parse(String(row.config_json)), archive: { at, requiresKey } });
      const changed = this.db.prepare(`UPDATE model_connections
        SET enabled=0, secret_blob='', config_json=?, revision=revision+1, updated_at=?
        WHERE id=? AND project_id=? AND revision=?`).run(config,at,id,project,revision);
      if (Number(changed.changes) !== 1) throw new ModelRevisionConflict();
      this.audit(project,actor,"retire",id,revision+1);
      return { id, revision: revision+1, archived: true };
    });
  }
  private restore(project: string, c: Connection, rawConfig: string, body: Fields, actor: string) {
    if (!c.archive || body.restore !== true || Object.keys(body).some(k => !["revision","restore","apiKey"].includes(k))) {
      throw new Error("Подключение в архиве. Сначала восстановите его отдельно.");
    }
    if (c.provider === "a2a" && body.apiKey !== undefined) throw new Error("Меняйте ключ в настройках A2A");
    const blob = this.secret(body.apiKey, c.provider !== "a2a" && (!c.local || c.archive.requiresKey),c);
    if (c.provider === "a2a") this.lockRegistration(project,c.model);
    const config = JSON.parse(rawConfig);
    delete config.archive;
    const changed = this.db.prepare(`UPDATE model_connections
      SET enabled=1, secret_blob=?, config_json=?, revision=revision+1, updated_at=?
      WHERE id=? AND project_id=? AND revision=?`).run(blob,JSON.stringify(config),new Date().toISOString(),c.id,project,c.revision);
    if (Number(changed.changes) !== 1) throw new ModelRevisionConflict();
    this.resolve(project,c.reference);
    this.audit(project,actor,"restore",c.id,c.revision+1);
    return this.withSpend(project,c.id)[0]!;
  }
  update(project: string, id: string, body: Fields, actor: string) {
    return this.store.modelCostWrite(()=>{
      const row = this.row(project,id), c = decode(row);
      if (!Number.isSafeInteger(body.revision)) throw new Error("Укажите текущую версию подключения");
      if (body.revision !== c.revision) throw new ModelRevisionConflict();
      if (c.archive) return this.restore(project,c,String(row.config_json),body,actor);
      if (Object.keys(body).some(k=>!["revision","enabled","apiKey","budgetMicros","contextWindow","maxTokens","inputMicros","outputMicros","priceMicros"].includes(k))
        || body.enabled !== undefined && typeof body.enabled !== "boolean") throw new Error("Проверьте версию и параметры подключения");
      if (body.enabled===true) {
        requireOpenRouterAdapter(c.provider,c.endpoint);
        if (c.provider==="openrouter") requireOpenRouterTextModel(c.model);
      }
      if (c.provider==="a2a" && body.apiKey !== undefined) throw new Error("Меняйте ключ в настройках A2A");
      let config = String(row.config_json);
      if (body.contextWindow !== undefined || body.maxTokens !== undefined) {
        if (c.provider === "a2a") throw new Error("Лимиты токенов задаются на стороне агента A2A");
        config = JSON.stringify({ ...JSON.parse(config), ...generationSettings(body, c) });
      }
      const tariff = ["priceMicros","inputMicros","outputMicros"].some(key => Object.hasOwn(body,key));
      if (tariff) {
        if (c.local) throw new Error("Для локального адреса внешний тариф не применяется");
        const fixed = c.provider === "a2a";
        if (fixed ? Object.hasOwn(body,"inputMicros") || Object.hasOwn(body,"outputMicros") : Object.hasOwn(body,"priceMicros")) {
          throw new Error("Тариф не соответствует типу подключения");
        }
        const prices = fixed ? {priceMicros:integer(body.priceMicros,1)}
          : {inputMicros:integer(body.inputMicros,1,1_000_000),outputMicros:integer(body.outputMicros,1,1_000_000)};
        config = JSON.stringify({...JSON.parse(config),...prices});
      }
      const blob = body.apiKey === undefined ? String(row.secret_blob) : this.secret(body.apiKey,!c.local,c);
      const changed = this.db.prepare(`UPDATE model_connections SET revision=revision+1, enabled=?, secret_blob=?,budget_micros=?,config_json=?,updated_at=?
        WHERE id=? AND project_id=? AND revision=?`).run((body.enabled ?? c.enabled) ? 1 : 0,blob,integer(body.budgetMicros ?? c.budgetMicros),config,
          new Date().toISOString(),id,project,c.revision);
      if (Number(changed.changes)!==1) throw new ModelRevisionConflict();
      if (tariff) this.audit(project,actor,"tariff",id,c.revision+1);
      if (!tariff || body.apiKey !== undefined || body.enabled === false) {
        this.audit(project,actor,body.apiKey !== undefined ? "rotate" : body.enabled === false ? "disable" : "update",id,c.revision+1);
      }
      return this.withSpend(project,id)[0]!;
    });
  }
  resolve(project: string, reference: string) {
    const c = decode(this.row(project,reference.split(":")[1] ?? ""));
    if (c.archive || !c.enabled || reference !== c.reference && reference !== pinned(c)) throw new Error("Подключение отключено или версия изменилась");
    configuredFormat(c.provider,c.answerFormat);
    if (c.provider==="openrouter") {
      requireOpenRouterTextModel(c.model);
      if (c.answerFormat) openRouterEndpointsPath(c);
    }
    if (c.provider==="a2a") {
      if (!this.a2aPolicy) throw new Error("A2A выключен");
      const peer = requireA2AAgent(this.store,project,c);
      if (c.skillId === undefined) {
        c.skillId = peer.skillId;
        c.tenant = peer.tenant;
        c.recipient = describeRecipient(c);
      }
    }
    approvedEndpoint(c.provider==="a2a" ? "openai-compatible" : c.provider,c.endpoint,this.allowlist);
    return c;
  }
  // A read-only check for one standalone text step, with no prior run history.
  // Do not decrypt keys, discover peers, consult a provider or take a reservation.
  checkAgent(project: string, c: Connection, revision: number, prompt: string, sample: string, memory: ModelMemory, saving = false) {
    if (c.revision !== revision) throw new ModelRevisionConflict();
    if (saving) this.lockLaunchBindings(project,[c]);
    const peerRevision=c.provider==="a2a" ? requireA2AAgent(this.store,project,c).updatedAt : null;
    const policy=c.local ? null : this.transferPolicy(project);
    if (policy) approvedReference(policy,pinned(c));
    const messages=agentMessages(c.local,prompt,sample,[],memory);
    const budget=c.provider==="a2a" ? null : previewGenerationBudget(c,messages);
    if (c.provider==="a2a") prepareA2ADraft(c.skillId,messages);
    const {reservedMicros}=modelReservation(c,budget ?? undefined);
    if (reservedMicros) {
      const lock=saving && this.db.dialect==="postgresql" ? " FOR SHARE SKIP LOCKED" : "";
      const limits=this.db.prepare("SELECT budget_micros,run_micros FROM model_budgets WHERE project_id=?"+lock).get(project);
      if (!limits && lock) throw new ModelRevisionConflict("budget");
      // A new run has no spend yet. Project and connection totals include holds.
      if (!limits || !fitsModelBudget(this.db,project,c.id,"",reservedMicros,
        Number(limits.budget_micros),c.budgetMicros,Number(limits.run_micros))) {
        throw new ModelBudgetError();
      }
    }
    return {projectId:project,reference:c.reference,revision:c.revision,provider:c.provider,model:c.model,
      local:c.local,policyRevision:policy?.revision ?? null,answerFormat:c.answerFormat ?? "text",budget,
      peerRevision,budgetRevision:reservedMicros ? this.budgetRevision(project) : null,
      memory:memory.memoryLimited ? "partial" : memory.memory.length ? "included" : "none"};
  }
  private keyFor(project: string, c: Connection) {
    const blob = this.row(project,c.id).secret_blob;
    const key=blob ? required(decryptCredential(String(blob),this.key).key,4096) : "";
    this.checkPublicFields(key,c);
    return key;
  }
  async catalog(project: string, id: string) {
    return (await this.catalogSnapshot(project,id)).models;
  }
  async catalogSnapshot(project: string, id: string, expectedRevision?: number) {
    const c = this.resolve(project,"connection:"+id);
    if (expectedRevision !== undefined && expectedRevision !== c.revision) throw new ModelRevisionConflict();
    if (c.provider==="a2a") return {revision:c.revision, observedAt:new Date().toISOString(), partial:false,
      models:[{id:c.model,tools:false,structured:false}]};
    return this.readCatalog(project,c,null,body=>modelCatalog(c,body));
  }
  async endpointSnapshot(project: string, id: string, expectedRevision:number) {
    const c=this.resolve(project,"connection:"+id);
    if (c.revision!==expectedRevision) throw new ModelRevisionConflict();
    if (c.provider!=="openrouter") throw new Error("Проверка маршрутов доступна только для OpenRouter");
    return this.readCatalog(project,c,{catalog:"endpoints"},body=>openRouterEndpoints(c,body));
  }
  private async readCatalog<T>(project:string, c:Connection & ProviderConfig, request:CatalogRequest, read:(body:Fields)=>T,
    stage?:{lease:LeasePayload; signal:AbortSignal}) {
    const reference = pinned(c);
    const permission = () => c.local ? reference : approvedReference(this.transferPolicy(project),reference);
    const initial = permission();
    const deadline=Date.now()+15000;
    const timeout=AbortSignal.timeout(15000);
    const signal=stage ? AbortSignal.any([stage.signal,timeout]) : timeout;
    const verify=()=>{
      if (stage) {
        stage.signal.throwIfAborted();
        this.authorize(project,stage.lease,c);
      } else this.resolve(project,reference);
      if (permission() !== initial) throw new ModelRevisionConflict();
      if (signal.aborted || Date.now()>=deadline) throw new Error("Таймаут запроса каталога модели");
    };
    try {
      if (stage) {
        this.store.enforceRunIdentities();
        verify();
      }
      const body = await providerRequest(c,this.keyFor(project,c),request,verify,signal,undefined,
        start=>this.store.withModelHttp(project,c,stage?.lease ?? null,()=>{verify(); start();},"catalog"));
      return {revision:c.revision, ...read(body)};
    } finally {
      // A delayed authentication failure is just as stale as a successful list.
      verify();
    }
  }
  private lockLaunchBindings(project: string, bindings: Connection[]) {
    if (this.db.dialect !== "postgresql") return;
    // Same order as restore and dispatch. A revision may change while a
    // registration lock is pending. Never silently resolve the new version.
    const peers = bindings.filter(c => c.provider === "a2a").map(c => c.model);
    // A writer can hold a connection while waiting for the project row
    // to record its audit. Fail closed without waiting in the other order.
    for (const id of [...new Set(peers)].sort()) {
      if (!this.db.prepare(`SELECT id FROM a2a_remotes WHERE project_id=? AND id=?
        AND enabled=1 FOR SHARE SKIP LOCKED`).get(project, id))
        throw new ApprovalConflict("Не удалось закрепить регистрацию агента. Повторите просмотр");
    }
    const lock = this.db.prepare(`SELECT id FROM model_connections
      WHERE project_id=? AND id=? AND revision=? FOR SHARE SKIP LOCKED`);
    for (const c of bindings.sort((a, b) => a.id.localeCompare(b.id))) {
      if (!lock.get(project, c.id, c.revision)) throw new ApprovalConflict("Не удалось закрепить версию подключения. Повторите просмотр");
    }
  }

  private launchTargets(project: string, agents: ModelSource[], consent: unknown,
    mode: "preview" | "confirm" | "programmatic"): LaunchTargets | null {
    const reviewed = mode !== "programmatic";
    const bindings = new Map<string, Connection>();
    const remote = agents.flatMap(agent => {
      const c = bindings.get(agent.model) ?? this.resolve(project, agent.model);
      bindings.set(agent.model, c);
      return c.local ? [] : [{agent, c}];
    });
    if (!remote.length && consent === undefined && !reviewed) return null;
    if (mode === "confirm") this.lockLaunchBindings(project, [...bindings.values()]);
    const policy = this.transferPolicy(project);
    const targets = [...new Set(remote.map(({c}) => approvedReference(policy, pinned(c))))];
    if (!Array.isArray(consent) || !consent.length)
      throw new Error("Для внешней модели подтвердите публичность контекста запуска и укажите версии подключений");
    if (targets.length !== consent.length || !targets.every(target => consent.includes(target))) {
      const message = "Состав или версия получателей изменились. Проверьте и подтвердите передачу заново.";
      throw reviewed ? new ApprovalConflict(message) : new Error(message);
    }
    const external = remote.map(({agent, c}) => ({
      agent, c, reference: approvedReference(policy, pinned(c)),
      peer: c.provider === "a2a" ? requireA2AAgent(this.store, project, c).updatedAt : null,
    }));
    return {targets, external, policyRevision: policy.revision};
  }

  private checkedLaunch(project: string, input: string, process: LaunchProcess, who: LaunchActor,
    launch: LaunchTargets): LaunchReview {
    if (!who.actor || !launch.external.length) throw new ApprovalConflict("Нет данных для внешней передачи");
    const blocked = () => new ApprovalConflict("Данные запуска запрещено передавать внешней модели");
    const tooLarge = () => new ApprovalConflict("Слишком много данных для проверки. Сократите задание или цепочку.");
    const checked = new Set<string>();
    let bytes = 0;
    const recipients = launch.external.map(({agent, c, reference}) => {
      const item = {agentId:agent.id, agentName:agent.name ?? agent.id, systemPrompt:agent.systemPrompt,
        reference, recipient:c.recipient, endpoint:c.endpoint, provider:c.provider, model:c.model};
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (bytes > launchReviewLimit) throw tooLarge();
      const source = JSON.stringify([agent.id, reference, agent.systemPrompt]);
      if (!checked.has(source)) {
        const messages = externalMessages(agent.systemPrompt, input, []);
        const key = this.keyFor(project, c);
        if (detectDataCategories(messages).length || (key && messages.some(message => message.content.includes(key)))) throw blocked();
        checked.add(source);
      }
      return item;
    });
    const reviewId = createHash("sha256").update(JSON.stringify(["model-launch-actor-v1", who.actor,
      who.requestSha256, launch.external.map(({c, peer}) => destination(c, peer))])).digest("hex");
    const content = {projectId:project, processId:process?.processId ?? null, version:process?.version ?? null,
      policyRevision:launch.policyRevision, input, recipients, requestSha256:who.requestSha256, reviewId};
    const reviewSha256 = createHash("sha256").update(launchReviewContent(content)).digest("hex");
    const review = {...content, reviewSha256};
    if (Buffer.byteLength(JSON.stringify(review)) > launchReviewLimit) throw tooLarge();
    return review;
  }

  reviewLaunch(project: string, agents: ModelSource[], consent: unknown, input: string, process: LaunchProcess, who: LaunchActor) {
    const launch = this.launchTargets(project, agents, consent, "preview");
    if (!launch) throw new ApprovalConflict("Нет получателя для проверки");
    return this.checkedLaunch(project, input, process, who, launch);
  }

  approve(project: string, runId: string, agents: ModelSource[], consent: unknown, input: string,
    confirmation?: LaunchConfirmation, process: LaunchProcess = null) {
    const launch = this.launchTargets(project, agents, consent, confirmation ? "confirm" : "programmatic");
    if (!launch) return new Set<string>();
    // Use the same resolved connections and registrations for the preview
    // comparison and the immutable sources stored with this run.
    if (confirmation && this.checkedLaunch(project, input, process, confirmation, launch).reviewSha256 !== confirmation.reviewSha256)
      throw new ApprovalConflict("Данные запуска изменились. Сверьте их и подтвердите передачу заново.");
    const {targets, external} = launch;
    const sources = [...new Set(external.map(({agent, c, reference, peer}) =>
      sourceDigest(project, runId, input, agent, targets, reference, destination(c, peer))))];
    this.db.prepare("INSERT INTO model_approvals(project_id,run_id,targets_json) VALUES(?,?,?)")
      .run(project, runId, JSON.stringify({version:2, targets, sources}));
    return new Set(external.map(({agent}) => agent.id));
  }

  reviewStage(project: string, runId: string, stageId: string, actor: string, agent: ModelSource, input: string,
    history: ModelHistory, positions: number[], form: unknown) {
    const c = this.resolve(project,agent.model);
    if (c.local || pinned(c)!==agent.model) throw new ApprovalConflict("Получатель этапа изменился");
    const policy = this.transferPolicy(project);
    const target = approvedReference(policy,pinned(c));
    const peer = c.provider === "a2a" ? requireA2AAgent(this.store,project,c) : null;
    const row = this.db.prepare(`SELECT r.input,a.targets_json FROM runs r
      JOIN model_approvals a ON r.id=a.run_id AND r.project_id=a.project_id WHERE r.id=? AND r.project_id=?`).get(runId,project);
    const approved = readApproval(row?.targets_json,target,policy.revision);
    if (!approved || typeof row?.input!=="string") throw new ApprovalConflict("Нет согласия на исходные данные");
    const source = sourceDigest(project,runId,row.input,agent,approved.targets,target,destination(c,peer?.updatedAt ?? null));
    if (!approved.sources.includes(source)) throw new ApprovalConflict("Изменились условия запуска");
    const messages = externalMessages(agent.systemPrompt,input,history);
    const key = this.keyFor(project,c);
    if (detectDataCategories(messages).length || (key && messages.some(message=>message.content.includes(key))))
      throw new ApprovalConflict("Данные этапа запрещено передавать внешней модели");
    const grant = {sha256:modelGrantDigest(source,stageId,input,history),positions};
    const context = contextSha256(messages);
    const content = {projectId:project,runId,stageId,recipient:c.recipient,endpoint:c.endpoint,provider:c.provider,
      model:c.model,reference:target,policyRevision:policy.revision,historyCount:history.length,
      messages,contextSha256:context,reviewId:modelReviewDigest(actor,grant,context,form)};
    const reviewSha256 = createHash("sha256").update(modelReviewContent(content)).digest("hex");
    return {grant,review:{...content,reviewSha256}};
  }
  private authorize(project: string, lease: LeasePayload, c: Connection, guard?: DispatchGuard) {
    const recipient = pinned(c);
    const current=this.resolve(project,recipient);
    if (current.answerFormat!==c.answerFormat) throw new ModelRevisionConflict();
    // Read the lease, recipient approval and dispatch record in one snapshot.
    const active = this.db.prepare(`SELECT policy.*, s.agent_snapshot_json, s.lease_expires_at, COALESCE(s.stage_input,r.input) AS input,
        r.input AS source_input, s.agent_id, s.worker_snapshot_json, pi.id AS process_instance,
        s.activity_json, s.stage_input,
        a.targets_json, m.context_sha256, m.charged_micros, p.updated_at AS peer_revision
      FROM stages s JOIN runs r ON r.id=s.run_id
      JOIN projects policy ON policy.id=r.project_id
      JOIN model_connections c ON c.id=? AND c.project_id=r.project_id AND c.revision=? AND c.enabled=1
      LEFT JOIN a2a_remotes p ON p.id=? AND p.project_id=r.project_id AND p.enabled=1
      LEFT JOIN process_instances pi ON pi.run_id=r.id
      LEFT JOIN model_approvals a ON a.run_id=r.id AND a.project_id=r.project_id
      LEFT JOIN model_calls m ON m.id=s.lease_id AND m.stage_id=s.id AND m.run_id=r.id AND m.project_id=r.project_id
        AND m.connection_id=c.id AND m.revision=c.revision AND m.status='reserved'
      WHERE r.project_id=? AND r.id=? AND s.id=? AND s.attempt=? AND s.lease_id=? AND s.node_id=?
        AND s.status='running' AND s.lease_expires_at > ?`)
      .get(c.id,c.revision,c.provider === "a2a" ? c.model : null,project,
        lease.run.id,lease.stage.id,lease.stage.attempt,lease.leaseId,EXECUTOR,new Date().toISOString());
    if (!active) throw new Error("Запуск больше не активен");
    let agent;
    try { agent = JSON.parse(String(active.agent_snapshot_json)); }
    catch { throw new Error("Контекст этапа изменился"); }
    if (agent?.model !== recipient || agent.runtime !== "single" || agent.id !== lease.agent.id || agent.systemPrompt !== lease.agent.systemPrompt
        || active.input !== lease.run.input) throw new Error("Контекст этапа изменился");
    const peerRevision = typeof active.peer_revision === "string" ? active.peer_revision : null;
    if (!c.local) {
      const policy = decodeModelPolicy(active);
      const target = approvedReference(policy,recipient);
      const granted = readApproval(active.targets_json,target,policy.revision);
      if (!granted || typeof active.source_input !== "string" || active.agent_id !== agent.id)
        throw new Error("Нет разрешения на внешнюю передачу этих данных");
      const source = sourceDigest(project,lease.run.id,active.source_input,agent,granted.targets,target,destination(c,peerRevision));
      if (!granted.sources.includes(source)) throw new Error("Нет разрешения на внешнюю передачу этих данных");
      let worker, activity;
      try {
        worker = JSON.parse(String(active.worker_snapshot_json));
        activity = JSON.parse(String(active.activity_json ?? "{}"));
      }
      catch { throw new Error("Контекст этапа изменился"); }
      // A process can supply input from a form, sanitization or a branch.
      // A sequential run always uses the original task with its history.
      const inputMatches = active.process_instance
        ? activity?.modelInputSha256 === modelStageInput(lease.stage.id,typeof active.stage_input === "string" ? active.stage_input : null)
        : active.input === active.source_input;
      if (!inputMatches || worker?.modelContextSha256 !== modelLeaseContext(lease.leaseId,lease.run.input,lease.context))
        throw new Error("Контекст этапа изменился");
      if ((activity?.modelReviewRequired || lease.context.length || active.input !== active.source_input)
          && activity?.modelGrant?.sha256 !== modelGrantDigest(source,lease.stage.id,lease.run.input,lease.context))
        throw new Error("Не подтверждена передача данных этапа внешней модели");
    }
    const approval = c.local ? null : String(active.targets_json);
    if (c.provider === "a2a" && (!peerRevision || guard && peerRevision !== guard.peerRevision))
      throw new Error("Подключение A2A изменилось");
    if (guard && (guard.approval !== approval || guard.context !== active.context_sha256
        || guard.amount !== Number(active.charged_micros))) throw new Error("Нет действующего резерва на этот вызов");
    if (!(Date.parse(String(active.lease_expires_at)) > Date.now())) throw new Error("Запуск больше не активен");
    return { approval, peerRevision };
  }
  private reserve(project: string, lease: LeasePayload, c: Connection, messages: PreparedMessage[], budget?: GenerationBudget) {
    const reservation = modelReservation(c, budget);
    return this.store.modelCostWrite(()=>{
      const amount = reservation.reservedMicros;
      const limits = amount ? this.db.prepare("SELECT * FROM model_budgets WHERE project_id=?" +
        (this.db.dialect==="postgresql" ? " FOR UPDATE" : "")).get(project) : null;
      // Recheck the pinned connection and lease after waiting for the budget.
      const authority = this.authorize(project,lease,c);
      const context = contextSha256(messages);
      if (amount) {
        if (!limits || !fitsModelBudget(this.db,project,c.id,lease.run.id,amount,
          Number(limits.budget_micros),c.budgetMicros,Number(limits.run_micros)))
          throw new ModelBudgetError();
      }
      this.db.prepare(`INSERT INTO model_calls(id,project_id,connection_id,revision,run_id,stage_id,context_sha256,status,charged_micros,details_json,created_at)
        VALUES(?,?,?,?,?,?,?,'reserved',?,?,?)`).run(lease.leaseId,project,c.id,c.revision,lease.run.id,lease.stage.id,
          context,amount,JSON.stringify({ budget, reservation, answerFormat:c.answerFormat }),new Date().toISOString());
      return { reservation, guard: { ...authority, context, amount } };
    });
  }
  private reserveDraft(project: string, lease: LeasePayload, c: Connection, reservation: ModelReservation, register: () => string) {
    return this.store.atomic(() => {
      const requestId = register();
      const details = { reservation, model:c.model, provider:c.provider, skillId:c.provider === "a2a" ? c.skillId : undefined, requestId };
      const changed = this.db.prepare(`UPDATE model_calls SET details_json=?
        WHERE id=? AND project_id=? AND run_id=? AND stage_id=? AND connection_id=? AND revision=? AND status='reserved'`)
        .run(JSON.stringify(details),lease.leaseId,project,lease.run.id,lease.stage.id,c.id,c.revision);
      if (Number(changed.changes) !== 1) throw new Error("Нет резерва для отправки черновика A2A");
      return requestId;
    });
  }
  private settle(project: string, lease: LeasePayload, c: Connection, budget: GenerationBudget | undefined,
    reservation: ModelReservation, receipt: ModelReceipt | undefined, outcome: "completed" | "failed" | "blocked",
    failure?: unknown, route?:unknown) {
    const known = outcome === "blocked" ? 0 : modelCharge(reservation, receipt);
    const status = outcome === "blocked" ? "blocked"
      : outcome === "failed" ? known === null || !receipt ? "failed_unknown" : "failed_settled"
      : known === null ? "unknown" : "settled";
    const details = { model: c.model, provider: c.provider, skillId:c.provider==="a2a" ? c.skillId : undefined,
      actualModel: receipt?.model, actualProvider: receipt?.provider, requestId: receipt?.requestId,
      execution:outcome==="completed" ? modelRequestProfile(c.provider,c.local,route) : undefined,
      serverTools: receipt?.serverTools, answerFormat:c.answerFormat,
      providerFailure:failure instanceof ModelProviderError ? failure.diagnostic : undefined,
      inputTokens:receipt?.inputTokens, outputTokens:receipt?.outputTokens, totalTokens: receipt?.totalTokens,
      budget, reservation, contextLimit: failure instanceof ModelContextError ? failure.limit : undefined };
    this.db.prepare(`UPDATE model_calls SET status=?,charged_micros=?,details_json=?
      WHERE project_id=? AND id=? AND run_id=? AND stage_id=? AND connection_id=? AND revision=? AND status='reserved'`)
      .run(status,known ?? reservation.reservedMicros,JSON.stringify(details),project,lease.leaseId,
        lease.run.id,lease.stage.id,c.id,c.revision);
  }
  async execute(lease: LeasePayload, signal: AbortSignal) {
    // Older coordinators could already have queued a structured node, including
    // a standalone node test. Check its pinned configuration before any reservation.
    const row = this.db.prepare(`SELECT r.project_id, s.activity_json, s.agent_snapshot_json, s.process_node_id, pi.graph_json
      FROM runs r JOIN stages s ON s.run_id = r.id LEFT JOIN process_instances pi ON pi.run_id = r.id
      WHERE r.id = ? AND s.id = ? AND s.lease_id = ?`).get(lease.run.id, lease.stage.id, lease.leaseId);
    if (!row) throw new Error("Запуск больше не активен");
    const activity = JSON.parse(String(row.activity_json ?? "{}"));
    const graph = row.graph_json ? JSON.parse(String(row.graph_json)) as ProcessGraph : undefined;
    if (activity?.businessOutputContract || graph?.nodes.some(node => node.id === row.process_node_id && node.config.outputContract)) {
      throw new Error(SERVER_REPORT_CONSTRAINT);
    }
    const project = String(row.project_id);
    const c = this.resolve(project,lease.agent.model!);
    const source = JSON.parse(String(row.agent_snapshot_json ?? "{}"))?.source;
    const evaluation = source === "evaluation" || source === "model_judge" || lease.agent.id === "__agat_eval_judge__";
    if (evaluation && !c.local) throw new Error("Для оценки нужна локальная модель");
    if (pinned(c)!==lease.agent.model || lease.agent.runtime!=="single" || lease.knowledge.groups.length || lease.mcpTools.length || lease.dataPolicy)
      throw new Error("Серверная модель поддерживает только закреплённый текстовый шаг без RAG и инструментов");
    const messages=agentMessages(c.local,lease.agent.systemPrompt,lease.run.input,lease.context,lease.knowledge);
    const key = this.keyFor(project,c);
    if (key && messages.some(m=>m.content.includes(key))) throw new Error("Контекст содержит ключ подключения");
    // Only a model identifier is used in the catalog path. Never take a
    // capability snapshot from a client, another run or a previous attempt.
    const format=c.answerFormat;
    if (c.provider==="openrouter" && format) openRouterPriceLimit(c);
    const output=c.provider==="openrouter" && format
      ? await this.readCatalog(project,c,{catalog:"endpoints"},data=>({
          format, expires:performance.now()+15000, routes:openRouterEndpoints(c,data),
        }),{lease,signal})
      : undefined;
    const checkRoutes=()=>{
      if (output && performance.now()>=output.expires) {
        throw new Error("Таймаут проверки маршрутов. Сведения устарели до отправки запроса");
      }
    };
    checkRoutes();
    const generation = c.provider === "a2a" ? null : prepareGeneration(c, messages,output);
    const draft = c.provider === "a2a" ? prepareA2ADraft(c.skillId, messages) : null;
    const { reservation, guard } = this.reserve(project,lease,c,messages,generation?.budget);
    let sent = false;
    let receipt: ModelReceipt | undefined;
    try {
      const beforeSend = () => {
        this.store.enforceRunIdentities();
        this.authorize(project,lease,c,guard);
        signal.throwIfAborted();
      };
      const handoff = (start: () => void) => {
        this.store.withModelHttp(project,c,lease,()=>{
          // A waiter may have lost its lease, approval or priced reservation.
          this.authorize(project,lease,c,guard);
          signal.throwIfAborted();
          checkRoutes();
          start();
        });
      };
      const sending = () => { sent = true; };
      const capture = (usage: ModelReceipt) => {
        if (key && JSON.stringify(usage).includes(key)) {
          if (usage.serverTools) receipt={serverTools:"unverified"};
          throw new Error("Провайдер вернул ключ в ответе");
        }
        receipt = usage;
      };
      const answer = c.provider === "a2a"
        ? await dispatchA2A(this.store,project,c,lease,draft!,beforeSend,signal,this.a2aPolicy!,register => {
            const requestId = this.reserveDraft(project,lease,c,reservation,register);
            receipt = { provider:"a2a", requestId };
            return requestId;
          },sending,handoff)
        : generation!.parse(await providerRequest(c,key,generation!.body,beforeSend,signal,capture,handoff,sending),capture);
      if (generation) checkGenerationUsage(generation.budget, answer);
      if (key && JSON.stringify(answer).includes(key)) throw new Error("Провайдер вернул ключ в ответе");
      // A provider may omit the label. An explicit contradiction must fail
      // both the evaluation and its receipt before either records success.
      if (evaluation && (answer.invalidModelLabel || (answer.model !== undefined && answer.model !== c.model))) {
        throw new Error("Провайдер не подтвердил модель эксперимента");
      }
      this.settle(project,lease,c,generation?.budget,reservation,answer,"completed",undefined,generation?.route);
      return { answer, c, evaluation };
    } catch(error) {
      // Once sent, a missing, ambiguous or rejected draft requires manual
      // reconciliation. Never pass peer content to the operator as an error.
      const failure = c.provider === "a2a" && sent ? new ModelContextError("a2a_output") : error;
      this.settle(project,lease,c,generation?.budget,reservation,receipt,sent ? "failed" : "blocked",failure);
      throw failure;
    }
  }
}
