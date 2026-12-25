import { useLayoutEffect, useRef, useState } from "react";

import type { CreateCredentialRequest, CredentialSummary, CredentialType, McpToolRisk } from "../types";
import { api, ApiError } from "../lib/api";
import { activeProjectId, subscribeLocalSession } from "../lib/auth";
import { connectionIsCurrent } from "../lib/connectionDirectory";
import { expiryInstant, localExpiry } from "../lib/credentialExpiry";
import { useModalFocus } from "../hooks/useModalFocus";
import { useRecoveryTarget } from "../hooks/useRecoveryTarget";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";

interface CredentialsDialogProps {
  credentials: CredentialSummary[];
  projectId: string;
  onClose: () => void;
  onChanged: (items?: CredentialSummary[]) => void;
}

export function CredentialsDialog({ credentials, projectId, onClose, onChanged }: CredentialsDialogProps) {
  const recoveryId = useRecoveryTarget().get("credentials");
  const requestAction = useActionDialog();
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [saved, setSaved] = useState(0);
  const [notice, setNotice] = useState("");
  const [sameSession] = useState(connectionIsCurrent);
  const [editing, setEditing] = useState<CredentialSummary | null>(() => credentials.find(item => item.id === recoveryId) ?? null);
  const [conflict, setConflict] = useState<CredentialSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [reloadReason, setReloadReason] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Pin the revision at selection time. A background refresh may invalidate
  // the draft but must never supply a new revision to an old form.
  const latest = editing && credentials.find(item => item.id === editing.id);
  const changed = editing && (latest?.updatedAt !== editing.updatedAt || !!latest?.invalidScope !== !!editing.invalidScope);
  const stale = editing && (changed || (conflict?.id === editing.id && conflict.updatedAt === editing.updatedAt
    && !!conflict.invalidScope === !!editing.invalidScope));
  const current = () => sameSession() && projectId === activeProjectId();

  useModalFocus(true, dialog, onClose);
  useLayoutEffect(() => () => { pending.current?.abort(); }, []);
  useLayoutEffect(() => {
    const close = () => {
      pending.current?.abort();
      onClose();
    };
    const session = subscribeLocalSession(close);
    window.addEventListener("hashchange", close);
    return () => {
      session();
      window.removeEventListener("hashchange", close);
    };
  }, [onClose]);

  function select(item: CredentialSummary | null) {
    if (pending.current) return;
    setError(null);
    setNotice("");
    setEditing(item);
  }

  async function run(target?: CredentialSummary | null, action?: (signal: AbortSignal) => Promise<unknown>, keepOpen = false) {
    if (pending.current || !current()) return;
    const controller = new AbortController();
    setNotice("");
    pending.current = controller;
    setBusy(true);
    setError(null);
    try {
      // In legacy mode the overview can be public even when credential
      // operations require the administrator. Only retry an explicit read.
      const { credentials: items } = await api.credentials(controller.signal, !action);
      if (controller.signal.aborted || !current()) return;
      if (!action) {
        setEditing(null);
        setReloadReason(null);
        onChanged(items);
        return;
      }
      if (target) {
        const actual = items.find(item => item.id === target.id);
        if (!actual || actual.updatedAt !== target.updatedAt || !!actual.invalidScope !== !!target.invalidScope) {
          setEditing(target);
          setConflict(target);
          onChanged(items);
          return;
        }
      }
      await action(controller.signal);
      if (controller.signal.aborted || !current()) return;
      if (keepOpen) {
        setEditing(null);
        setSaved((count) => count + 1);
        setNotice("Секрет сохранён.");
      } else onClose();
      onChanged();
    } catch (reason) {
      if (controller.signal.aborted || !current()) return;
      if (reason instanceof ApiError && reason.status === 401) {
        setReloadReason("Подтвердите доступ, затем заново выберите запись и введите секрет.");
      } else if (!action) {
        setReloadReason("Не удалось обновить список. Проверьте доступ и повторите чтение.");
      } else if (target && reason instanceof ApiError && (reason.code === "CREDENTIAL_REVISION_CONFLICT" || reason.status === 404)) {
        setEditing(target);
        setConflict(target);
        onChanged();
      } else if (reason instanceof ApiError && reason.status >= 400 && reason.status < 500) {
        setError(reason.message);
      } else {
        setReloadReason("Не удалось подтвердить результат. Сверьте список реквизитов перед повтором.");
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function remove(credential: CredentialSummary) {
    const decision = await requestAction({
      title: "Удалить реквизиты?",
      description: credential.invalidScope ? "Область действия повреждена. Удаление исключит восстановление этой записи."
        : credential.scope.kind === "mcp" ? "Ключ ограничен инструментами MCP. Проверьте выбранную версию."
          : "Ключ действует во всём проекте. Подключения с этим ключом могут потерять доступ.",
      subject: credential.name,
      subjectLabel: "Реквизиты",
      impact: `Последнее изменение — ${credential.updatedAt.replace("T", " ").replace("Z", " UTC")}. Ключ и его ограничения будут удалены безвозвратно.`,
      recovery: "Создайте ключ заново и привяжите его к нужным подключениям.",
      confirmLabel: "Удалить",
      tone: "danger",
    });
    if (!decision.confirmed || !dialog.current?.open) return;
    await run(credential, signal => api.deleteCredential(credential, signal));
  }

  function save(payload: CreateCredentialRequest) {
    if (stale) return;
    void run(editing, signal => editing
      ? api.updateCredential(editing.id, { ...payload, expectedUpdatedAt: editing.updatedAt, expectedInvalidScope: !!editing.invalidScope }, signal)
      : api.createCredential(payload, signal), true);
  }

  return (
    <dialog className="run-dialog credentials-dialog" ref={dialog} aria-labelledby="credentials-dialog-title" onCancel={onClose}>
      <section>
        <header>
          <div><h2 id="credentials-dialog-title">Секреты проекта</h2></div>
          <button className="icon-button" type="button" aria-label="Закрыть" onClick={onClose}><Icon name="close" size={18} /></button>
        </header>
        <div className="credentials-dialog__body">
          <section className="credentials-list" aria-label="Сохранённые реквизиты">
            <header><strong>Сохранённые</strong><span>{credentials.length}</span></header>
            {credentials.length === 0 ? <p>Здесь появятся ключи проекта. Значения шифруются перед записью.</p> : null}
            {credentials.map(credential => (
              <article className={editing?.id === credential.id ? "is-selected" : ""} key={credential.id}>
                <span><Icon name="shield" size={17} /></span>
                <button type="button" disabled={busy || !!reloadReason} onClick={() => select(credential)}>
                  <strong>{credential.name}</strong>
                  <small>{credential.type === "http_header" ? "HTTP" : "Bearer"} · {credential.invalidScope
                    ? "Требуется восстановление"
                    : credential.scope.kind === "mcp" ? "MCP · " + credential.scope.serverNamespaces.join(", ") : "Весь проект"}</small>
                </button>
                <button className="icon-button" type="button" aria-label={"Удалить " + credential.name} disabled={busy || !!reloadReason}
                  onClick={() => void remove(credential)}><Icon name="trash" size={15} /></button>
              </article>
            ))}
          </section>
          {reloadReason ? (
            <section className="credentials-form">
              <div className="dialog-error" role="alert">{reloadReason}</div>
              <button type="button" className="button button--primary" disabled={busy}
                onClick={() => void run()}>Обновить список</button>
            </section>
          ) : stale ? (
            <section className="credentials-form">
              <h3>{editing.name}</h3>
              <div className="dialog-error" role="alert">{latest
                ? "Реквизиты изменились. Проверьте новую версию перед повтором. Для замены введите секрет заново."
                : "Реквизиты больше недоступны. Выберите другую запись."}</div>
              {latest && changed
                ? <button type="button" className="button button--primary" disabled={busy} onClick={() => select(latest)}>Загрузить изменения</button>
                : <button type="button" className="button button--primary" onClick={() => void run()}>Обновить список</button>}
              <button type="button" className="button button--secondary" onClick={() => select(null)}>Отмена</button>
            </section>
          ) : (
            <CredentialForm key={editing?.id ?? "new" + saved} notice={notice} editing={editing} busy={busy} error={error} save={save} cancel={() => select(null)} />
          )}
        </div>
      </section>
    </dialog>
  );
}

const allRisks: McpToolRisk[] = ["read", "write", "destructive", "unknown"];
const terms = (text: string) => text.split(/[\s,]+/).filter(Boolean);

function CredentialForm({ editing, busy, error, save, cancel, notice }: {
  notice: string;
  editing: CredentialSummary | null;
  busy: boolean;
  error: string | null;
  save: (payload: CreateCredentialRequest) => void;
  cancel: () => void;
}) {
  const scope = editing?.scope.kind === "mcp" ? editing.scope : null;
  const [name, setName] = useState(editing?.name ?? "");
  const [type, setType] = useState<CredentialType>(editing?.type ?? "http_header");
  // The summary contains field names only, not the actual HTTP header.
  const [headerName, setHeaderName] = useState(editing ? "" : "Authorization");
  const [secret, setSecret] = useState("");
  const [kind, setKind] = useState<"project" | "mcp">(scope ? "mcp" : "project");
  const [namespaces, setNamespaces] = useState(scope?.serverNamespaces.join(", ") ?? "");
  const [patterns, setPatterns] = useState(scope?.toolPatterns.join(", ") ?? "*");
  const [risks, setRisks] = useState(scope?.risks ?? allRisks);
  const [catalog, setCatalog] = useState(scope?.allowCatalog ?? true);
  const [expiry, setExpiry] = useState(() => localExpiry(scope?.expiresAt ?? null));
  const [confirmed, setConfirmed] = useState(false);
  const expiresAt = expiryInstant(expiry, scope?.expiresAt ?? null);
  const requiresReview = editing?.invalidScope || (scope && kind === "project");
  const invalid = !name.trim() || !secret || (type === "http_header" && !headerName.trim())
    || (requiresReview && !confirmed) || (kind === "mcp" && (!terms(namespaces).length || !terms(patterns).length
      || !risks.length || expiresAt === undefined));

  return (
    <form className="credentials-form" onSubmit={event => {
      event.preventDefault();
      if (busy || invalid || (kind === "mcp" && expiresAt === undefined)) return;
      const data: CreateCredentialRequest["data"] = type === "http_header" ? { headerName, headerValue: secret } : { apiKey: secret };
      setSecret("");
      save({ name, type, data, scope: kind === "mcp" ? {
        kind, serverNamespaces: terms(namespaces), toolPatterns: terms(patterns), risks, allowCatalog: catalog, expiresAt: expiresAt ?? null,
      } : { kind, serverNamespaces: [], toolPatterns: [], risks: allRisks, allowCatalog: true, expiresAt: null } });
    }}>
      {notice && <p role="status">{notice}</p>}
      <h3>{editing?.invalidScope ? "Восстановить доступ" : editing ? "Заменить секрет" : "Новый ключ"}</h3>
      {editing?.invalidScope ? (
        <div role="alert" className="dialog-error">Ограничения повреждены. Доступ закрыт. Задайте область, срок и значение заново.</div>
      ) : <p>Сохранённое значение нельзя прочитать в браузере.</p>}
      <fieldset disabled={busy} className="credential-fields" onChange={() => setConfirmed(false)}>
        <label className="field"><span>Название</span><input required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></label>
        <label className="field"><span>Тип</span>
          <select value={type} onChange={event => { setType(event.target.value as CredentialType); setSecret(""); }}>
            <option value="http_header">Заголовок HTTP</option>
            <option value="api_key">Ключ API · Bearer</option>
          </select>
        </label>
        {type === "http_header" && <label className="field"><span>Имя заголовка</span>
          <input required maxLength={80} value={headerName} placeholder="X-API-Key" onChange={event => setHeaderName(event.target.value)} />
          {editing && <small className="field-hint">Введите имя заново. Прежнее имя скрыто.</small>}
        </label>}
        <label className="field"><span>{editing ? "Новое значение" : "Секрет"}</span>
          <input required type="password" autoComplete="new-password" maxLength={8_000} value={secret} onChange={event => setSecret(event.target.value)} />
        </label>
        <label className="field"><span>Область действия</span>
          <select value={kind} onChange={event => setKind(event.target.value as "project" | "mcp")}>
            <option value="project">Весь проект · HTTP и MCP</option>
            <option value="mcp">Только выбранные инструменты MCP</option>
          </select>
        </label>
        {kind === "mcp" && <>
          <label className="field"><span>Префиксы MCP</span>
            <input required value={namespaces} placeholder="crm, billing" onChange={event => setNamespaces(event.target.value)} />
            <small className="field-hint">Точные имена через запятую без подстановок.</small>
          </label>
          <label className="field"><span>Шаблоны инструментов</span>
            <input required value={patterns} placeholder="find_*, update_customer" onChange={event => setPatterns(event.target.value)} />
          </label>
          <fieldset className="credential-scope-risks">
            <legend>Разрешённые классы риска</legend>
            {allRisks.map(risk => (
              <label key={risk}><input type="checkbox" checked={risks.includes(risk)} onChange={event => {
                const selected = event.target.checked;
                setRisks(previous => selected ? [...previous, risk] : previous.filter(item => item !== risk));
              }} />{risk}</label>
            ))}
          </fieldset>
          <label className="field"><span>Действует до · {Intl.DateTimeFormat().resolvedOptions().timeZone}</span>
            <input type="datetime-local" step="0.001" value={expiry} aria-invalid={expiresAt === undefined}
              onChange={event => setExpiry(event.target.value)} />
            {expiresAt === undefined
              ? <small role="alert" className="dialog-error">Такого местного времени нет. Выберите другое.</small>
              : <small className="field-hint">{expiresAt ? "UTC · " + expiresAt : "Без ограничения срока"}</small>}
          </label>
          <label className="credential-scope-toggle"><input type="checkbox" checked={catalog}
            onChange={event => setCatalog(event.target.checked)} />Передавать ключ при чтении каталога</label>
        </>}
      </fieldset>
      {requiresReview && <label className="credential-scope-toggle">
        <input type="checkbox" required checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />
        {kind === "project" ? "Разрешаю доступ во всём проекте без ограничения срока" : "Я проверил новые ограничения и срок"}
      </label>}
      {error && <div className="dialog-error" role="alert"><Icon name="warning" size={16} />{error}</div>}
      <footer>
        {editing ? <button className="button button--secondary" type="button" disabled={busy} onClick={cancel}>Отмена</button> : <span />}
        <button className="button button--primary" type="submit" disabled={busy || !!invalid}>
          {busy ? "Сохранение…" : editing?.invalidScope ? "Восстановить" : editing ? "Заменить" : "Создать"}
        </button>
      </footer>
    </form>
  );
}
