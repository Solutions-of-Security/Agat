import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { api, ApiError } from "../lib/api";
import { outboundTaskRoute } from "../navigation";
import { A2AReceipt } from "./A2AReceipt";
import { stateCopy } from "../lib/connectionLabels";
import { responseModes } from "../lib/directReview";
import { A2ASendDialog } from "./A2ASendDialog";
import { TransferPermissionButton } from "./ModelTransferPermission";
import { checkedPermission, type TransferPermission } from "../lib/modelTransfer";
import { subscribeLocalSession } from "../lib/auth";
import type {
  A2AEndpoint,
  A2AEndpointSecret,
  A2AInputMode,
  A2ARemote,
  A2ARemoteAuthMode,
  A2ASnapshot,
  Agent,
  KnowledgeCollection,
  SaveA2AEndpointRequest,
  SaveA2ARemoteRequest,
} from "../types";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";
import { ModalLayer } from "./ModalLayer";

interface A2APageProps {
  outboundTaskId?: string | null;
  canViewModels: boolean;
  canReadConnections: boolean;
  canManageConnections: boolean;
  projectId: string;
  agents: Agent[];
  collections: KnowledgeCollection[];
  canAdmin: boolean;
  canDelegate: boolean;
  canDesign: boolean;
  canInvoke: boolean;
  createRequest: number;
  onChanged: () => Promise<void>;
  onOpenRun: (runId: string) => void;
}

interface EndpointForm {
  agentId: string;
  name: string;
  description: string;
  version: string;
  skillId: string;
  skillName: string;
  skillDescription: string;
  tags: string;
  examples: string;
  inputModes: A2AInputMode[];
  fileInputModes: string;
  fileOutputModes: string;
  knowledgeCollectionIds: string[];
  approvalRequired: boolean;
  streamingEnabled: boolean;
  pushNotificationsEnabled: boolean;
  fileArtifactsEnabled: boolean;
  enabled: boolean;
  priority: number;
  maxInputCharacters: number;
  maxActiveTasks: number;
  maxFileBytes: number;
  maxFiles: number;
}

interface RemoteForm {
  agentCardUrl: string;
  name: string;
  skillId: string;
  authMode: A2ARemoteAuthMode;
  bearerToken: string;
  tokenUrl: string;
  audience: string;
  scopes: string;
  clientId: string;
  clientSecret: string;
  enabled: boolean;
  allowFileArtifacts: boolean;
  maxResponseBytes: number;
}

function emptyForm(agent: Agent | undefined): EndpointForm {
  return {
    agentId: agent?.id ?? "",
    name: agent?.name ?? "",
    description: agent?.role ?? "",
    version: "1.0.0",
    skillId: "",
    skillName: agent?.name ?? "",
    skillDescription: agent?.role ?? "",
    tags: "agat, local-agent",
    examples: "",
    inputModes: ["text/plain"],
    fileInputModes: "",
    fileOutputModes: "",
    knowledgeCollectionIds: [],
    approvalRequired: false,
    streamingEnabled: true,
    pushNotificationsEnabled: false,
    fileArtifactsEnabled: false,
    enabled: true,
    priority: 50,
    maxInputCharacters: 20_000,
    maxActiveTasks: 10,
    maxFileBytes: 512_000,
    maxFiles: 4,
  };
}

function endpointForm(endpoint: A2AEndpoint): EndpointForm {
  return {
    agentId: endpoint.agentId,
    name: endpoint.name,
    description: endpoint.description,
    version: endpoint.version,
    skillId: endpoint.skillId,
    skillName: endpoint.skillName,
    skillDescription: endpoint.skillDescription,
    tags: endpoint.tags.join(", "),
    examples: endpoint.examples.join("\n"),
    inputModes: endpoint.inputModes.filter((mode) => mode === "text/plain" || mode === "application/json"),
    fileInputModes: endpoint.inputModes.filter((mode) => mode !== "text/plain" && mode !== "application/json").join(", "),
    fileOutputModes: endpoint.outputModes.filter((mode) => mode !== "text/plain").join(", "),
    knowledgeCollectionIds: endpoint.knowledgeCollectionIds,
    approvalRequired: endpoint.approvalRequired,
    streamingEnabled: endpoint.streamingEnabled,
    pushNotificationsEnabled: endpoint.pushNotificationsEnabled,
    fileArtifactsEnabled: endpoint.fileArtifactsEnabled,
    enabled: endpoint.enabled,
    priority: endpoint.priority,
    maxInputCharacters: endpoint.maxInputCharacters,
    maxActiveTasks: endpoint.maxActiveTasks,
    maxFileBytes: endpoint.maxFileBytes,
    maxFiles: endpoint.maxFiles,
  };
}

function payload(form: EndpointForm): SaveA2AEndpointRequest {
  const fileInputModes = form.fileArtifactsEnabled
    ? form.fileInputModes.split(",").map((mode) => mode.trim().toLowerCase()).filter(Boolean)
    : [];
  const fileOutputModes = form.fileArtifactsEnabled
    ? form.fileOutputModes.split(",").map((mode) => mode.trim().toLowerCase()).filter(Boolean)
    : [];
  return {
    agentId: form.agentId,
    name: form.name.trim(),
    description: form.description.trim(),
    version: form.version.trim(),
    skillId: form.skillId.trim() || undefined,
    skillName: form.skillName.trim(),
    skillDescription: form.skillDescription.trim(),
    tags: form.tags.split(",").map((tag) => tag.trim()).filter(Boolean),
    examples: form.examples.split("\n").map((example) => example.trim()).filter(Boolean),
    inputModes: [...new Set([...form.inputModes, ...fileInputModes])],
    outputModes: [...new Set(["text/plain", ...fileOutputModes])],
    knowledgeCollectionIds: form.knowledgeCollectionIds,
    approvalRequired: form.approvalRequired,
    streamingEnabled: form.streamingEnabled,
    pushNotificationsEnabled: form.pushNotificationsEnabled,
    fileArtifactsEnabled: form.fileArtifactsEnabled,
    enabled: form.enabled,
    priority: form.priority,
    maxInputCharacters: form.maxInputCharacters,
    maxActiveTasks: form.maxActiveTasks,
    maxFileBytes: form.maxFileBytes,
    maxFiles: form.maxFiles,
  };
}

function emptyRemoteForm(): RemoteForm {
  return {
    agentCardUrl: "",
    name: "",
    skillId: "",
    authMode: "none",
    bearerToken: "",
    tokenUrl: "",
    audience: "",
    scopes: "",
    clientId: "",
    clientSecret: "",
    enabled: true,
    allowFileArtifacts: false,
    maxResponseBytes: 1_048_576,
  };
}

function remotePayload(form: RemoteForm): SaveA2ARemoteRequest {
  return {
    agentCardUrl: form.agentCardUrl.trim(),
    name: form.name.trim() || undefined,
    skillId: form.skillId.trim() || undefined,
    enabled: form.enabled,
    allowFileArtifacts: form.allowFileArtifacts,
    maxResponseBytes: form.maxResponseBytes,
    auth: form.authMode === "none"
      ? { mode: "none" }
      : form.authMode === "bearer"
        ? { mode: "bearer", bearerToken: form.bearerToken }
        : {
          mode: "oauth2_token_exchange",
          tokenUrl: form.tokenUrl.trim(),
          audience: form.audience.trim() || undefined,
          scopes: form.scopes.split(/[\s,]+/).map((scope) => scope.trim()).filter(Boolean),
          clientId: form.clientId.trim(),
          clientSecret: form.clientSecret,
        },
  };
}

function shortDate(value: string | null): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function shortId(value: string): string {
  return value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
}

export function A2APage(props: A2APageProps) {
  return props.outboundTaskId === undefined ? <A2ARegistry {...props} /> :
    <A2AReceipt key={props.outboundTaskId ?? "invalid"} id={props.outboundTaskId} canViewModels={props.canViewModels} />;
}

function usePermissionStatus() {
  const [snapshot,setSnapshot] = useState<A2ASnapshot | null>(null);
  const minimumSeen = useRef(0);
  const [access,setAccess] = useState<{minimum: number; enabled?: boolean}>({minimum:0});
  const observe = useCallback((policy: TransferPermission | undefined, minimum: number) => {
    minimumSeen.current = Math.max(minimumSeen.current,minimum);
    setAccess(previous => {
      const floor = Math.max(previous.minimum,minimum);
      if (policy && policy.revision < floor) return previous;
      return {minimum:floor,enabled:policy?.enabled};
    });
  },[]);
  const receive = useCallback((next: A2ASnapshot, raw?: A2ASnapshot["directAccess"]) => {
    let policy: TransferPermission | undefined;
    if (raw) {
      try { policy = checkedPermission({enabled:raw.enabled,revision:raw.revision,configurable:true}); }
      catch { /* Keep an unverified permission distinct from a refusal. */ }
    }
    if (policy && policy.revision < minimumSeen.current) return;
    observe(policy,policy?.revision ?? 0);
    // The two channels share the HTTP response but have separate versions.
    // Advance each list with the matching permission only.
    if (policy || !minimumSeen.current) setSnapshot(next);
  },[observe]);
  const invalidate = useCallback(() => observe(undefined,0),[observe]);
  const reset = useCallback(() => {
    minimumSeen.current = 0;
    setSnapshot(null);
    setAccess({minimum:0});
  },[]);
  return {snapshot,access,observe,receive,reset,invalidate};
}

function pushEditorHelp(snapshot: A2ASnapshot | null, allowed?: boolean) {
  if (snapshot?.ingress === "local") return "В профиле local уведомления недоступны. Настройка точки сохраняется отдельно.";
  if (snapshot?.ingress !== "active" || !snapshot.enabled) return "Приём задач недоступен или ещё не подтверждён. Настройка точки сохраняется отдельно.";
  if (allowed === false) return "Запрещены в проекте. Настройка точки сохранится и будет действовать после разрешения.";
  if (allowed !== true) return "Разрешение проекта не подтверждено. Настройка точки сохраняется отдельно.";
  return "Отправлять статус входящей задачи по подписке";
}

function pushStatus(snapshot: A2ASnapshot, enabled: boolean, allowed?: boolean) {
  if (snapshot.ingress === "local") return "В профиле local приём задач и уведомления недоступны";
  if (allowed === false) return "Уведомления запрещены в проекте";
  if (allowed !== true) return "Разрешение на уведомления не подтверждено";
  if (!snapshot.enabled || snapshot.ingress === "disabled") return "Уведомления приостановлены вместе с адаптером";
  if (snapshot.ingress !== "active") return "Доступность уведомлений не подтверждена";
  if (!enabled) return "Уведомления приостановлены вместе с точкой";
  return "Уведомления разрешены для новых подписок";
}

function A2ARegistry({
  projectId,
  agents,
  collections,
  canAdmin,
  canReadConnections,
  canManageConnections,
  canDelegate,
  canDesign,
  canInvoke,
  createRequest,
  onChanged,
  onOpenRun,
}: A2APageProps) {
  const requestAction = useActionDialog();
  const session = useRef(0);
  const [editor, setEditor] = useState<{ endpointId: string | null; form: EndpointForm } | null>(null);
  const [remoteEditor, setRemoteEditor] = useState<RemoteForm | null>(null);
  const [invokeRemote, setInvokeRemote] = useState<A2ARemote | null>(null);
  const previousMessages = useRef(new Map<string, string>());
  const registration = useRef<AbortController | null>(null);
  const [registering,setRegistering] = useState(false);
  const [registrationError,setRegistrationError] = useState("");
  const {snapshot:outbound,access,observe,receive,reset,invalidate} = usePermissionStatus();
  const {snapshot,access:pushAccess,observe:observePush,receive:receivePush,reset:resetPush,invalidate:invalidatePush} = usePermissionStatus();
  const direct = !!outbound?.outboundEnabled && access.enabled === true;
  const [formRevision,setFormRevision] = useState<number | null>(null);
  const currentForm = direct && formRevision === access.minimum;
  function openInvocation(remote: A2ARemote) {
    setFormRevision(direct ? access.minimum : null);
    setInvokeRemote(remote);
  }
  const mayInvoke = (remote: A2ARemote) => canInvoke && (remote.authMode !== "oauth2_token_exchange" || canDelegate);
  const acceptsText = (remote: A2ARemote) => remote.inputModes.includes("text/plain") &&
    (!remote.outputModes.length || responseModes(remote).length > 0);
  const canSend = (remote: A2ARemote) => mayInvoke(remote) && direct && acceptsText(remote) &&
    outbound.remotes.some(current => current.id === remote.id && current.enabled && current.updatedAt === remote.updatedAt);
  const [secret, setSecret] = useState<A2AEndpointSecret | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const clearSession = useCallback(() => {
    session.current++;
    reset();
    resetPush();
    registration.current?.abort();
    registration.current = null;
    setRegistering(false);
    setRegistrationError("");
    setSecret(null);
    setEditor(null);
    setBusyKey(null);
    setError(null);
    setRemoteEditor(null);
    setInvokeRemote(null);
    setFormRevision(null);
    previousMessages.current.clear();
  },[reset,resetPush]);

  const reading = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    try {
      const next = await api.a2a(controller.signal);
      if (controller.signal.aborted) return;
      if (next.directAccess?.projectId !== projectId ||
          next.pushAccess !== undefined && next.pushAccess?.projectId !== projectId) {
        clearSession();
        throw new Error("Не удалось подтвердить проект A2A");
      }
      receive(next,next.directAccess);
      receivePush(next,next.pushAccess);
      setError(null);
    } catch (requestError) {
      if (controller.signal.aborted || (requestError instanceof DOMException && requestError.name === "AbortError")) return;
      const clear = requestError instanceof ApiError && [401,403,404].includes(requestError.status);
      if (clear) clearSession();
      else {
        invalidate();
        invalidatePush();
      }
      setError(requestError instanceof Error ? requestError.message : "Не удалось загрузить A2A adapter");
    } finally {
      if (reading.current === controller) reading.current = null;
    }
  }, [projectId,receive,receivePush,invalidate,invalidatePush,clearSession]);

  useEffect(() => {
    void load();
    const interval = window.setInterval(() => { if (!reading.current) void load(); }, 10_000);
    const unsubscribe = subscribeLocalSession(() => {
      clearSession();
      void load();
    });
    return () => {
      session.current++;
      unsubscribe();
      registration.current?.abort();
      registration.current = null;
      reading.current?.abort();
      window.clearInterval(interval);
    };
  }, [load,clearSession]);

  const seenCreateRequest = useRef(0);
  useEffect(() => {
    if (!snapshot || !canDesign || !createRequest || seenCreateRequest.current === createRequest) return;
    seenCreateRequest.current = createRequest;
    const agent = agents.find(item => !snapshot.endpoints.some(ep => ep.agentId === item.id));
    if (agent) setEditor({ endpointId: null, form: emptyForm(agent) });
    else setError("Нет свободных агентов. Создайте агента или измените существующее подключение.");
  }, [agents, canDesign, createRequest, snapshot]);

  async function mutate(key: string, action: () => Promise<unknown>) {
    const epoch = session.current;
    setBusyKey(key);
    setError(null);
    try {
      await action();
      if (session.current !== epoch) throw new DOMException("Сессия изменилась","AbortError");
      await Promise.all([load(), onChanged()]);
      if (session.current !== epoch) throw new DOMException("Сессия изменилась","AbortError");
    } catch (requestError) {
      if (session.current !== epoch) throw requestError;
      setError(requestError instanceof Error ? requestError.message : "Операция A2A завершилась ошибкой");
      throw requestError;
    } finally {
      if (session.current === epoch) setBusyKey(null);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || !canDesign || busyKey || agentTaken || skillTaken) return;
    try {
      if (editor.endpointId) {
        await mutate("save", () => api.updateA2AEndpoint(editor.endpointId!, payload(editor.form)));
      } else {
        let created: A2AEndpointSecret | null = null;
        await mutate("save", async () => {
          created = await api.createA2AEndpoint(payload(editor.form));
        });
        if (created) setSecret(created);
      }
      setEditor(null);
    } catch {
      // Ошибка остаётся в форме.
    }
  }

  const canRegister = canDesign && currentForm && (remoteEditor?.authMode !== "oauth2_token_exchange" || canAdmin);
  const closeRegistration = () => {
    if (registration.current) return;
    setRemoteEditor(null);
    setRegistrationError("");
  };

  async function saveRemote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!remoteEditor || !canRegister || formRevision === null || registration.current) return;
    const ctrl = new AbortController();
    registration.current = ctrl;
    setRegistering(true);
    setRegistrationError("");
    try {
      await api.createA2ARemote({...remotePayload(remoteEditor),expectedPolicyRevision:formRevision},projectId,ctrl.signal);
      if (ctrl.signal.aborted) return;
      setRemoteEditor(null);
      void load();
      void onChanged().catch(() => {});
    } catch (failure) {
      if (ctrl.signal.aborted) return;
      if (failure instanceof ApiError && failure.code === "AGENT_TRANSFER_POLICY") {
        setFormRevision(null);
        observe(undefined,0);
        void load();
      } else if (failure instanceof ApiError && [400,401,403,404,409,413].includes(failure.status)) {
        setRegistrationError("Проверьте права, адрес карточки, навык и способ подключения.");
      } else {
        setFormRevision(null);
        setRegistrationError("Не удалось подтвердить регистрацию. Перед повтором проверьте список агентов.");
        void load();
      }
    } finally {
      if (registration.current === ctrl) {
        registration.current = null;
        setRegistering(false);
      }
    }
  }

  async function toggleRemote(remote: A2ARemote) {
    try {
      await mutate(`remote-toggle:${remote.id}`, () => api.updateA2ARemote(remote.id, { enabled: !remote.enabled, expectedUpdatedAt: remote.updatedAt }));
    } catch {
      // Ошибка показана на странице.
    }
  }

  async function removeRemote(remote: A2ARemote) {
    const decision = await requestAction({
      title: "Удалить подключение A2A?",
      description: "АГАТ больше не сможет отправлять новые задачи этому внешнему агенту.",
      subject: remote.name,
      subjectLabel: "Удалённый агент",
      impact: "Если есть отправки или привязки к моделям, агент отключится. История и настройки сохранятся. Подключение без связей и отправок будет удалено.",
      recovery: "Отключённого агента можно включить снова. Удалённое подключение придётся создать заново.",
      confirmLabel: "Подтвердить удаление",
      tone: "danger",
    });
    if (!decision.confirmed) return;
    try {
      await mutate(`remote-delete:${remote.id}`, () => api.deleteA2ARemote(remote.id, remote.updatedAt));
    } catch {
      // Ошибка показана на странице.
    }
  }

  async function copyValue(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      window.setTimeout(() => setCopied((current) => current === key ? null : current), 1_800);
    } catch {
      setError("Браузер не разрешил копирование; выделите значение вручную");
    }
  }

  async function rotate(endpoint: A2AEndpoint) {
    const decision = await requestAction({
      title: "Заменить token endpoint?",
      description: "Все A2A-клиенты должны перейти на новый token.",
      subject: endpoint.name,
      subjectLabel: "A2A endpoint",
      impact: "Старый token перестанет работать сразу. Новый секрет будет показан только один раз.",
      recovery: "Старый token вернуть нельзя. Скопируйте новый token и обновите каждый клиент.",
      confirmLabel: "Заменить token",
      tone: "warning",
    });
    if (!decision.confirmed) return;
    try {
      let nextSecret: A2AEndpointSecret | null = null;
      await mutate(`rotate:${endpoint.id}`, async () => {
        nextSecret = await api.rotateA2AEndpointToken(endpoint.id);
      });
      if (nextSecret) setSecret(nextSecret);
    } catch {
      // Ошибка показана на странице.
    }
  }

  async function remove(endpoint: A2AEndpoint) {
    const decision = await requestAction({
      title: "Удалить A2A endpoint?",
      description: "Новые внешние задачи больше не будут приниматься через этот endpoint.",
      subject: endpoint.name,
      subjectLabel: "A2A endpoint",
      impact: "Endpoint, token и активная конфигурация будут удалены. История завершённых запусков останется в АГАТ.",
      recovery: "Создайте новый endpoint и обновите его URL и token во внешних системах.",
      confirmLabel: "Удалить endpoint",
      tone: "danger",
    });
    if (!decision.confirmed) return;
    try {
      await mutate(`delete:${endpoint.id}`, () => api.deleteA2AEndpoint(endpoint.id));
    } catch {
      // Ошибка показана на странице.
    }
  }

  function updateMode(mode: A2AInputMode, enabled: boolean) {
    if (!editor) return;
    const current = editor.form.inputModes;
    const next = enabled ? [...new Set([...current, mode])] : current.filter((item) => item !== mode);
    if (next.length === 0) return;
    setEditor({ ...editor, form: { ...editor.form, inputModes: next } });
  }

  function updateCollection(collectionId: string, enabled: boolean) {
    if (!editor) return;
    const current = editor.form.knowledgeCollectionIds;
    const next = enabled ? [...new Set([...current, collectionId])] : current.filter((item) => item !== collectionId);
    setEditor({ ...editor, form: { ...editor.form, knowledgeCollectionIds: next } });
  }

  function selectAgent(id: string) {
    if (!editor || editor.endpointId) return;
    const previous = agents.find((item) => item.id === editor.form.agentId);
    const next = agents.find((item) => item.id === id);
    if (!next) return;
    const form = editor.form;
    setEditor({
      ...editor,
      form: {
        ...form,
        agentId: next.id,
        name: form.name === previous?.name ? next.name : form.name,
        description: form.description === previous?.role ? next.role : form.description,
        skillName: form.skillName === previous?.name ? next.name : form.skillName,
        skillDescription: form.skillDescription === previous?.role ? next.role : form.skillDescription,
      },
    });
  }

  const counts = snapshot?.counts;
  const configured = new Set(snapshot?.endpoints.map((endpoint) => endpoint.agentId));
  const availableAgents = agents.filter((agent) => !configured.has(agent.id));
  const formAgents = editor?.endpointId ? agents : availableAgents;
  const agentTaken = !!editor && !editor.endpointId && configured.has(editor.form.agentId);
  const skillTaken =
    !!editor &&
    !!editor.form.skillId.trim() &&
    !!snapshot?.endpoints.some(
      (endpoint) => endpoint.id !== editor.endpointId && endpoint.skillId === editor.form.skillId.trim(),
    );
  const closeEditor = () => {
    if (!busyKey) {
      setEditor(null);
      setError(null);
    }
  };
  return (
    <main className="main-column section-page a2a-page admin-page" id="a2a">
      <div className="page-title page-title--section a2a-page__title">
        <div>
          <h1>Обмен A2A</h1>
          <p>Принимайте задачи для своих агентов и подключайте внешних исполнителей.</p>
        </div>
        <div className="a2a-page__actions">
          {canReadConnections && outbound && <TransferPermissionButton channel="agent" minimumRevision={access.minimum}
            onChanged={canManageConnections ? load : undefined} onObserved={observe}/>}
          {canReadConnections && snapshot && <TransferPermissionButton channel="push" minimumRevision={pushAccess.minimum}
            onChanged={canManageConnections ? load : undefined} onObserved={observePush}/>}
          {canDesign && <button className="button button--secondary" type="button" disabled={!direct}
            onClick={() => { setError(null); setFormRevision(access.minimum); setRemoteEditor(emptyRemoteForm()); }}>
            <Icon name="network" size={16} />Подключить внешнего
          </button>}
            {canDesign && snapshot && availableAgents.length > 0 && (
              <button
                className="button button--primary"
                type="button"
                onClick={() => {
                  setEditor({ endpointId: null, form: emptyForm(availableAgents[0]) });
                  setError(null);
                }}
              >
                <Icon name="plus" size={17} />
                Настроить своего
              </button>
            )}
        </div>
      </div>

      <section className="a2a-summary" aria-label="Состояние A2A">
        <div><strong>{counts?.enabledEndpoints ?? 0}/{counts?.endpoints ?? 0}</strong><span>своих включено</span></div>
        <div><strong>{counts?.activeTasks ?? 0}</strong><span>активных задач</span></div>
        <div><strong>{counts?.completedTasks ?? 0}</strong><span>завершено</span></div>
        <div><strong>{outbound?.counts.enabledRemotes ?? 0}/{outbound?.counts.remotes ?? 0}</strong><span>внешних включено</span></div>
      </section>

      {snapshot?.ingress === "local" ? <p className="a2a-banner a2a-banner--warning">
        <Icon name="warning" size={18}/>В профиле local внешние отправители не могут создавать задачи и подписываться на уведомления. Настройки точек можно сохранить.
      </p> : snapshot && !snapshot.enabled ? <p className="a2a-banner a2a-banner--warning"><Icon name="warning" size={18} />Adapter отключён через AGAT_A2A_ENABLED. Конфигурация сохранена, но внешние маршруты недоступны.</p> : null}
      {outbound && !outbound.outboundEnabled ? <p className="a2a-banner a2a-banner--warning"><Icon name="warning" size={18} />Прямые обращения к агентам отключены настройкой AGAT_A2A_OUTBOUND_ENABLED.</p> : null}
      {snapshot && pushAccess.enabled !== true && <p className="a2a-banner a2a-banner--warning" role="status">
        <Icon name="shield" size={18}/>{pushAccess.enabled === false
          ? "Приём подписок и отправка уведомлений A2A запрещены в проекте. Запрет не затрагивает задачи без подписки."
          : "Не удалось подтвердить разрешение на уведомления A2A. Проверьте настройку проекта."}
      </p>}
      {outbound?.outboundEnabled && !direct && <p className="a2a-banner a2a-banner--warning" role="status">
        <Icon name="shield" size={18}/>{access.enabled === false
          ? "В проекте запрещены прямые обращения к агентам A2A. Записи вызовов доступны."
          : "Пока разрешение проекта не подтверждено, регистрация и отправка недоступны."}
      </p>}
      <p className="a2a-banner"><Icon name="shield" size={18} /><span><strong>Boundary policy:</strong> project scope · encrypted peer/push secrets · OIDC token exchange без persistence · SSE/push opt-in · inline raw files bounded, URL files не скачиваются</span></p>
      {error && !editor && !remoteEditor && !invokeRemote && !secret ? <button className="connection-toast a2a-page__error" type="button" onClick={() => setError(null)}>{error}</button> : null}

      {!snapshot ? (
        !error && (
          <section className="large-empty-state large-empty-state--compact">
            <span className="boot-mark" />
            <h2>Загружаем подключения</h2>
          </section>
        )
      ) : snapshot.endpoints.length === 0 ? (
        <section className="a2a-remotes">
          <header>
            <h2>Свои агенты</h2>
          </header>
          <p className="a2a-tasks__empty">
            {canDesign
              ? agents.length
                ? "Выберите своего агента, проверьте публичное описание и получите токен. Он появится только один раз."
                : "Сначала создайте агента для входящих задач."
              : "Приём задач для агентов проекта пока не настроен."}
          </p>
          {canDesign && !agents.length && (
            <a className="button button--secondary" href="#agents">
              Перейти к агентам
            </a>
          )}
        </section>
      ) : (
        <section className="a2a-endpoints" aria-label="Свои агенты">
          <h2>Свои агенты</h2>
          {canDesign && !availableAgents.length && (
            <p>
              Все агенты проекта уже подключены. Измените существующее подключение или{" "}
              <a href="#agents">создайте агента</a>.
            </p>
          )}
          {snapshot.endpoints.map((endpoint) => (
            <article className={`a2a-endpoint${endpoint.enabled ? "" : " is-disabled"}`} key={endpoint.id}>
              <header>
                <span className="a2a-endpoint__icon">
                  <Icon name="network" size={21} />
                </span>
                <div>
                  <h2>
                    {endpoint.name}
                    <code>{endpoint.skillId}</code>
                  </h2>
                  <p>{endpoint.description}</p>
                </div>
                <span className={`a2a-live${endpoint.enabled && snapshot.ingress === "active" ? " is-online" : ""}`}>
                  <i />
                  {endpoint.enabled ? (snapshot.ingress === "active" ? "Доступен" : "Приём выключен") : "Выключен"}
                </span>
                <div className="a2a-endpoint__actions">
                  <button
                    className="button button--secondary"
                    type="button"
                    onClick={() => void copyValue(`card:${endpoint.id}`, endpoint.agentCardUrl ?? "")}
                    disabled={!endpoint.agentCardUrl}
                  >
                    <Icon name={copied === `card:${endpoint.id}` ? "check" : "publish"} size={14} />
                    {copied === `card:${endpoint.id}` ? "Скопировано" : "Скопировать адрес карточки"}
                  </button>
                  {canDesign ? (
                    <button
                      className="icon-button"
                      type="button"
                      aria-label="Настроить подключение"
                      title="Настроить"
                      onClick={() => {
                        setError(null);
                        setEditor({ endpointId: endpoint.id, form: endpointForm(endpoint) });
                      }}
                    >
                      <Icon name="menu" size={16} />
                    </button>
                  ) : null}
                  {canDesign ? (
                    <button
                      className="icon-button"
                      type="button"
                      aria-label="Удалить подключение"
                      title="Удалить"
                      disabled={busyKey === `delete:${endpoint.id}` || endpoint.activeTasks > 0}
                      onClick={() => void remove(endpoint)}
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  ) : null}
                </div>
              </header>
              <dl className="a2a-endpoint__meta">
                <div>
                  <dt>Агент</dt>
                  <dd>{endpoint.agentName}</dd>
                </div>
                <div>
                  <dt>На входе</dt>
                  <dd>{endpoint.inputModes.join(" · ")}</dd>
                </div>
                <div>
                  <dt>На выходе</dt>
                  <dd>{endpoint.outputModes.join(" · ")}</dd>
                </div>
                <div>
                  <dt>Возможности</dt>
                  <dd>
                    {endpoint.streamingEnabled ? "SSE" : "poll"}
                    {endpoint.pushNotificationsEnabled ? " · push" : ""}
                    {endpoint.fileArtifactsEnabled ? " · файлы" : ""}
                  </dd>
                </div>
                <div>
                  <dt>Правила</dt>
                  <dd>{endpoint.approvalRequired ? "Согласование" : `Приоритет ${endpoint.priority}`}</dd>
                </div>
                <div>
                  <dt>Задачи</dt>
                  <dd>
                    {endpoint.activeTasks} в работе · всего {endpoint.totalTasks}
                  </dd>
                </div>
                <div>
                  <dt>Токен</dt>
                  <dd>
                    ••••••{endpoint.tokenSuffix} · {shortDate(endpoint.tokenRotatedAt)}
                  </dd>
                </div>
              </dl>
              <p className="a2a-endpoint__notice">
                <Icon name="shield" size={15}/>{endpoint.pushNotificationsEnabled
                  ? pushStatus(snapshot,endpoint.enabled,pushAccess.enabled)
                  : "Уведомления выключены в настройках точки"}
              </p>
              <footer>
                <code title={endpoint.interfaceUrl}>{endpoint.interfaceUrl}</code>
                <span>
                  До {endpoint.maxInputCharacters.toLocaleString("ru-RU")} знаков · одновременно задач до{" "}
                  {endpoint.maxActiveTasks}
                  {endpoint.fileArtifactsEnabled
                    ? ` · ${endpoint.maxFiles}×${Math.round(endpoint.maxFileBytes / 1_000)} KB`
                    : ""}
                </span>
                {canDesign ? (
                  <button
                    type="button"
                    disabled={busyKey === `rotate:${endpoint.id}`}
                    onClick={() => void rotate(endpoint)}
                  >
                    <Icon name="repeat" size={13} />
                    Заменить токен
                  </button>
                ) : null}
              </footer>
            </article>
          ))}
        </section>
      )}

      <section className="a2a-remotes" aria-label="Outbound A2A peers">
        <header>
          <div><span>Client boundary</span><h2>Outbound peers</h2></div>
          <small>{outbound?.remotes.length ?? 0} peers · {outbound?.outboundTasks.length ?? 0} task mirrors</small>
        </header>
        {outbound?.remotes.length ? <div className="a2a-remote-list">
          {outbound.remotes.map((remote) => (
            <article className={remote.enabled ? "" : "is-disabled"} key={remote.id}>
              <span className="a2a-endpoint__icon"><Icon name="network" size={19} /></span>
              <div>
                <strong>{remote.name}<code>{remote.skillId}</code></strong>
                <small>{remote.interfaceUrl}</small>
                <p>{remote.authMode === "oauth2_token_exchange" ? `delegated OAuth via ${remote.tokenEndpointOrigin ?? "approved STS"}` : remote.authMode === "bearer" ? `bearer ••••••${remote.authSuffix}` : "public / no auth"} · {remote.capabilities.streaming ? "SSE" : "poll"}{remote.allowFileArtifacts ? " · files" : ""}</p>
              </div>
              <span className={`a2a-live${remote.enabled && direct ? " is-online" : ""}`}>
                <i />{!remote.enabled ? "disabled" : direct ? "ready" : "Недоступен"}
              </span>
              <div className="a2a-endpoint__actions">
                {previousMessages.current.has(remote.id) && !canSend(remote)
                  ? <button className="button button--secondary" type="button" onClick={() => openInvocation(remote)}>Сверить отправку</button>
                  : mayInvoke(remote) && !acceptsText(remote) ? <span>Нет совместимого формата для текстового поручения</span>
                  : mayInvoke(remote) && <button className="button button--secondary" type="button"
                    disabled={!remote.enabled || !direct} onClick={() => openInvocation(remote)}>
                    <Icon name="publish" size={14} />Invoke</button>}
                {canDesign ? <button className="icon-button" type="button" aria-label={remote.enabled ? "Выключить peer" : "Включить peer"} onClick={() => void toggleRemote(remote)}><Icon name={remote.enabled ? "close" : "play"} size={15} /></button> : null}
                {canDesign ? <button className="icon-button" type="button" aria-label="Удалить подключение A2A" onClick={() => void removeRemote(remote)}><Icon name="trash" size={15} /></button> : null}
              </div>
            </article>
          ))}
        </div> : <p className="a2a-tasks__empty">Outbound peers не зарегистрированы. Discovery читает Agent Card, фиксирует HTTP+JSON 1.0 interface и шифрует transport credentials.</p>}
      </section>

      <section className="a2a-tasks" aria-label="Последние A2A tasks">
        <header><div><span>External execution</span><h2>Последние tasks</h2></div><small>{snapshot?.tasks.length ?? 0} из последних 100</small></header>
        {snapshot?.tasks.length ? <div className="a2a-task-list">
          {snapshot.tasks.map((task) => (
            <article key={task.id}>
              <time>{shortDate(task.updatedAt)}</time>
              <div><strong>{task.endpointName}</strong><small>{shortId(task.clientMessageId)} · context {shortId(task.contextId)}</small></div>
              <span className={`a2a-task-state a2a-task-state--${task.state.toLowerCase().replace("task_state_", "")}`}>{stateCopy[task.state]}</span>
              <code title={task.traceId}>{shortId(task.traceId)}{task.hasExternalTraceparent ? " ↳" : ""}</code>
              <button className="button button--secondary" type="button" onClick={() => onOpenRun(task.runId)}>Run <Icon name="chevron" size={12} /></button>
            </article>
          ))}
        </div> : <p className="a2a-tasks__empty">Внешних tasks ещё не было. Для smoke test используйте URL interface и token из созданного endpoint.</p>}
      </section>

      <section className="a2a-tasks a2a-outbound" aria-label="Последние исходящие вызовы A2A">
        <header><div><span>A2A</span><h2>Исходящие вызовы</h2></div>{outbound && <small>{outbound.outboundTasks.length} из последних 100</small>}</header>
        {!outbound ? <p className="a2a-tasks__empty" role="status">{error ? "Список вызовов недоступен." : "Загружаем вызовы…"}</p>
        : outbound.outboundTasks.length ? <div className="a2a-task-list">
          {outbound.outboundTasks.map((task) => (
            <article key={task.id}>
              <time>{shortDate(task.updatedAt)}</time>
              <div><strong>{task.remoteName}</strong><small>{shortId(task.clientMessageId)} · {task.actor}</small></div>
              <span className={`a2a-task-state a2a-task-state--${task.state.toLowerCase().replace("task_state_", "")}`}>{stateCopy[task.state] ?? task.state}</span>
              <code title={task.traceId}>{shortId(task.traceId)}{task.delegated ? " OAuth↗" : ""}</code>
              <a href={outboundTaskRoute(task.id)} aria-label={"Сверить вызов " + task.id}>Сверить</a>
            </article>
          ))}
        </div> : <p className="a2a-tasks__empty">В этом проекте пока нет исходящих вызовов.</p>}
      </section>

      {editor && canDesign ? (
        <ModalLayer className="eval-modal" labelledBy="a2a-editor-title" onClose={closeEditor}>
          <div className="eval-modal__surface a2a-editor">
            <header>
              <div>
                <h2 id="a2a-editor-title">
                  {editor.endpointId ? "Настройки входящих задач" : "Приём задач для своего агента"}
                </h2>
                <p>Проверьте публичные сведения. Токен доступа будет показан только один раз.</p>
              </div>
              <button className="icon-button" type="button" aria-label="Закрыть" onClick={closeEditor}>
                <Icon name="close" />
              </button>
            </header>
            <form
              className="eval-form"
              onSubmit={save}
              onInvalid={(event) => {
                const group = (event.target as HTMLElement).closest("details");
                if (group) group.open = true;
              }}
            >
              <div className="eval-form__grid">
                <label className="field">
                  <span>Агент</span>
                  <select
                    required
                    disabled={Boolean(editor.endpointId)}
                    value={editor.form.agentId}
                    onChange={(event) => selectAgent(event.target.value)}
                  >
                    {formAgents.map((agent) => (
                      <option value={agent.id} key={agent.id}>
                        {agent.name} · {agent.runtime === "single" ? "Один агент" : "LangGraph"}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Версия подключения</span>
                  <input
                    required
                    maxLength={64}
                    pattern="[0-9]+\.[0-9]+\.[0-9]+.*"
                    value={editor.form.version}
                    onChange={(event) =>
                      setEditor({ ...editor, form: { ...editor.form, version: event.target.value } })
                    }
                  />
                </label>
              </div>
              <label className="field">
                <span>Название</span>
                <input
                  required
                  maxLength={120}
                  data-autofocus
                  value={editor.form.name}
                  onChange={(event) => setEditor({ ...editor, form: { ...editor.form, name: event.target.value } })}
                />
              </label>
              <label className="field">
                <span>Публичное описание</span>
                <textarea
                  required
                  maxLength={2_000}
                  rows={3}
                  value={editor.form.description}
                  onChange={(event) =>
                    setEditor({ ...editor, form: { ...editor.form, description: event.target.value } })
                  }
                />
              </label>
              <div className="a2a-checks">
                <label>
                  <input
                    type="checkbox"
                    checked={editor.form.enabled}
                    onChange={(event) =>
                      setEditor({ ...editor, form: { ...editor.form, enabled: event.target.checked } })
                    }
                  />
                  <span>
                    <strong>Включить подключение</strong>
                    <small>{snapshot?.ingress === "active" ? "Публиковать карточку и принимать задачи" : "Приём задач недоступен. Настройка сохранится."}</small>
                  </span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={editor.form.approvalRequired}
                    onChange={(event) =>
                      setEditor({ ...editor, form: { ...editor.form, approvalRequired: event.target.checked } })
                    }
                  />
                  <span>
                    <strong>Согласование с оператором</strong>
                    <small>Задача будет ждать разрешения</small>
                  </span>
                </label>
              </div>
              <details className="eval-form-section a2a-advanced">
                <summary>Публичная карточка и примеры</summary>
                <p>Внешним клиентам доступны название, описание и примеры навыка.</p>
                <div className="eval-form__grid">
                  <label className="field">
                    <span>Название навыка</span>
                    <input
                      required
                      maxLength={120}
                      value={editor.form.skillName}
                      onChange={(event) =>
                        setEditor({ ...editor, form: { ...editor.form, skillName: event.target.value } })
                      }
                    />
                  </label>
                  <label className="field">
                    <span>Идентификатор навыка</span>
                    <input
                      maxLength={64}
                      pattern="[a-z0-9][a-z0-9._-]*"
                      placeholder="создастся автоматически"
                      value={editor.form.skillId}
                      onChange={(event) =>
                        setEditor({ ...editor, form: { ...editor.form, skillId: event.target.value.toLowerCase() } })
                      }
                    />
                  </label>
                </div>
                <label className="field">
                  <span>Описание навыка</span>
                  <textarea
                    required
                    maxLength={2_000}
                    rows={2}
                    value={editor.form.skillDescription}
                    onChange={(event) =>
                      setEditor({ ...editor, form: { ...editor.form, skillDescription: event.target.value } })
                    }
                  />
                </label>
                <label className="field">
                  <span>Метки через запятую</span>
                  <input
                    required
                    maxLength={600}
                    value={editor.form.tags}
                    onChange={(event) => setEditor({ ...editor, form: { ...editor.form, tags: event.target.value } })}
                  />
                </label>
                <label className="field">
                  <span>Примеры по одному на строку</span>
                  <textarea
                    maxLength={4_000}
                    rows={3}
                    value={editor.form.examples}
                    onChange={(event) =>
                      setEditor({ ...editor, form: { ...editor.form, examples: event.target.value } })
                    }
                  />
                </label>
              </details>
              <details
                className="eval-form-section a2a-advanced"
                open={
                  !!editor.endpointId ||
                  editor.form.knowledgeCollectionIds.length > 0 ||
                  editor.form.fileArtifactsEnabled
                }
              >
                <summary>
                  Данные, файлы и уведомления
                  {editor.form.knowledgeCollectionIds.length
                    ? ` · коллекций ${editor.form.knowledgeCollectionIds.length}`
                    : ""}
                </summary>
                <div className="a2a-checks">
                  <label>
                    <input
                      type="checkbox"
                      checked={editor.form.streamingEnabled}
                      onChange={(event) =>
                        setEditor({ ...editor, form: { ...editor.form, streamingEnabled: event.target.checked } })
                      }
                    />
                    <span>
                      <strong>Потоковая передача SSE</strong>
                      <small>Подписка на ответы и события задач</small>
                    </span>
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={editor.form.pushNotificationsEnabled}
                      onChange={(event) =>
                        setEditor({
                          ...editor,
                          form: { ...editor.form, pushNotificationsEnabled: event.target.checked },
                        })
                      }
                    />
                    <span>
                      <strong>Push-уведомления</strong>
                      <small>{pushEditorHelp(snapshot,pushAccess.enabled)}</small>
                    </span>
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={editor.form.fileArtifactsEnabled}
                      onChange={(event) =>
                        setEditor({ ...editor, form: { ...editor.form, fileArtifactsEnabled: event.target.checked } })
                      }
                    />
                    <span>
                      <strong>Вложения</strong>
                      <small>Данные base64, без внешних ссылок</small>
                    </span>
                  </label>
                </div>
                <div className="a2a-checks">
                  <label>
                    <input
                      type="checkbox"
                      checked={editor.form.inputModes.includes("text/plain")}
                      onChange={(event) => updateMode("text/plain", event.target.checked)}
                    />
                    <span>
                      <strong>text/plain</strong>
                      <small>Обычный текст</small>
                    </span>
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={editor.form.inputModes.includes("application/json")}
                      onChange={(event) => updateMode("application/json", event.target.checked)}
                    />
                    <span>
                      <strong>application/json</strong>
                      <small>Встроенные данные</small>
                    </span>
                  </label>
                </div>
                {editor.form.fileArtifactsEnabled && (
                  <div className="eval-form__grid">
                    <label className="field">
                      <span>Входные форматы MIME через запятую</span>
                      <input
                        disabled={!editor.form.fileArtifactsEnabled}
                        placeholder="image/png, application/pdf"
                        value={editor.form.fileInputModes}
                        onChange={(event) =>
                          setEditor({ ...editor, form: { ...editor.form, fileInputModes: event.target.value } })
                        }
                      />
                    </label>
                    <label className="field">
                      <span>Выходные форматы MIME через запятую</span>
                      <input
                        disabled={!editor.form.fileArtifactsEnabled}
                        placeholder="image/png, application/pdf"
                        value={editor.form.fileOutputModes}
                        onChange={(event) =>
                          setEditor({ ...editor, form: { ...editor.form, fileOutputModes: event.target.value } })
                        }
                      />
                    </label>
                  </div>
                )}
                <div className="a2a-collections">
                  <span>Коллекции знаний</span>
                  {collections.length ? (
                    collections.map((collection) => (
                      <label key={collection.id}>
                        <input
                          type="checkbox"
                          checked={editor.form.knowledgeCollectionIds.includes(collection.id)}
                          onChange={(event) => updateCollection(collection.id, event.target.checked)}
                        />
                        <span>
                          <strong>{collection.name}</strong>
                          <small>
                            {collection.readyDocuments}/{collection.documentCount} документов готовы
                          </small>
                        </span>
                      </label>
                    ))
                  ) : (
                    <small>Коллекций в проекте нет</small>
                  )}
                </div>
              </details>
              <details className="eval-form-section a2a-advanced">
                <summary>Приоритет и лимиты</summary>
                <div className="a2a-policy-grid">
                  <label className="field">
                    <span>Приоритет</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={editor.form.priority}
                      onChange={(event) =>
                        setEditor({ ...editor, form: { ...editor.form, priority: Number(event.target.value) } })
                      }
                    />
                  </label>
                  <label className="field">
                    <span>Лимит символов</span>
                    <input
                      type="number"
                      min={1_000}
                      max={100_000}
                      value={editor.form.maxInputCharacters}
                      onChange={(event) =>
                        setEditor({
                          ...editor,
                          form: { ...editor.form, maxInputCharacters: Number(event.target.value) },
                        })
                      }
                    />
                  </label>
                  <label className="field">
                    <span>Лимит активных задач</span>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={editor.form.maxActiveTasks}
                      onChange={(event) =>
                        setEditor({ ...editor, form: { ...editor.form, maxActiveTasks: Number(event.target.value) } })
                      }
                    />
                  </label>
                  <label className="field">
                    <span>Размер файла, байт</span>
                    <input
                      type="number"
                      min={1_024}
                      max={2_000_000}
                      disabled={!editor.form.fileArtifactsEnabled}
                      value={editor.form.maxFileBytes}
                      onChange={(event) =>
                        setEditor({ ...editor, form: { ...editor.form, maxFileBytes: Number(event.target.value) } })
                      }
                    />
                  </label>
                  <label className="field">
                    <span>Лимит файлов</span>
                    <input
                      type="number"
                      min={1}
                      max={8}
                      disabled={!editor.form.fileArtifactsEnabled}
                      value={editor.form.maxFiles}
                      onChange={(event) =>
                        setEditor({ ...editor, form: { ...editor.form, maxFiles: Number(event.target.value) } })
                      }
                    />
                  </label>
                </div>
              </details>
              {agentTaken && (
                <p className="form-error" role="alert">
                  Для этого агента уже создано подключение. Выберите другого агента.
                </p>
              )}
              {skillTaken && (
                <p className="form-error" role="alert">
                  Идентификатор навыка уже занят. Измените его в публичной карточке или очистите поле для
                  автоматического выбора.
                </p>
              )}
              {!snapshot?.enabled && (
                <p className="a2a-form-note">Настройки сохранятся. Приём внешних задач пока выключен.</p>
              )}
              {error ? (
                <p className="form-error" role="alert">
                  {error}
                </p>
              ) : null}
              <div className="dialog-actions">
                <button className="button button--secondary" type="button" onClick={closeEditor}>
                  Отмена
                </button>
                <button
                  className="button button--primary"
                  type="submit"
                  disabled={busyKey === "save" || agentTaken || skillTaken || !editor.form.agentId}
                >
                  {busyKey === "save" ? "Сохраняем…" : editor.endpointId ? "Сохранить" : "Создать и выдать токен"}
                </button>
              </div>
            </form>
          </div>
        </ModalLayer>
      ) : null}

      {remoteEditor && canDesign ? <ModalLayer className="eval-modal" labelledBy="a2a-remote-editor-title" onClose={closeRegistration}>
        <div className="eval-modal__surface a2a-editor a2a-remote-editor">
          <header><div><h2 id="a2a-remote-editor-title">Новый outbound peer</h2><p>Discovery Agent Card и фиксированный transport boundary</p></div><button className="icon-button" type="button" aria-label="Закрыть" onClick={closeRegistration} disabled={registering}><Icon name="close" /></button></header>
          <form className="eval-form" onSubmit={saveRemote} aria-busy={registering}>
            <fieldset disabled={registering} className="a2a-registration">
            <label className="field"><span>Agent Card URL</span><input required autoFocus inputMode="url" placeholder="https://peer.example/.well-known/agent-card.json" value={remoteEditor.agentCardUrl} onChange={(event) => setRemoteEditor({ ...remoteEditor, agentCardUrl: event.target.value })} /></label>
            <div className="eval-form__grid">
              <label className="field"><span>Название (необязательно)</span><input maxLength={120} placeholder="из Agent Card" value={remoteEditor.name} onChange={(event) => setRemoteEditor({ ...remoteEditor, name: event.target.value })} /></label>
              <label className="field"><span>Skill ID (необязательно)</span><input maxLength={128} placeholder="первый skill из Agent Card" value={remoteEditor.skillId} onChange={(event) => setRemoteEditor({ ...remoteEditor, skillId: event.target.value })} /></label>
            </div>
            <section className="eval-form-section"><header><div><strong>Transport authorization</strong><small>Credentials шифруются; delegated OAuth trust может создать только admin</small></div></header>
              <label className="field"><span>Режим</span><select value={remoteEditor.authMode} onChange={(event) => setRemoteEditor({ ...remoteEditor, authMode: event.target.value as A2ARemoteAuthMode })}><option value="none">Public / no auth</option><option value="bearer">Static bearer</option>{canAdmin ? <option value="oauth2_token_exchange">OAuth 2.0 token exchange (RFC 8693)</option> : null}</select></label>
              {remoteEditor.authMode === "bearer" ? <label className="field"><span>Bearer token</span><input required type="password" autoComplete="new-password" value={remoteEditor.bearerToken} onChange={(event) => setRemoteEditor({ ...remoteEditor, bearerToken: event.target.value })} /></label> : null}
              {remoteEditor.authMode === "oauth2_token_exchange" ? <>
                <div className="eval-form__grid"><label className="field"><span>Token endpoint</span><input required inputMode="url" placeholder="https://idp.example/oauth/token" value={remoteEditor.tokenUrl} onChange={(event) => setRemoteEditor({ ...remoteEditor, tokenUrl: event.target.value })} /></label><label className="field"><span>Audience</span><input placeholder="https://peer.example" value={remoteEditor.audience} onChange={(event) => setRemoteEditor({ ...remoteEditor, audience: event.target.value })} /></label></div>
                <label className="field"><span>Scopes через пробел или запятую</span><input placeholder="a2a.invoke" value={remoteEditor.scopes} onChange={(event) => setRemoteEditor({ ...remoteEditor, scopes: event.target.value })} /></label>
                <div className="eval-form__grid"><label className="field"><span>Client ID</span><input required autoComplete="username" value={remoteEditor.clientId} onChange={(event) => setRemoteEditor({ ...remoteEditor, clientId: event.target.value })} /></label><label className="field"><span>Client secret</span><input required type="password" autoComplete="new-password" value={remoteEditor.clientSecret} onChange={(event) => setRemoteEditor({ ...remoteEditor, clientSecret: event.target.value })} /></label></div>
              </> : null}
            </section>
            <div className="a2a-policy-grid"><label className="field"><span>Max response bytes</span><input required type="number" min={65_536} max={4_194_304} value={remoteEditor.maxResponseBytes} onChange={(event) => setRemoteEditor({ ...remoteEditor, maxResponseBytes: Number(event.target.value) })} /></label></div>
            <div className="a2a-checks"><label><input type="checkbox" checked={remoteEditor.allowFileArtifacts} onChange={(event) => setRemoteEditor({ ...remoteEditor, allowFileArtifacts: event.target.checked })} /><span><strong>File artifacts</strong><small>Принимать только inline raw parts; URL не скачивать</small></span></label><label><input type="checkbox" checked={remoteEditor.enabled} onChange={(event) => setRemoteEditor({ ...remoteEditor, enabled: event.target.checked })} /><span><strong>Peer enabled</strong><small>Разрешить outbound invoke после discovery</small></span></label></div>
            <p className="a2a-form-note"><Icon name="shield" size={15} />HTTPS обязателен. Loopback HTTP доступен только при отдельной server policy; private, link-local и redirect targets блокируются. Token endpoint delegated OAuth является admin-approved trust boundary.</p>
            </fieldset>
            {registrationError ? <p className="form-error" role="alert">{registrationError}</p> :
              !canRegister && <p className="form-error" role="alert">Проверьте разрешение проекта и откройте форму заново.</p>}
            <div className="dialog-actions"><button className="button button--secondary" type="button" onClick={closeRegistration} disabled={registering}>Отмена</button><button className="button button--primary" type="submit" disabled={registering || !canRegister}>{registering ? "Проверяем Agent Card…" : "Discover и сохранить"}</button></div>
          </form>
        </div>
      </ModalLayer> : null}

      {invokeRemote && <A2ASendDialog key={invokeRemote.id} remote={invokeRemote}
        canSend={currentForm && canSend(invokeRemote)} policyRevision={formRevision}
        previous={previousMessages.current.get(invokeRemote.id)}
        remember={id => {
          if (id) previousMessages.current.set(invokeRemote.id, id);
          else previousMessages.current.delete(invokeRemote.id);
        }}
        onClose={() => setInvokeRemote(null)}
        onRecorded={() => { void load(); void onChanged().catch(() => {}); }}
      />}

      {secret ? (
        <ModalLayer className="eval-modal" labelledBy="a2a-secret-title" onClose={() => setSecret(null)}>
          <div className="eval-modal__surface a2a-secret">
            <header>
              <div>
                <h2 id="a2a-secret-title">Сохраните токен доступа</h2>
                <p>После закрытия АГАТ больше не покажет его целиком</p>
              </div>
              <Icon name="shield" size={23} />
            </header>
            <div>
              <p>Передавайте токен только доверенному клиенту A2A по защищённому каналу.</p>
              {error && <p role="alert">{error}</p>}
              <textarea
                readOnly
                onFocus={(event) => event.currentTarget.select()}
                rows={3}
                value={secret.accessToken}
                aria-label="Новый токен A2A"
              />
              <button
                className="button button--primary"
                type="button"
                onClick={() => void copyValue("secret", secret.accessToken)}
              >
                <Icon name={copied === "secret" ? "check" : "publish"} size={16} />
                {copied === "secret" ? "Токен скопирован" : "Скопировать токен"}
              </button>
            </div>
            <footer>
              <button className="button button--secondary" type="button" onClick={() => setSecret(null)}>
                Токен сохранён
              </button>
            </footer>
          </div>
        </ModalLayer>
      ) : null}
    </main>
  );
}
