import { mcpStatus as statusCopy } from "../lib/connectionLabels";
import { annotationRisk, readAnnotations, readSchema, sandboxJson, setAnnotationRisk } from "../lib/mcpToolDefinition";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { checkedPermission, type TransferPermission } from "../lib/modelTransfer";
import { subscribeLocalSession } from "../lib/auth";
import { TransferPermissionButton } from "./ModelTransferPermission";

import { api, ApiError } from "../lib/api";
import type {
  CredentialSummary,
  McpOverview,
  McpPolicyDocument,
  McpPolicyPreview,
  McpServer,
  McpToolPolicy,
  SaveMcpServerRequest,
} from "../types";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";
import { useRecoveryTarget, useRecoveryFocus } from "../hooks/useRecoveryTarget";

const emptyServer: SaveMcpServerRequest = {
  name: "",
  namespace: "",
  transport: "http",
  endpoint: "https://",
  credentialId: null,
  enabled: true,
  trustAnnotations: false,
  allowInsecureHttp: false,
  defaultPolicy: "deny",
  catalogTtlSeconds: 300,
};
const MAX_WASM_UPLOAD_BYTES = 512 * 1024;

const riskCopy = {
  read: "Чтение",
  write: "Запись",
  destructive: "Опасный",
  unknown: "Неизвестно",
};

const policyCopy = {
  allow: "Разрешить",
  approval: "Подтверждение",
  deny: "Запретить",
};

function toolDecision(tool: McpServer["tools"][number]) {
  if (tool.policy === "deny") return "запрещено";
  if (tool.policy === "allow") return "разрешено";
  if (tool.requiredApprovals === 1) return "1 согласование";
  if (tool.requiredApprovals === 2) return "2 согласования";
  return "нужно согласование";
}

function emptySandbox(transport: SaveMcpServerRequest["transport"]): NonNullable<SaveMcpServerRequest["sandbox"]> {
  return {
    tool: { name: "", description: "", inputSchema: { type: "object", properties: {} }, annotations: {} },
    command: transport === "container" ? ["/opt/tool", "run"] : [],
    timeoutSeconds: 30,
    cpuMillis: 500,
    memoryMiB: 128,
    egress: [],
  };
}

function serverForm(server: McpServer | null): SaveMcpServerRequest {
  return server ? {
    expectedSettingsRevision: server.settingsRevision,
    name: server.name,
    namespace: server.namespace,
    transport: server.transport,
    endpoint: server.transport === "http" ? server.endpoint : "https://",
    sandbox: server.transport === "http" ? undefined
      : server.sandbox?.tool ? { ...server.sandbox } : emptySandbox(server.transport),
    credentialId: server.credentialId,
    enabled: server.enabled,
    trustAnnotations: server.transport === "http" && server.trustAnnotations,
    allowInsecureHttp: server.transport === "http" && server.allowInsecureHttp,
    defaultPolicy: server.defaultPolicy,
    catalogTtlSeconds: server.catalogTtlSeconds,
  } : emptyServer;
}

function definitionFields(tool?: NonNullable<SaveMcpServerRequest["sandbox"]>["tool"]) {
  return {
    input: JSON.stringify(tool ? tool.inputSchema : { type: "object", properties: {} }, null, 2) ?? "",
    output: tool?.outputSchema == null ? "" : JSON.stringify(tool.outputSchema, null, 2),
    annotations: tool?.annotations == null ? "" : JSON.stringify(tool.annotations, null, 2),
  };
}

function fileBase64(file: File): Promise<string> {
  if (file.size < 8 || file.size > MAX_WASM_UPLOAD_BYTES) {
    return Promise.reject(new Error("WASI module должен иметь размер от 8 байт до 512 KiB"));
  }
  return file.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 32_768) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
    }
    return btoa(binary);
  });
}

function displayEndpoint(value: string): string {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname}`;
  } catch {
    return value;
  }
}

function shortDate(value: string | null): string {
  if (!value) return "ещё не синхронизирован";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

interface McpServerDialogProps {
  open: boolean;
  server: McpServer | null;
  credentials: CredentialSummary[];
  busy: boolean;
  error: string | null;
  canManageSandbox: boolean;
  httpAllowed?: boolean;
  stalePermission: boolean;
  onClose: () => void;
  onSubmit: (payload: SaveMcpServerRequest) => void;
}

function McpServerDialog({ open, server, credentials, busy, error, canManageSandbox, httpAllowed,
  stalePermission, onClose, onSubmit }: McpServerDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [form, setForm] = useState<SaveMcpServerRequest>(emptyServer);
  const credentialDrafts = useRef<Partial<Record<SaveMcpServerRequest["transport"], string | null>>>({});
  const [definition, setDefinition] = useState(() => definitionFields());
  const risk = useMemo(() => annotationRisk(definition.annotations), [definition.annotations]);
  const [commandText, setCommandText] = useState('["/opt/tool","run"]');
  const [egressText, setEgressText] = useState("[]");
  const [moduleName, setModuleName] = useState("");
  const moduleInput = useRef<HTMLInputElement>(null);
  const moduleRead = useRef(0);
  const [readingModule, setReadingModule] = useState(false);
  const [moduleError, setModuleError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      const next = serverForm(server);
      credentialDrafts.current = {};
      moduleRead.current++;
      if (moduleInput.current) moduleInput.current.value = "";
      setReadingModule(false);
      setModuleError(null);
      setForm(next);
      setDefinition(definitionFields(next.sandbox?.tool));
      setCommandText(JSON.stringify(next.transport === "container" ? next.sandbox?.command ?? [] : ["/opt/tool", "run"], null, 2));
      setEgressText(JSON.stringify(next.sandbox?.egress ?? [], null, 2));
      setModuleName(next.sandbox?.moduleSha256 ? `Сохранён · ${next.sandbox.moduleSha256.slice(0, 16)}` : "");
      setValidationError(null);
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [open, server]);

  const trustAnnotations = form.transport === "http" ? form.trustAnnotations
    : server && server.transport !== "http" ? server.trustAnnotations : true;
  const missingVersion = !!server && !/^[0-9a-f]{64}$/.test(server.settingsRevision ?? "");
  const blocked = missingVersion || (form.transport === "http" && form.enabled && stalePermission)
    || (form.transport === "wasi" && (readingModule || !!moduleError));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked || busy) return;
    try {
      const payload: SaveMcpServerRequest = {
        ...form,
        name: form.name.trim(),
        namespace: form.namespace.trim().toLowerCase(),
        endpoint: form.transport === "http" ? form.endpoint?.trim() : undefined,
        trustAnnotations,
        allowInsecureHttp: form.transport === "http" && form.allowInsecureHttp,
        sandbox: undefined,
      };
      if (form.transport !== "http") {
        if ((form.sandbox?.tool.description?.length ?? 0) > 8_000) {
          throw new Error("Описание длиннее 8000 единиц UTF-16. Сократите его, сохранив ограничения инструмента.");
        }
        if (server?.requiresToolReview && !form.confirmToolDefinition) {
          throw new Error("Сверьте описание, обе схемы и аннотации с исходным определением инструмента.");
        }
        const inputSchema = readSchema(definition.input, "input");
        const outputSchema = definition.output.trim() ? readSchema(definition.output, "output") : null;
        const annotations = readAnnotations(definition.annotations);
        const command = form.transport === "container" ? sandboxJson(commandText, "Команда") : [];
        const egress = form.transport === "container" ? sandboxJson(egressText, "Сетевой доступ") : [];
        if (!Array.isArray(command) || !command.every((part) => typeof part === "string") || !Array.isArray(egress)) {
          throw new Error("Command должен быть массивом строк, egress — JSON-массивом");
        }
        payload.sandbox = {
          ...form.sandbox!,
          image: form.transport === "container" ? form.sandbox?.image : undefined,
          moduleBase64: form.transport === "wasi" ? form.sandbox?.moduleBase64 : undefined,
          moduleSha256: form.transport === "wasi" ? form.sandbox?.moduleSha256 : undefined,
          tool: { ...form.sandbox!.tool, inputSchema, outputSchema, annotations },
          command: command.map(String),
          egress: egress as Array<{ ip: string; port: number }>,
        };
      }
      setValidationError(null);
      onSubmit(payload);
    } catch (submitError) {
      setValidationError(submitError instanceof Error ? submitError.message : "Некорректная sandbox-конфигурация");
    }
  }

  function updateDefinition(field: keyof typeof definition, text: string) {
    setDefinition(current => ({ ...current, [field]: text }));
    setValidationError(null);
    setForm(current => ({ ...current, confirmToolDefinition: false }));
  }

  function selectTransport(transport: SaveMcpServerRequest["transport"]) {
    credentialDrafts.current[form.transport] = form.credentialId ?? null;
    const credentialId = credentialDrafts.current[transport] ?? null;
    setValidationError(null);
    setForm((current) => ({
      ...current,
      confirmToolDefinition: false,
      transport,
      credentialId,
      sandbox: current.sandbox ?? emptySandbox(transport),
    }));
  }

  function updateSandbox(patch: Partial<NonNullable<SaveMcpServerRequest["sandbox"]>>) {
    setForm((current) => ({ ...current, sandbox: { ...current.sandbox!, ...patch } }));
  }

  async function readModule(file?: File) {
    if (!file) return;
    const read = ++moduleRead.current;
    setValidationError(null);
    setModuleError(null);
    setReadingModule(true);
    try {
      const moduleBase64 = await fileBase64(file);
      if (read !== moduleRead.current) return;
      updateSandbox({ moduleBase64 });
      setModuleName(file.name);
    } catch (error) {
      if (read === moduleRead.current) {
        setModuleError(error instanceof Error ? error.message : "Не удалось прочитать WASI module");
      }
    } finally {
      if (read === moduleRead.current) setReadingModule(false);
    }
  }

  function updateSandboxTool(patch: Partial<NonNullable<SaveMcpServerRequest["sandbox"]>["tool"]>) {
    setForm((current) => ({
      ...current,
      confirmToolDefinition: false,
      sandbox: { ...current.sandbox!, tool: { ...current.sandbox!.tool, ...patch } },
    }));
  }

  return (
    <dialog className="run-dialog mcp-dialog" ref={dialogRef} aria-labelledby="mcp-dialog-title" onCancel={onClose} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-head">
          <div>
            <h2 id="mcp-dialog-title">{server ? "Настройка MCP-сервера" : "Новый MCP-сервер"}</h2>
            <p>Streamable HTTP, WASI или digest-pinned OCI · единый policy boundary</p>
          </div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Закрыть"><Icon name="close" /></button>
        </div>
        <div className="mcp-dialog__grid">
          <label className="field">
            <span>Название</span>
            <input required maxLength={100} autoFocus value={form.name} placeholder="Внутренний CRM" onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} />
          </label>
          <label className="field">
            <span>Namespace</span>
            <input required maxLength={24} pattern="[a-z][a-z0-9_]{0,23}" value={form.namespace} placeholder="crm" onChange={(event) => setForm((current) => ({ ...current, namespace: event.target.value }))} />
            <small className="field-hint">Префикс защищает имена tools от коллизий.</small>
          </label>
        </div>
        <label className="field">
          <span>Transport</span>
          <select value={form.transport} disabled={Boolean(server && server.transport !== "http" && !canManageSandbox)} onChange={(event) => selectTransport(event.target.value as SaveMcpServerRequest["transport"])}>
            <option value="http">Streamable HTTP</option>
            {canManageSandbox ? <option value="wasi">WASM / WASI Preview 1</option> : null}
            {canManageSandbox ? <option value="container">OCI container by digest</option> : null}
          </select>
          <small className="field-hint">WASI и OCI profiles доступны только admin и всегда проходят MCP approvals.</small>
        </label>
        {form.transport === "http" ? (
          <label className="field">
            <span>Streamable HTTP endpoint</span>
            <input required type="url" maxLength={2_000} value={form.endpoint ?? ""} placeholder="https://mcp.example.com/mcp" onChange={(event) => setForm((current) => ({ ...current, endpoint: event.target.value }))} />
          </label>
        ) : (
          <section className="mcp-sandbox-form" aria-label="Профиль изолированного tool">
            <div className="mcp-dialog__grid">
              <label className="field"><span>Tool name</span><input required maxLength={128} pattern="[A-Za-z0-9][A-Za-z0-9_-]*" value={form.sandbox?.tool.name ?? ""} placeholder="render_report" onChange={(event) => updateSandboxTool({ name: event.target.value })} /></label>
              <label className="field">
                <span>Заголовок инструмента</span>
                <input value={form.sandbox?.tool.title ?? ""} maxLength={200} placeholder="Необязательно"
                  onChange={event => updateSandboxTool({ title: event.target.value || null })} />
              </label>
            </div>
            <label className="field">
              <span>Описание</span>
              <textarea rows={3} value={form.sandbox?.tool.description ?? ""}
                aria-invalid={(form.sandbox?.tool.description?.length ?? 0) > 8_000}
                onChange={(event) => updateSandboxTool({ description: event.target.value })} />
              <small>{form.sandbox?.tool.description?.length ?? 0} из 8000 единиц UTF-16</small>
            </label>
            <div className="mcp-dialog__grid">
              <label className="field">
                <span>Входная схема · JSON</span>
                <textarea className="mcp-sandbox-form__json" required rows={6} spellCheck={false} value={definition.input}
                  onChange={event => updateDefinition("input", event.target.value)} />
                <small className="field-hint">Для поля type укажите object.</small>
              </label>
              <label className="field">
                <span>Выходная схема · JSON</span>
                <textarea className="mcp-sandbox-form__json" rows={6} spellCheck={false} value={definition.output}
                  placeholder="Без выходной схемы" onChange={event => updateDefinition("output", event.target.value)} />
                <small className="field-hint">Очистите поле, чтобы убрать схему.</small>
              </label>
            </div>
            <div className="mcp-dialog__grid">
              <label className="field">
                <span>Аннотации · JSON</span>
                <textarea className="mcp-sandbox-form__json" rows={5} spellCheck={false} value={definition.annotations}
                  aria-invalid={risk === "invalid"} placeholder="Без аннотаций"
                  onChange={event => updateDefinition("annotations", event.target.value)} />
              </label>
              <label className="field">
                <span>Риск по аннотациям</span>
                <select value={risk} disabled={risk === "invalid"}
                  onChange={event => updateDefinition("annotations",
                    setAnnotationRisk(definition.annotations, event.target.value as keyof typeof riskCopy))}>
                  {risk === "invalid" && <option value="invalid">Проверьте аннотации</option>}
                  <option value="read">Только чтение</option>
                  <option value="write">Идемпотентная запись</option>
                  <option value="destructive">Опасное действие</option>
                  <option value="unknown">Неизвестно</option>
                </select>
                <small className="field-hint">{risk === "invalid"
                  ? "Исправьте JSON аннотаций, чтобы выбрать риск."
                  : "Выбор меняет признаки риска в JSON. Остальные поля сохранятся."}</small>
              </label>
            </div>
            {server?.requiresToolReview ? (
              <div className="mcp-review-definition">
                <p>До проверки инструмент недоступен. Сравните описание, схемы и аннотации с исходным определением. Исправьте неполные или неверные поля.</p>
                <label>
                  <input type="checkbox" checked={!!form.confirmToolDefinition} onChange={(event) =>
                    setForm({ ...form, confirmToolDefinition: event.target.checked })} />
                  Описание, схемы и аннотации сверены с оригиналом
                </label>
              </div>
            ) : null}
            {form.transport === "wasi" ? (
              <label className="field">
                <span>WASI module</span>
                <input ref={moduleInput} required={!form.sandbox?.moduleSha256 && !form.sandbox?.moduleBase64}
                  type="file" accept=".wasm,application/wasm" onChange={event => readModule(event.target.files?.[0])} />
                {moduleError ? <small className="form-error" role="alert">{moduleError}</small>
                  : <small className="field-hint">{readingModule ? "Читаем модуль…" : moduleName || "До 512 KiB. Доступ к файлам и сети отключён."}</small>}
              </label>
            ) : (
              <>
                <label className="field"><span>OCI image digest</span><input required maxLength={512} value={form.sandbox?.image ?? ""} placeholder={`registry.example/tool@sha256:${"a".repeat(64)}`} onChange={(event) => updateSandbox({ image: event.target.value })} /></label>
                <div className="mcp-dialog__grid">
                  <label className="field"><span>Exec command · JSON array</span><textarea className="mcp-sandbox-form__json" spellCheck={false} value={commandText} onChange={(event) => setCommandText(event.target.value)} /></label>
                  <label className="field"><span>Egress · exact IP/port JSON</span><textarea className="mcp-sandbox-form__json" spellCheck={false} value={egressText} onChange={(event) => setEgressText(event.target.value)} /></label>
                </div>
              </>
            )}
            <div className="mcp-dialog__grid mcp-sandbox-form__limits">
              <label className="field"><span>Timeout, сек.</span><input type="number" min={1} max={120} value={form.sandbox?.timeoutSeconds ?? 30} onChange={(event) => updateSandbox({ timeoutSeconds: Number(event.target.value) })} /></label>
              <label className="field"><span>CPU, millicores</span><input type="number" min={25} max={4_000} value={form.sandbox?.cpuMillis ?? 500} onChange={(event) => updateSandbox({ cpuMillis: Number(event.target.value) })} /></label>
              <label className="field"><span>Memory, MiB</span><input type="number" min={32} max={2_048} value={form.sandbox?.memoryMiB ?? 128} onChange={(event) => updateSandbox({ memoryMiB: Number(event.target.value) })} /></label>
            </div>
          </section>
        )}
        <div className="mcp-dialog__grid">
          <label className="field">
            <span>Credentials</span>
            <select value={form.credentialId ?? ""} onChange={(event) => setForm((current) => ({ ...current, credentialId: event.target.value || null }))}>
              <option value="">Без credentials</option>
              {credentials.filter((credential) => (form.transport === "http" || credential.scope.kind === "mcp") && (credential.scope.kind === "project" || credential.scope.serverNamespaces.includes(form.namespace))).map((credential) => <option value={credential.id} key={credential.id}>{credential.name} · {credential.type} · {credential.scope.kind}</option>)}
            </select>
          </label>
          <label className="field">
            <span>Policy по умолчанию</span>
            <select value={form.defaultPolicy} onChange={(event) => setForm((current) => ({ ...current, defaultPolicy: event.target.value as SaveMcpServerRequest["defaultPolicy"] }))}>
              <option value="deny">Deny · ничего не выдавать</option>
              <option value="approval">Approval · решение оператора</option>
              <option value="auto">Auto · только доверенное чтение</option>
            </select>
          </label>
        </div>
        {form.transport === "http" ? <label className="field">
          <span>TTL каталога, секунд</span>
          <input type="number" min={30} max={86_400} value={form.catalogTtlSeconds} onChange={(event) => setForm((current) => ({ ...current, catalogTtlSeconds: Number(event.target.value) }))} />
        </label> : null}
        <div className="mcp-dialog__checks">
          <label><input type="checkbox" checked={form.enabled} onChange={(event) => setForm((current) => ({ ...current, enabled: event.target.checked }))} /><span><strong>Сервер включён</strong><small>{server?.managedStdio && form.transport === "container"
            ? "После отключения администратору нужно повторно проверить STDIO. Старые разрешения перестанут действовать."
            : "Инструменты доступны агентам согласно правилам проекта."}</small></span></label>
          <label><input type="checkbox" checked={trustAnnotations} disabled={form.transport !== "http"} onChange={(event) => setForm((current) => ({ ...current, trustAnnotations: event.target.checked }))} /><span><strong>Доверять annotations</strong><small>{form.transport === "http" ? "Разрешает risk-классификацию сервера" : trustAnnotations ? "Аннотации сверяет администратор" : "Шлюз считает риск неизвестным"}</small></span></label>
          {form.transport === "http" ? <label><input type="checkbox" checked={form.allowInsecureHttp} onChange={(event) => setForm((current) => ({ ...current, allowInsecureHttp: event.target.checked }))} /><span><strong>Разрешить HTTP</strong><small>Только для контролируемой локальной сети</small></span></label> : <label><input type="checkbox" checked readOnly /><span><strong>Read-only root</strong><small>Non-root, seccomp и drop ALL capabilities</small></span></label>}
        </div>
        {trustAnnotations ? <p className="mcp-trust-warning"><Icon name="warning" size={17} /> {form.transport === "http" ? "Аннотации задаёт MCP-сервер. Включайте доверие только после проверки владельца и транспорта." : "Изменение определения инструмента меняет хеш профиля и требует нового согласования."}</p> : null}
        {missingVersion ? <p className="form-error" role="alert">Не удалось подтвердить версию настроек сервера. Обновите страницу.</p>
          : form.transport === "http" && form.enabled && <p className="mcp-trust-warning" role="status">
          {blocked ? "Разрешение изменилось или не подтверждено. Откройте форму заново или выключите сервер."
            : !httpAllowed ? "Сохранится только настройка. После разрешения доступа Агат сможет автоматически запросить каталог."
            : "Агат сможет запросить каталог по указанному адресу с выбранными реквизитами."}
        </p>}
        {validationError || error ? <p className="form-error" role="alert">{validationError || error}</p> : null}
        <div className="dialog-actions">
          <button className="button button--secondary" type="button" onClick={onClose}>Отмена</button>
          <button className="button button--primary" type="submit" disabled={busy || blocked}><Icon name={server ? "check" : "plus"} size={17} />{busy ? "Сохраняем…" : "Сохранить"}</button>
        </div>
      </form>
    </dialog>
  );
}

interface McpPageProps {
  projectId: string;
  canReadConnections: boolean;
  canManageConnections: boolean;
  mcp: McpOverview;
  credentials: CredentialSummary[];
  onChanged: () => Promise<void>;
  onManageCredentials?: () => void;
  createRequest: boolean;
  onCreateHandled: () => void;
  canPreviewPolicy: boolean;
  canManageMcp: boolean;
  canManageSandbox: boolean;
  canEmergencyDeny: boolean;
}

function McpStartLimit({server}: {server: McpServer}) {
  const limit = server.connector?.rateLimit;
  if (limit?.scope !== "project-server" || limit.windowSeconds !== 60 || !Number.isSafeInteger(limit.starts)
      || limit.starts < 1 || limit.starts > 2_147_483_647) return null;
  return (
    <p className="mcp-server__limit">
      <strong>Лимит запусков за 60 с — <span>{limit.starts.toLocaleString("ru-RU")}</span></strong>
      <span>Общий для всех инструментов этого сервера в проекте</span>
    </p>
  );
}

export function McpPage(props: McpPageProps) {
  const [previousSession,setPreviousSession] = useState<McpOverview>();
  useLayoutEffect(() => subscribeLocalSession(() => setPreviousSession(props.mcp)),[props.mcp]);
  if (props.mcp === previousSession || (props.mcp.httpAccess && props.mcp.httpAccess.projectId !== props.projectId)) {
    return <main className="main-column section-page mcp-page" id="tools">
      <p role="alert">Не удалось подтвердить проект. Обновите страницу.</p>
    </main>;
  }
  return <McpProject {...props}/>;
}

function permissionOf(access: McpOverview["httpAccess"]) {
  if (!access) return;
  try { return checkedPermission({enabled:access.enabled,revision:access.revision,configurable:true}); }
  catch { return undefined; }
}

function McpProject({ mcp, credentials, onChanged, onManageCredentials, createRequest, onCreateHandled,
  canReadConnections, canManageConnections, canManageMcp, canManageSandbox, canPreviewPolicy, canEmergencyDeny }: McpPageProps) {
  const overview = permissionOf(mcp.httpAccess);
  const [access,setAccess] = useState<{minimum:number; enabled?:boolean}>(
    () => ({minimum:overview?.revision ?? 0,enabled:overview?.enabled}));
  const observe = useCallback((policy: TransferPermission | undefined, minimum: number) => {
    setAccess(previous => {
      const floor = Math.max(previous.minimum,minimum);
      if (policy && policy.revision < floor) return previous;
      if (previous.minimum === floor && previous.enabled === policy?.enabled) return previous;
      return {minimum:floor,enabled:policy?.enabled};
    });
  },[]);
  useLayoutEffect(() => {
    const policy = permissionOf(mcp.httpAccess);
    observe(policy,policy?.revision ?? 0);
  },[mcp.httpAccess,observe]);
  const revision = overview && overview.revision === access.minimum && overview.enabled === access.enabled
    ? overview.revision : undefined;
  const httpAllowed = revision === undefined ? undefined : access.enabled;
  const [formRevision,setFormRevision] = useState<number>();
  const recovery = useRecoveryTarget();
  const recoveryTool = recovery.get("tool");
  const recoveryCredential = recovery.get("credentials");
  const recoveryToolMissing = recoveryTool && !mcp.servers.some((server) => server.tools.some((tool) => tool.publicName === recoveryTool));
  const recoveryServer = mcp.servers.find(server => server.id === recovery.get("serverId"));
  const recoverySource = recoveryServer ?? mcp.servers.find(server => server.tools.some(tool => tool.publicName === recoveryTool));
  const focus = recoveryTool && recoverySource?.tools.some(tool => tool.publicName === recoveryTool) ? `mcp-tool-${recoverySource.id}-${recoveryTool}`
    : recoveryServer ? `mcp-server-${recoveryServer.id}` : recoveryToolMissing ? "mcp-missing-tool" : null;
  useRecoveryFocus(focus, mcp.servers);
  useEffect(() => { if (recoveryCredential) onManageCredentials?.(); }, [recoveryCredential]);
  const requestAction = useActionDialog();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<McpServer | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<{ id: string; updatedAt?: string; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [policyText, setPolicyText] = useState(() => JSON.stringify(mcp.policy.document, null, 2));
  const [policyPreview, setPolicyPreview] = useState<McpPolicyPreview | null>(null);
  const [previewSource, setPreviewSource] = useState("");


  useEffect(() => {
    setPolicyText(JSON.stringify(mcp.policy.document, null, 2));
    setPolicyPreview(null);
    setPreviewSource("");
  }, [mcp.policy.sha256]);

  const openEditor = useCallback((server: McpServer | null) => {
    setFormRevision(revision);
    setEditing(server);
    setError(null);
    setDialogOpen(true);
  },[revision]);
  useEffect(() => {
    if (!createRequest) return;
    onCreateHandled();
    if (canManageMcp && mcp.enabled) openEditor(null);
  }, [canManageMcp,createRequest,onCreateHandled,openEditor,mcp.enabled]);

  async function run(key: string, action: () => Promise<unknown>) {
    setBusyKey(key);
    setSyncError(null);
    setError(null);
    try {
      await action();
      await onChanged();
    } catch (requestError) {
      // A failed sync updates the server state. A stale edit should keep its
      // local form but show current settings when the operator reopens it.
      if (key.startsWith("sync:") || key === "save" || key === "emergency-deny") await onChanged().catch(() => undefined);
      const message = (requestError instanceof Error && requestError.message) || "Операция MCP завершилась ошибкой";
      if (key === "emergency-deny" && !(requestError instanceof ApiError)) {
        setError("Подтверждение команды не получено. Проверьте состояние запрета перед новой командой.");
      } else if (key === "emergency-deny" && requestError instanceof ApiError && requestError.status === 404) {
        setError("Команда недоступна. Обновите все координаторы и проверьте текущее состояние запрета.");
      } else if (key.startsWith("sync:") && requestError instanceof ApiError && [403,409].includes(requestError.status)) {
        setError("Синхронизация отклонена. Проверьте адрес сервера и разрешения проекта.");
      } else if (key.startsWith("sync:")) {
        const id = key.slice(5);
        setSyncError({ id, updatedAt: mcp.servers.find(server => server.id === id)?.updatedAt, message });
      } else setError(message);
      throw requestError;
    } finally {
      setBusyKey(null);
    }
  }

  async function save(payload: SaveMcpServerRequest) {
    try {
      if (payload.transport === "http" && payload.enabled) {
        if (formRevision === undefined || revision !== formRevision) return;
        payload = {...payload,expectedPolicyRevision:formRevision};
      }
      await run("save", () => editing ? api.updateMcpServer(editing.id, payload) : api.createMcpServer(payload));
      setDialogOpen(false);
      setEditing(null);
    } catch {
      // Error remains visible in the dialog.
    }
  }

  async function remove(server: McpServer) {
    const decision = await requestAction({
      title: "Удалить MCP-сервер?",
      description: "Агенты больше не смогут вызывать инструменты сервера. Завершите активные вызовы и согласования перед удалением.",
      subject: server.name,
      subjectLabel: "MCP-сервер",
      impact: "Если уже были вызовы, сервер отключится. Настройки и история сохранятся. Сервер без вызовов будет удалён вместе с каталогом и правилами.",
      recovery: server.managedStdio
        ? "После включения администратору нужно повторно проверить STDIO. Удалённый сервер придётся настроить заново."
        : "Отключённый сервер можно включить снова. Удалённый придётся настроить заново.",
      confirmLabel: "Удалить сервер",
      tone: "danger",
    });
    if (!decision.confirmed) return;
    try {
      await run(`delete:${server.id}`, () => api.deleteMcpServer(server.id, server.removalRevision));
    } catch {
      // Page-level error is already set.
    }
  }

  function parsedPolicy(): McpPolicyDocument {
    const parsed = JSON.parse(policyText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Policy должна быть JSON-объектом");
    return parsed as McpPolicyDocument;
  }

  async function previewPolicy() {
    try {
      const source = policyText;
      const preview = await api.previewMcpPolicy(parsedPolicy());
      setPolicyPreview(preview);
      setPreviewSource(source);
      setError(null);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось проверить MCP policy");
    }
  }

  async function activatePolicy() {
    if (!policyPreview || previewSource !== policyText) {
      setError("Policy изменилась после preview. Выполните preview повторно.");
      return;
    }
    try {
      await run("policy:activate", () => api.activateMcpPolicy(parsedPolicy(), policyPreview.baseSha256));
      setPolicyPreview(null);
    } catch {
      // Page-level error is already set.
    }
  }

  const emergency = mcp.policy.emergencyDeny;
  const emergencyRevision = typeof emergency.revision === "string" && /^[a-f0-9]{64}$/.test(emergency.revision)
    ? emergency.revision : undefined;
  const releaseUnavailable = emergency.enabled && !emergencyRevision;

  async function toggleEmergencyDeny() {
    if (!canEmergencyDeny || releaseUnavailable) return;
    const enabling = !emergency.enabled;
    // Keep the revision that was shown when the user opened the dialog.
    const expectedRevision = emergencyRevision;
    const decision = await requestAction({
      title: enabling ? "Включить аварийный запрет MCP?" : "Снять аварийный запрет MCP?",
      description: enabling
        ? "Все проекты этой установки перестанут принимать новые вызовы MCP."
        : "Все проекты этой установки снова смогут вызывать инструменты по своим правилам.",
      subject: enabling ? "HTTP, WASI, OCI и STDIO" : emergency.reason || "Причина не указана",
      subjectLabel: enabling ? "Транспорты" : "Причина запрета",
      focusSubject: !enabling,
      impact: enabling
        ? "Вызовы, ожидающие согласования, будут отклонены. Начатые задачи могут прерваться. Уже отправленные HTTP-запросы отозвать нельзя."
        : "Разрешённые вызовы смогут стартовать сразу. Отклонённые вызовы не возобновятся.",
      recovery: enabling
        ? "Снять запрет можно вручную. Проверьте результат начатых операций, прежде чем повторять их."
        : "При необходимости снова включите запрет. Это не отменит уже выполненные действия.",
      confirmLabel: enabling ? "Включить запрет" : "Снять запрет",
      tone: "danger",
      acknowledgement: enabling ? undefined : "Условия проверены для всех проектов",
      input: {
        label: "Причина изменения",
        placeholder: enabling ? "Обнаружена ошибка в настройках" : "Правила проверены",
        hint: "До 500 символов. Причина видна во всех проектах и останется в журнале. Не указывайте секретные данные.",
        required: true,
        requiredMessage: "Укажите причину изменения запрета",
        maxLength: 500,
        validateLengthOnSubmit: true,
      },
    });
    const reason = decision.value;
    if (!decision.confirmed || !reason) return;
    try {
      await run("emergency-deny", () => api.setMcpEmergencyDeny(enabling, reason, expectedRevision));
    } catch {
      // Page-level error is already set.
    }
  }

  const tools = mcp.servers.reduce((sum, server) => sum + server.tools.length, 0);
  const sandboxReady = mcp.sandbox?.enabled === true && mcp.sandbox.available === true;
  const isolatedNetwork = mcp.sandbox?.networkPolicyEnforced === true;
  const pauseReason = (server: McpServer) => {
    if (!mcp.enabled || mcp.policy.emergencyDeny.enabled) return "приостановлен";
    if (server.transport === "http") return httpAllowed ? null : "приостановлен";
    if (!sandboxReady) return "нет исполнителя";
    if (server.transport === "container" && !isolatedNetwork) return "изоляция не подтверждена";
    return null;
  };
  const paused = (server: McpServer) => pauseReason(server) !== null;
  const canUseCatalog = (server: McpServer) => server.enabled && !paused(server)
    && !server.requiresToolReview && server.lastError == null;
  const allowed = mcp.servers.reduce((sum, server) =>
    sum + (canUseCatalog(server) ? server.tools.filter((tool) => tool.policy !== "deny").length : 0), 0);

  async function sync(server: McpServer) {
    const expectedSettingsRevision = server.settingsRevision;
    if (paused(server) || !server.enabled || !canManageMcp || busyKey !== null || !expectedSettingsRevision ||
        !/^[0-9a-f]{64}$/.test(expectedSettingsRevision)) return;
    if (server.transport === "http") {
      if (revision === undefined) return;
      const expected = {expectedPolicyRevision:revision,expectedSettingsRevision};
      await run(`sync:${server.id}`, () => api.syncMcpServer(server.id,expected));
    } else if (canManageSandbox && server.managedStdio && !server.requiresToolReview) {
      await run(`sync:${server.id}`, () => api.syncMcpServer(server.id,{expectedTransport:"stdio",expectedSettingsRevision}));
    }
  }

  return (
    <main className="main-column section-page mcp-page" id="tools">
      <div className="page-title page-title--section">
        <div><h1>MCP gateway</h1><p>Здесь можно подключить серверы, проверить каталог и настроить доступ к инструментам.</p></div>
        <div className="mcp-page__actions">
          {canReadConnections && <TransferPermissionButton channel="mcp" minimumRevision={access.minimum}
            onObserved={observe} onChanged={canManageConnections ? onChanged : undefined}/>}
          <button className="button button--primary page-title__action page-title__action--always" type="button"
            disabled={!mcp.enabled || !canManageMcp} onClick={() => openEditor(null)}><Icon name="plus" size={17} />MCP-сервер</button>
        </div>
      </div>
      {!httpAllowed && <p className="mcp-banner" role="status">
        {httpAllowed === false ? "Проект запретил MCP по HTTP. Обновление каталогов и вызовы по HTTP остановлены."
          : "Разрешение MCP по HTTP не подтверждено. Обновите страницу перед синхронизацией."}
      </p>}
      <section className="mcp-summary" aria-label="Состояние MCP gateway">
        <div><strong>{mcp.servers.length}</strong><span>Серверы</span></div>
        <div><strong>{tools}</strong><span>Инструменты в каталогах</span></div>
        <div><strong>{allowed}</strong><span>Без запрета на вызов</span></div>
        <div><strong>{mcp.servers.reduce((sum, server) => sum + server.waitingCalls, 0)}</strong><span>Ожидают решения</span></div>
      </section>

      {!mcp.enabled ? <p className="mcp-banner mcp-banner--error"><Icon name="warning" size={18} />Gateway отключён через AGAT_MCP_ENABLED.</p> : null}
      {recoveryToolMissing && !recoveryServer ? <section className="mcp-banner" id="mcp-missing-tool" tabIndex={-1}><p>Сценарию нужен <code>{recoveryTool}</code>. Подключите сервер с этим namespace и обновите его каталог.</p>{canManageMcp ? <button type="button" className="button button--secondary" disabled={!mcp.enabled} onClick={() => openEditor(null)}>Добавить сервер</button> : null}</section> : null}
      {!sandboxReady && (mcp.sandbox || mcp.servers.some(server => server.transport !== "http")) ? (
        <p className="mcp-banner" role="status"><Icon name="shield" size={18} />
          Изолированная среда недоступна. {mcp.sandbox?.reason ?? "Проверьте настройки исполнителя WASI и контейнеров."}
        </p>
      ) : null}
      {sandboxReady && !isolatedNetwork ? (
        <p className="mcp-banner" role="status"><Icon name="warning" size={18} />
          Для запуска контейнеров и проверки STDIO администратору нужно подтвердить применение NetworkPolicy.
        </p>
      ) : null}
      {mcp.policy.emergencyDeny.enabled ? (
        <p className="mcp-banner mcp-banner--error" role="status">
          <Icon name="warning" size={18} />
          <span style={{ overflowWrap: "anywhere" }}>
            <strong>Новые вызовы MCP запрещены во всех проектах.</strong>{" "}
            Отклонено при включении запрета — {mcp.policy.emergencyDeny.pendingCallsDenied}.
            {" "}Выполняется по данным страницы — {mcp.policy.emergencyDeny.executingCalls}.
            {" "}Причина — <bdi>{emergency.reason || "не указана"}</bdi>
            {canEmergencyDeny && releaseUnavailable && (
              <strong> Версия запрета не подтверждена. Обновите координатор и страницу перед снятием запрета.</strong>
            )}
          </span>
        </p>
      ) : null}
      {error && !dialogOpen ? <button className="connection-toast mcp-page__error" type="button" onClick={() => setError(null)}>{error}</button> : null}

      <section className="mcp-policy-card" aria-label="MCP policy as code">
        <header>
          <div><span className="eyebrow">POLICY AS CODE</span><h2>{mcp.policy.document.name} · v{mcp.policy.version}</h2><p><code>{mcp.policy.sha256.slice(0, 16)}</code> · {mcp.policy.actor}</p></div>
          {canEmergencyDeny ? <button className={`button ${mcp.policy.emergencyDeny.enabled ? "button--secondary" : "button--danger"}`} type="button" disabled={busyKey !== null || releaseUnavailable} onClick={() => void toggleEmergencyDeny()}><Icon name="warning" size={15} />{mcp.policy.emergencyDeny.enabled ? "Снять emergency deny" : "Emergency deny"}</button> : null}
        </header>
        <div className="mcp-policy-editor">
          <textarea aria-label="MCP policy JSON" spellCheck={false} value={policyText} readOnly={!canPreviewPolicy} onChange={(event) => { setPolicyText(event.target.value); setPolicyPreview(null); }} />
          <aside>
            <h3>Risk tiers</h3>
            {(Object.entries(mcp.policy.document.defaults) as Array<[string, { tier: string; effect: string; approvals: number }]>).map(([risk, decision]) => <div key={risk}><code>{risk}</code><span>{decision.tier} · {decision.effect} · {decision.approvals} eyes</span></div>)}
            <p>Critical и destructive всегда требуют два разных OIDC subject либо deny.</p>
          </aside>
        </div>
        {policyPreview ? (
          <div className="mcp-policy-preview">
            <strong>Preview diff · {policyPreview.summary.toolsChanged}/{policyPreview.summary.toolsEvaluated} tools</strong>
            <span>+allow {policyPreview.summary.newlyAllowed} · +deny {policyPreview.summary.newlyDenied} · approvals ↑{policyPreview.summary.approvalsIncreased} ↓{policyPreview.summary.approvalsDecreased}</span>
            {policyPreview.changes.slice(0, 20).map((change) => <div key={`${change.serverId}:${change.toolName}`}><code>{change.publicName}</code><span>{change.before.tier}/{change.before.effect}/{change.before.approvals} → {change.after.tier}/{change.after.effect}/{change.after.approvals}</span></div>)}
          </div>
        ) : null}
        {canPreviewPolicy ? <footer><button className="button button--secondary" type="button" disabled={busyKey !== null} onClick={() => void previewPolicy()}>Preview diff</button><button className="button button--primary" type="button" disabled={!canManageMcp || busyKey !== null || !policyPreview || previewSource !== policyText || !policyPreview.changed} onClick={() => void activatePolicy()}>Активировать immutable version</button></footer> : null}
      </section>

      {mcp.servers.length === 0 ? (
        <section className="large-empty-state large-empty-state--compact">
          <Icon name="plug" size={32} />
          <h2>Подключённых MCP-серверов пока нет</h2>
          <p>Добавьте Streamable HTTP endpoint или admin-managed isolated tool. Новый источник создаётся с deny policy.</p>
          {canManageMcp ? <button className="button button--primary" type="button" disabled={!mcp.enabled} onClick={() => openEditor(null)}><Icon name="plus" size={16} />Добавить сервер</button> : null}
        </section>
      ) : (
        <section className="mcp-server-list" aria-label="MCP-серверы">
          {mcp.servers.map((server) => (
            <article id={`mcp-server-${server.id}`} tabIndex={-1} className={`mcp-server${server.enabled ? "" : " is-disabled"}`} key={server.id}>
              <header className="mcp-server__head">
                <span className="mcp-server__icon"><Icon name={server.transport === "http" ? "plug" : "shield"} /></span>
                <div>
                  <h2>{server.name}<code>{server.namespace}</code></h2>
                  <p title={server.endpoint}>{server.transport === "http" ? displayEndpoint(server.endpoint) : `${server.transport.toUpperCase()} · ${server.sandbox?.profileSha256?.slice(0, 20) ?? "profile"}`}</p>
                </div>
                <span className={`mcp-health ${!server.enabled || paused(server) ? "" : server.lastError != null ? "mcp-health--error" : server.lastSyncAt ? "mcp-health--ok" : ""}`}>
                  <i />{!server.enabled ? "выключен" : server.requiresToolReview ? "нужна сверка"
                    : pauseReason(server) ?? (server.lastError != null ? "ошибка" : server.managedStdio && !server.tools.length ? "нужна проверка"
                    : server.lastSyncAt ? "готов" : "не синхронизирован")}
                </span>
                <div className="mcp-server__actions">
                  {(server.transport === "http" || (server.managedStdio && canManageSandbox && !server.requiresToolReview)) ? (
                    <button className="button button--secondary" type="button"
                      disabled={!canManageMcp || busyKey !== null || !server.enabled || paused(server)
                        || !/^[0-9a-f]{64}$/.test(server.settingsRevision ?? "")}
                      onClick={() => void sync(server).catch(() => undefined)}>
                      <Icon name="repeat" size={14} />{server.managedStdio ? "Проверить STDIO" : "Синхронизировать"}
                    </button>
                  ) : null}
                  {server.enabled && canManageMcp && server.settingsRevision &&
                    (server.transport === "http" ? server.lastError != null : server.requiresToolReview && canManageSandbox) ? (
                    <button className="button button--secondary" type="button" disabled={busyKey !== null || !mcp.enabled}
                      onClick={() => void run("save", () => api.updateMcpServer(server.id, {
                        enabled: false, expectedSettingsRevision: server.settingsRevision,
                      })).catch(() => undefined)}>Отключить</button>
                  ) : null}
                  <button className="icon-button" type="button" aria-label="Настроить сервер" disabled={!canManageMcp || (server.transport !== "http" && !canManageSandbox)} onClick={() => openEditor(server)}><Icon name="dots" /></button>
                  <button className="icon-button icon-button--danger" type="button" aria-label="Удалить сервер" disabled={!canManageMcp || (server.transport !== "http" && !canManageSandbox) || busyKey !== null} onClick={() => void remove(server)}><Icon name="trash" size={17} /></button>
                </div>
              </header>
              <dl className="mcp-server__meta">
                <div><dt>Transport</dt><dd>{server.transport === "http" ? server.protocolVersion : server.transport.toUpperCase()}</dd></div>
                <div><dt>Default policy</dt><dd>{server.defaultPolicy}</dd></div>
                <div><dt>Annotations</dt><dd>{server.trustAnnotations ? "trusted" : "untrusted"}</dd></div>
                <div><dt>{server.transport === "http" ? "Каталог" : "Profile SHA-256"}</dt><dd>{server.transport === "http" ? shortDate(server.lastSyncAt) : server.sandbox?.profileSha256?.slice(0, 16)}</dd></div>
              </dl>
              <McpStartLimit server={server} />
              {server.lastError != null ? (
                <p className="mcp-server__error" role="alert"><Icon name="warning" size={15} />{server.lastError}
                  {server.enabled && server.tools.length > 0 ? " Инструменты приостановлены до успешной синхронизации." : ""}
                </p>
              ) : syncError?.id === server.id && syncError.updatedAt === server.updatedAt ? (
                <p className="mcp-server__error" role="alert"><Icon name="warning" size={15} />{syncError.message}</p>
              ) : null}
              <div className="mcp-tools">
                <div className="mcp-tools__head"><strong>Tools · {server.tools.length}</strong><span>Права проверяются до передачи схемы исполнителю</span></div>
                {server.tools.length === 0 ? <p className="mcp-tools__empty">
                  {server.requiresToolReview ? "Администратору нужно сверить описание, схемы и аннотации в настройках сервера."
                    : server.managedStdio && !server.enabled ? "После включения администратору нужно повторно проверить STDIO."
                    : server.managedStdio && paused(server) ? "Проверка STDIO временно недоступна."
                    : server.managedStdio ? "Для допуска инструмента администратору нужно проверить подключение STDIO."
                    : "Каталог пуст. Проверьте адрес сервера и реквизиты, затем синхронизируйте каталог."}
                </p> : server.tools.map((tool) => (
                  <div className="mcp-tool" id={`mcp-tool-${server.id}-${tool.publicName}`} tabIndex={-1} key={tool.name}>
                    <div><code>{tool.publicName}</code><p>{tool.nameConflict ? tool.policyReason : tool.title || tool.description || tool.name}</p></div>
                    <span className={`mcp-risk mcp-risk--${tool.risk}`}>{riskCopy[tool.risk]} · {tool.riskTier}</span>
                    <span className="mcp-tool__decision">{!canUseCatalog(server) ? "приостановлено"
                      : toolDecision(tool)}</span>
                    <select aria-label={`Legacy policy ${tool.publicName}`} value={tool.policyOverride ?? tool.legacyPolicy} disabled={!canManageMcp || busyKey !== null} onChange={(event) => void run(`policy:${server.id}:${tool.name}`, () => api.setMcpToolPolicy(server.id, tool.name, event.target.value as McpToolPolicy)).catch(() => undefined)}>
                      {(Object.keys(policyCopy) as McpToolPolicy[]).map((policy) => <option value={policy} key={policy}>{policyCopy[policy]}</option>)}
                    </select>
                  </div>
                ))}
              </div>
            </article>
          ))}
        </section>
      )}

      <section className="mcp-audit">
        <div className="mcp-audit__head"><div><span className="eyebrow">AUDIT</span><h2>Последние MCP-вызовы</h2></div>{onManageCredentials ? <button className="button button--secondary" type="button" onClick={onManageCredentials}><Icon name="shield" size={15} />Credentials</button> : null}</div>
        {mcp.recentCalls.length === 0 ? <p className="mcp-audit__empty">Вызовов пока нет.</p> : (
          <div className="mcp-call-list">
            {mcp.recentCalls.slice(0, 30).map((call) => (
              <div className="mcp-call" key={call.callId}>
                <time>{shortDate(call.createdAt)}</time>
                <div><code>{call.publicName}</code><small>{call.serverName} · {call.transport ?? "http"}{call.sandboxProfileSha256 ? ` · profile ${call.sandboxProfileSha256.slice(0, 16)}` : ""} · {call.riskTier} · {call.policy} · approvals {call.approvalCount}/{call.requiredApprovals}</small></div>
                <span className={`mcp-call__status mcp-call__status--${call.status}`}>{statusCopy[call.status]}</span>
                <p>{call.error || JSON.stringify(call.arguments)}</p>
              </div>
            ))}
          </div>
        )}
      </section>

      <McpServerDialog open={dialogOpen && canManageMcp} httpAllowed={httpAllowed}
        stalePermission={revision === undefined || formRevision !== revision} server={editing} credentials={credentials} busy={busyKey === "save"} error={dialogOpen ? error : null} canManageSandbox={canManageSandbox} onClose={() => { setDialogOpen(false); setEditing(null); setError(null); }} onSubmit={(payload) => void save(payload)} />
    </main>
  );
}
