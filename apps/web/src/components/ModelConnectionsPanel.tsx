import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../lib/api";
import { ConnectionDirectoryButton } from "./ConnectionDirectory";
import { ModelPermissionButton } from "./ModelTransferPermission";
import { ModelCallHistory, ProjectSpend, type JournalPage } from "./ModelCallHistory";
import { splitSpend, usd } from "./model-cost";
import { useModelEditContext } from "./model-edit-context";
import { ModelTariffEditor } from "./ModelTariffEditor";
import { ModelBudgetEditor, confirmsLimits, projectLimits } from "./ModelBudgetEditor";
import type { ModelArchiveChange, ModelBudget, ModelRegistry, OpenRouterFormat } from "../types";
import { answerFormatLabel } from "../lib/connectionLabels";
import { ArchiveButton, RestoreModel } from "./ModelArchive";
import { connectionIsCurrent } from "../lib/connectionDirectory";
import type { CatalogCheck } from "../lib/modelCatalog";
import { ModelCatalog } from "./ModelCatalog";
import "./model-connections.css";

const fixed: Record<string,string> = { openrouter:"https://openrouter.ai/api/v1", anthropic:"https://api.anthropic.com/v1" };
const micros = (data:FormData,name:string) => Math.round(Number(data.get(name))*1e6);
const failure = (e:unknown) => e instanceof Error ? e.message : "Не удалось выполнить запрос";

type Connection = ModelRegistry["connections"][number];
type FormatConfirmation={
  id:string|null; name:string; model:string; upstream:string; format:OpenRouterFormat|undefined;
};
const formats=["json_schema","answer_tool"] as const;
function matchesFormat(c:Partial<Connection>,expected:FormatConfirmation) {
  return c.provider==="openrouter" && c.name===expected.name && c.endpoint===fixed.openrouter
    && c.model===expected.model && c.upstream===expected.upstream && c.revision===1
    && c.answerFormat===expected.format && c.enabled===true && c.hasKey===true && !c.archive
    && c.id===expected.id && c.reference==="connection:"+expected.id;
}

// Retain only the expected public fields for a subsequent registry refresh.
function confirmation(result:unknown,data:FormData,format:OpenRouterFormat|undefined,previous:ModelRegistry) {
  const created=result as Partial<Connection>|null;
  const id=created?.id;
  const expected:FormatConfirmation={
    id:null,name:String(data.get("name")).trim(),model:String(data.get("model")).trim(),
    upstream:String(data.get("upstream")).trim(),format,
  };
  if (created && typeof id==="string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
      && !previous.connections.some(c=>c.id===id) && matchesFormat(created,{...expected,id})) expected.id=id;
  return expected;
}
type KnownRevision = {
  revision: number;
  expected?: { enabled: boolean; hasKey: boolean; requiresKey?: boolean };
};
function matchesRevision(c: Connection | undefined, {revision,expected}: KnownRevision) {
  if (!c || !Number.isSafeInteger(c.revision) || c.revision<revision) return false;
  return c.revision>revision || !expected || (c.enabled===expected.enabled && c.hasKey===expected.hasKey
    && c.archive?.requiresKey===expected.requiresKey);
}
const remoteKey = (remote: ModelRegistry["remotes"][number]) =>
  JSON.stringify([remote.id, remote.cardSha256, remote.endpoint, remote.skillId, remote.tenant, remote.skill]);
function addresses(registry: ModelRegistry | undefined, provider: string) {
  return (registry?.endpoints ?? []).filter(url => URL.canParse(url)
    && (fixed[provider] ? url === fixed[provider] : !Object.values(fixed).includes(url)));
}

type Editor = { id: string; revision: number; mode: "limits" | "key" | "tariff" | "restore" };
const number = new Intl.NumberFormat("ru-RU");

function TokenLimits({ connection }: { connection?: Connection }) {
  const hint = useId();
  const [windowSize, setWindowSize] = useState(String(connection?.contextWindow ?? 16384));
  const [reply, setReply] = useState(String(connection?.maxTokens ?? 1024));
  const available = Number(windowSize) - Number(reply);
  const invalid = available <= 0;
  return <div className="connection-limits">
    <label className="field"><span>Окно контекста, токенов</span>
      <input type="number" name="contextWindow" min={2} max={2000000} required value={windowSize}
        aria-describedby={hint} onChange={event => setWindowSize(event.target.value)} />
    </label>
    <label className="field"><span>Лимит токенов ответа</span>
      <input type="number" name="maxTokens" min={1} max={Math.max(1, Math.min(32768, Number(windowSize) - 1))} required
        value={reply} aria-invalid={invalid} aria-describedby={hint} onChange={event => setReply(event.target.value)} />
    </label>
    <p id={hint} aria-live="polite" className={invalid ? "form-error" : undefined}>
      {invalid ? "Лимит ответа должен быть меньше окна контекста."
        : available <= 544 ? "После резерва не хватит места даже на служебные данные."
        : "На запрос и служебные данные останется " + number.format(available) + " токенов. Укажите окно, настроенное на сервере."}
    </p>
  </div>;
}

function checkedPage(data:ModelRegistry, page:JournalPage) {
  const {held,cursors}=page;
  const {calls,nextBefore,callFilter}=data;
  if (!Array.isArray(data.connections) || data.connections.some(c=>c.archive!==undefined && (
    !c.archive || c.enabled!==false || c.hasKey!==false || !Number.isFinite(Date.parse(c.archive.at))
    || typeof c.archive.requiresKey!=="boolean" || (c.provider==="a2a" ? c.archive.requiresKey : !c.local && !c.archive.requiresKey)
  ))) throw new Error("Не удалось проверить состояние архива. Обновите данные.");
  // A pre-pagination coordinator can ignore a cursor and return the newest
  // calls. Accept that legacy response only on the unfiltered first page.
  const legacy = callFilter === undefined && !held && !cursors.length && nextBefore == null;
  if (!Array.isArray(calls) || calls.length > 30 || (!legacy && callFilter !== (held ? "held" : "all"))
      || (nextBefore != null && (!nextBefore || nextBefore !== calls.at(-1)?.id))
      || calls.some(c=>cursors.includes(c.id) || (held && !(c.charged_micros>0
        && ["reserved","unknown","failed_unknown"].includes(c.status))))) {
    throw new Error("Не удалось проверить страницу журнала. Обновите данные.");
  }
  return data;
}

export function ModelConnectionsPanel({onChanged, canReadConnections}:{onChanged:()=>Promise<void>; canReadConnections:boolean}) {
  const [registry,setRegistry] = useState<ModelRegistry>();
  const limits=registry && projectLimits(registry);
  const savedLimits=useRef<ModelBudget|null>(null);
  const rejectedBudget=useRef(-1);
  const [budgetForm,setBudgetForm]=useState(0);
  const [catalog,setCatalog] = useState<CatalogCheck>();
  const [needsReload,setNeedsReload] = useState(false);
  const [currentSession] = useState(connectionIsCurrent);
  const checkEdit=useModelEditContext();
  const pendingFormat=useRef<FormatConfirmation|null>(null);
  const catalogRequest = useRef<AbortController | null>(null);
  const minimumRevisions = useRef(new Map<string,KnownRevision>());
  const [page,setPage] = useState<JournalPage>({held:false,cursors:[]});
  const [provider,setProvider] = useState("ollama");
  const [answerFormat,setAnswerFormat]=useState<OpenRouterFormat|"">("");
  const formatHint=useId();
  const supportedFormats=formats.filter(f=>Array.isArray(registry?.openRouterFormats) && registry.openRouterFormats.includes(f));
  const formatLost=answerFormat!=="" && !supportedFormats.includes(answerFormat);
  // null marks a lost selection. Reappearing after a refresh requires explicit selection.
  const [endpoint,setEndpoint] = useState<string | null>("");
  const [open,setOpen] = useState(false);
  const [busy,setBusy] = useState(false);
  const [outdated, setOutdated] = useState(false);
  const locked = busy || outdated;
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  function edit(c: Connection, mode: Editor["mode"]) {
    setEditor({ id: c.id, revision: c.revision, mode });
    setNotice("");
    setError("");
  }
  useEffect(()=>{
    const controller = new AbortController();
    api.modelRegistry(controller.signal).then(data=>{if(!controller.signal.aborted) setRegistry(checkedPage(data,{held:false,cursors:[]}));})
      .catch(e=>{if(!controller.signal.aborted) setError(failure(e));});
    return ()=>{controller.abort(); catalogRequest.current?.abort();};
  },[]);
  function catalogAccessLost() {
    pendingFormat.current=null;
    setRegistry(undefined);
    setEditor(null);
    setOpen(false);
    setOutdated(true);
    setNeedsReload(true);
    setError("Сеанс или права доступа изменились. Обновите страницу, чтобы проверить доступ к подключениям.");
  }
  async function reloadRegistry(target = page, check?: () => void, signal?:AbortSignal) {
    try {
      check?.();
      const next = await api.modelRegistry(signal,target.held,target.cursors.at(-1),signal ? check : undefined);
      check?.();
      checkedPage(next,target);
      const floor=savedLimits.current ?? limits;
      if ((floor && !confirmsLimits(projectLimits(next),floor)) ||
          (rejectedBudget.current>=0 && (next.budgetRevision ?? -1)<=rejectedBudget.current)) {
        setOutdated(true);
        setError("Список не подтверждает текущие лимиты проекта. Повторите загрузку и сверьте значения.");
        return false;
      }
      // A lagging read must not unlock an older version even on manual refresh.
      if (minimumRevisions.current.size) {
        const byId = new Map(next.connections.map(item=>[item.id,item]));
        for (const [id,minimum] of minimumRevisions.current) {
          const current = byId.get(id);
          if (byId.size!==next.connections.length || !current || !matchesRevision(current,minimum)) {
            setOutdated(true);
            setError("Список не подтверждает новую версию подключения. Обновите данные.");
            return false;
          }
          if (current.revision>minimum.revision) minimumRevisions.current.set(id,{revision:current.revision});
        }
      }
      savedLimits.current=projectLimits(next);
      setRegistry(next);
      setPage(target);
      if (endpoint) {
        const available = provider === "a2a"
          ? next.remotes.some(r => remoteKey(r) === endpoint)
          : addresses(next, provider).includes(endpoint);
        if (!available) setEndpoint(null);
      }
      setOutdated(false);
      return next;
    } catch (error) {
      check?.();
      if (error instanceof ApiError && [401,403].includes(error.status)) {
        if (signal) {
          catalogAccessLost();
          return false;
        }
        setRegistry(undefined);
        setEditor(null);
        setOpen(false);
      }
      setOutdated(true);
      setError("Не удалось получить свежие данные. Повторите загрузку перед сохранением.");
      return false;
    }
  }
  async function perform(action?:()=>Promise<string|FormatConfirmation>,target = page, costChange = false) {
    if (busy || (action && outdated)) return;
    setCatalog(undefined);
    setBusy(true);setNotice("");setError("");
    try {
      const result=await action?.();
      if (typeof result==="string") setNotice(result);
      if (result && typeof result==="object") pendingFormat.current=result;
      const expected=pendingFormat.current;
      const updated=expected ? await reloadRegistry(target,checkEdit,AbortSignal.timeout(15000)) : await reloadRegistry(target);
      if (updated && expected) {
        pendingFormat.current=null;
        const matches=updated.connections.filter(c=>c.id===expected.id);
        if (expected.id && matches.length===1 && matchesFormat(matches[0]!,expected)) {
          setNotice("Подключение добавлено. Формат · "+answerFormatLabel(expected.format));
        } else setError("Сервер не подтвердил выбранный формат. Проверьте, появилось ли подключение в списке и какой формат указан.");
      } else if (!action && updated) setNotice("Журнал вызовов обновлён.");
      if (action) await onChanged();
    } catch(e) {
      if (!currentSession()) {catalogAccessLost(); return;}
      setError(failure(e));
      if (e instanceof ApiError && e.code === "MODEL_REVISION_CONFLICT") {
        if (!await reloadRegistry()) setError("Настройки изменились. Не удалось получить текущую версию. Повторите загрузку и сверьте значения.");
      } else if (costChange) {
        // A timeout or broken response can follow a successful commit.
        setOutdated(true);
        setError("Не удалось подтвердить изменение. Обновите журнал перед следующей попыткой. " + failure(e));
      }
    }
    finally {setBusy(false);}
  }
  async function checkCatalog(c:Connection, routes=false) {
    if (locked || catalogRequest.current || !currentSession()) return;
    const controller=new AbortController();
    const check=api.catalogContext(controller.signal);
    catalogRequest.current=controller;
    setBusy(true);
    setCatalog(undefined);
    setNotice("");
    setError("");
    try {
      let result:CatalogCheck|undefined;
      let problem="";
      try {
        result=await api.catalogModels(c,controller.signal,check,routes);
      } catch (e) {
        check();
        if (e instanceof ApiError && [401,403].includes(e.status) && e.code!=="MODEL_TRANSFER_POLICY") {
          catalogAccessLost();
          return;
        }
        problem=failure(e);
      }
      check();
      const refreshed=await reloadRegistry(page,check,controller.signal);
      check();
      if (!refreshed) return;
      const matches=refreshed.connections.filter(item=>item.id===c.id);
      const latest=matches[0];
      if (matches.length!==1 || !latest?.enabled || latest.archive || latest.revision!==c.revision
          || latest.provider!==c.provider || latest.model!==c.model || latest.endpoint!==c.endpoint
          || latest.inputMicros!==c.inputMicros || latest.outputMicros!==c.outputMicros
          || latest.upstream!==c.upstream || latest.answerFormat!==c.answerFormat || latest.consentReference!==c.consentReference) {
        setError("Настройки изменились. Проверьте подключение заново.");
      } else if (result) setCatalog(result);
      else setError(problem || "Не удалось проверить каталог.");
    } catch {
      if (!controller.signal.aborted) catalogAccessLost();
    } finally {
      if (catalogRequest.current===controller) {
        catalogRequest.current=null;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  }
  async function changeLimits(draft:ModelBudget) {
    if (locked || !limits || limits.budgetRevision!==draft.budgetRevision) return;
    setBusy(true);
    setCatalog(undefined);
    setError("");
    setNotice("");
    try {
      let conflict=false;
      try {
        await api.modelLimits(draft,checkEdit);
        savedLimits.current={...draft,budgetRevision:draft.budgetRevision+1};
      } catch (error) {
        checkEdit();
        if (error instanceof ApiError && [401,403].includes(error.status)) {
          catalogAccessLost();
          return;
        }
        if (!(error instanceof ApiError && error.status===409 && error.code==="MODEL_REVISION_CONFLICT")) {
          // After an uncertain write the next read may return the same
          // revision. Discard the pending values before allowing another edit.
          setBudgetForm(n=>n+1);
          setOutdated(true);
          setError("Не удалось подтвердить изменение лимитов. Повторите загрузку и сверьте значения перед новой попыткой.");
          return;
        }
        conflict=true;
        rejectedBudget.current=draft.budgetRevision;
      }
      const updated=await reloadRegistry(page,checkEdit,AbortSignal.timeout(15_000));
      if (!updated) return;
      if (conflict || updated.budgetRevision!==draft.budgetRevision+1) {
        setError("Лимиты проекта изменились. Сверьте значения и подтвердите заново.");
      } else setNotice("Лимиты обновлены.");
      await onChanged();
    } catch {
      if (!currentSession()) {catalogAccessLost();return;}
      setOutdated(true);
      setError("Не удалось обновить данные проекта. Повторите загрузку и сверьте лимиты.");
    } finally {setBusy(false);}
  }
  async function changeArchive(c: Connection, change: ModelArchiveChange, check: () => void) {
    if (locked) return;
    setCatalog(undefined);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      let problem = "";
      let uncertain = false;
      let minimum = c.revision+1;
      try {
        await api.changeModelArchive(c.id,c.revision,change,check);
      } catch (error) {
        if (error instanceof ApiError && [401,403].includes(error.status)) {
          setRegistry(undefined);
          setOpen(false);
          setEditor(null);
          setOutdated(true);
          setError("Для изменения подключения нужен доступ администратора проекта.");
          return;
        }
        if (error instanceof ApiError && error.code === "MODEL_REVISION_CONFLICT") {
          problem = "Версия подключения изменилась. Сверьте настройки.";
        } else {
          minimum = c.revision;
          uncertain = !(error instanceof ApiError && error.status === 400);
          problem = uncertain ? "Изменение не подтверждено. Проверьте состояние подключения перед повторной попыткой."
            : "Проверьте настройки подключения и доступность канала.";
        }
      }
      // A lost reply can follow a committed change. Never replay the write.
      check();
      minimumRevisions.current.set(c.id,{
        revision: minimum,
        expected: problem ? undefined : change.restore
          ? {enabled:true,hasKey:!!change.apiKey}
          : {enabled:false,hasKey:false,requiresKey:c.hasKey || (!c.local && c.provider!=="a2a")},
      });
      const updated = await reloadRegistry(page,check);
      if (updated) {
        const current = updated.connections.find(item=>item.id===c.id);
        if (!current || (uncertain && current.revision===c.revision)) {
          setOutdated(true);
          setError("Ответ не получен. Обновите данные и проверьте состояние подключения перед новой попыткой.");
        } else if (problem) setError(problem);
        else if (current.revision!==c.revision+1)
          setError("После запроса настройки изменились. Сверьте текущую версию.");
        else setNotice(change.restore ? "Подключение восстановлено и включено." : "Подключение в архиве. История и расходы сохранены.");
      }
      await onChanged();
    } catch {
      setOutdated(true);
      setError("Не удалось обновить данные проекта. Откройте список подключений заново.");
    } finally {
      setEditor(previous=>previous?.id===c.id ? null : previous);
      setBusy(false);
    }
  }
  const a2a = provider==="a2a";
  function chooseProvider(next: string) {
    setProvider(next);
    setAnswerFormat("");
    setEndpoint(next === "a2a" ? "" : addresses(registry, next)[0] ?? "");
  }
  const endpoints = addresses(registry, provider);
  const remote = registry?.remotes.find(r => remoteKey(r) === endpoint);
  const address = a2a ? remote?.endpoint ?? "" : endpoint && endpoints.includes(endpoint) ? endpoint : "";
  const external = a2a || address && !["localhost","127.0.0.1","[::1]"].includes(new URL(address).hostname);
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || !address || formatLost || !registry) return;
    const form=event.currentTarget;
    const data=new FormData(form);
    void perform(async()=>{
      const payload={name:data.get("name"),provider,model:a2a ? remote?.id : data.get("model"),endpoint:address,
        apiKey:data.get("key"),upstream:a2a ? remote?.cardSha256 : data.get("upstream"),
        ...(provider==="openrouter" && answerFormat ? {answerFormat} : {}),
        ...(a2a && remote ? {skillId:remote.skillId, tenant:remote.tenant} : {}),
        contextWindow:a2a?undefined:Number(data.get("contextWindow")),
        maxTokens:a2a?undefined:Number(data.get("maxTokens")),priceMicros:micros(data,"price"),
        inputMicros:Number(data.get("input")),outputMicros:Number(data.get("output")),budgetMicros:micros(data,"budget")};
      const result=provider==="openrouter" ? await api.createOpenRouterConnection(payload,checkEdit)
        : await api.saveModelConnection(payload);
      form.reset();setOpen(false);
      return provider==="openrouter" ? confirmation(result,data,answerFormat || undefined,registry)
        : "Подключение добавлено. Теперь его можно выбрать при создании агента.";
    });
  }
  return <section className="data-model-policies model-connections" aria-labelledby="connections-title">
    <div className="connection-bar"><h2 id="connections-title">Подключения проекта</h2>
      <div className="directory-actions">
        {canReadConnections && <ConnectionDirectoryButton/>}
        {canReadConnections && <ModelPermissionButton onChanged={onChanged}/>}
        <button type="button" className="button button--secondary" disabled={locked || !registry} onClick={()=>{if (!open) chooseProvider(provider);setOpen(!open);setError("");setNotice("");}}>
          {open?"Закрыть форму":"Добавить подключение"}
        </button>
      </div>
    </div>
    {registry && <ProjectSpend registry={registry}/>}
    {registry && !registry.connections.length && <p>Подключите серверную модель для текстовых задач без локального воркера.</p>}
    {open && <form className="connection-form" onSubmit={submit} aria-label="Новое подключение" autoComplete="off">
      <label className="field"><span>Провайдер</span><select value={provider} disabled={busy} onChange={event=>chooseProvider(event.target.value)}>
        <option value="ollama">Ollama</option><option value="openai-compatible">OpenAI-совместимый API</option>
        <option value="a2a">A2A · внешний агент</option>
        <option value="openrouter">OpenRouter</option><option value="anthropic">Anthropic</option>
      </select></label>
      {endpoint === null && <p role="alert" className="form-error">Получатель изменился или недоступен. Выберите его заново и сверьте условия.</p>}
      {a2a ? registry?.remotes.length ? <label className="field"><span>Внешний агент и навык</span>
        <select value={remote && endpoint ? endpoint : ""} disabled={busy} required onChange={event=>setEndpoint(event.target.value)}>
          <option value="" disabled>Выберите агента</option>
          {registry.remotes.map(r=><option value={remoteKey(r)} key={r.id}>{[r.name, r.skill, r.skillId, r.tenant, r.endpoint].filter(Boolean).join(" · ")}</option>)}
        </select></label> : <p>Добавьте текстового агента в разделе A2A и разрешите его адрес в AGAT_MODEL_ENDPOINTS.</p>
        : endpoints.length ? <label className="field"><span>Разрешённый адрес</span><select value={address} disabled={busy} required onChange={event=>setEndpoint(event.target.value)}>
        {!address && <option value="" disabled>Выберите адрес</option>}
        {endpoints.map(url=><option key={url}>{url}</option>)}</select></label> :
        <p>Администратор установки должен добавить {fixed[provider] ?? "адрес модели"} в AGAT_MODEL_ENDPOINTS.</p>}
      <label className="field"><span>Название подключения</span><input name="name" maxLength={80} required /></label>
      {!a2a && <>
      <label className="field"><span>Идентификатор модели</span><input name="model" maxLength={160} required /></label>
      {provider==="openrouter" && <>
        <label className="field"><span>Поставщик OpenRouter</span><input name="upstream" required /></label>
        {(supportedFormats.length>0 || answerFormat) && <>
          <label className="field"><span>Формат ответа</span>
            <select value={answerFormat} disabled={busy} aria-describedby={formatHint}
              onChange={event=>setAnswerFormat(formats.find(value=>value===event.target.value) ?? "")}>
              <option value="">{answerFormatLabel(undefined)}</option>
              {formats.filter(f=>f===answerFormat || supportedFormats.includes(f)).map(f=>
                <option key={f} value={f} disabled={!supportedFormats.includes(f)}>{answerFormatLabel(f)}</option>)}
            </select>
          </label>
          <p id={formatHint}>{formatLost ? "Формат больше недоступен. Выберите другой."
            : answerFormat ? "Перед каждым вызовом Агат проверит все маршруты поставщика. При несовместимости отправки не будет."
            : "Формат сохраняется при создании. Чтобы сменить его, добавьте другое подключение."}
            {answerFormat==="answer_tool" && !formatLost && " Функция возвращает только текст и не выполняет действий."}</p>
        </>}
      </>}
      <label className="field"><span>Ключ API{external?"":" (необязательно)"}</span><input key={provider+address} name="key" type="password" autoComplete="new-password" required={Boolean(external)} minLength={8} /></label>
      <TokenLimits/>
      </>}
      {external && <>
        {a2a ? <label className="field"><span>Цена черновика, $</span><input name="price" type="number" min={0.000001} step="0.000001" required/></label> : <>
        <label className="field"><span>Вход, $ за миллион токенов</span><input name="input" type="number" min={1} required/></label>
        <label className="field"><span>Ответ, $ за миллион токенов</span><input name="output" type="number" min={1} required/></label>
        </>}
        <label className="field"><span>Лимит подключения, $</span><input name="budget" type="number" min={0.01} step="0.01" required/></label>
        <p>{a2a ? "Только черновики по фиксированной цене." : "Укажите верхние границы тарифа с округлением вверх."} До первого вызова задайте лимиты проекта и запуска.</p>
      </>}
      <button className="button button--primary" disabled={locked || !address || formatLost}>Сохранить подключение</button>
    </form>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {needsReload ? <button className="button button--secondary" type="button" onClick={()=>window.location.reload()}>Обновить страницу</button>
      : (!registry || outdated) && error && <button className="button button--secondary" disabled={busy} onClick={() => void perform()}>Повторить загрузку</button>}
    {registry?.connections.map(c=><div className="connection-row" key={c.id}>
      <div><strong>{c.name}</strong><small>{c.provider === "a2a" ? "A2A · " + (c.skillId ? c.endpoint : c.model) : c.provider + " · " + c.model} · версия {c.revision} · {c.archive?"в архиве":c.enabled?"включено":"отключено"}</small>
        {c.provider==="openrouter" && <small>Формат · {answerFormatLabel(c.answerFormat)}</small>}
        {c.provider === "a2a" && c.skillId && <small>Навык {c.skillId}{c.tenant ? " · "+c.tenant : ""}</small>}
        {c.provider === "a2a" && c.priceMicros != null && <small>Цена за черновик {usd(c.priceMicros)}</small>}
        {c.provider !== "a2a" && <small>Окно {number.format(c.contextWindow ?? 16384)} · лимит ответа {number.format(c.maxTokens)} токенов</small>}
        {c.provider !== "a2a" && c.maxTokens >= (c.contextWindow ?? 16384) &&
          <small className="connection-call__failure">Ответ занимает всё окно. Исправьте лимиты до запуска.</small>}
        {!c.local && c.provider!=="a2a" && c.inputMicros!=null && c.outputMicros!=null &&
          <small>За миллион токенов · вход {number.format(c.inputMicros)} $ · ответ {number.format(c.outputMicros)} $</small>}
        {!c.local && <small>Занято {usd(c.spentMicros)} из {usd(c.budgetMicros)}</small>}
        {!c.local && splitSpend(c) && <small>{splitSpend(c)}</small>}</div>
      <div className="connection-actions">
        {c.archive ? <button className="button button--secondary" type="button" disabled={locked}
          aria-expanded={editor?.id===c.id && editor.mode==="restore" && editor.revision===c.revision}
          onClick={()=>editor?.id===c.id && editor.mode==="restore" && editor.revision===c.revision
            ? setEditor(null) : edit(c,"restore")}>Восстановить</button> : <>
        {c.provider!=="a2a" && <>
        <button type="button" className="button button--secondary" disabled={locked || !c.enabled}
          onClick={()=>void checkCatalog(c)}>Проверить</button>
        {c.provider==="openrouter" && <button type="button" className="button button--secondary" disabled={locked || !c.enabled}
          onClick={()=>void checkCatalog(c,true)}>Маршруты поставщика</button>}
        {(["limits", "key"] as const).map(mode => {
          const active = editor?.id === c.id && editor.mode === mode;
          return <button key={mode} className="button button--secondary" type="button" disabled={locked}
            aria-expanded={active} onClick={() => active ? setEditor(null) : edit(c, mode)}>
            {mode === "limits" ? "Настроить лимиты" : "Сменить ключ"}
          </button>;
        })}
        </>}
        {!c.local && <button type="button" className="button button--secondary" disabled={locked}
          aria-expanded={editor?.id===c.id && editor.mode==="tariff"}
          onClick={()=>editor?.id===c.id && editor.mode==="tariff" ? setEditor(null) : edit(c,"tariff")}>Тариф и бюджет</button>}
        <button className="button button--secondary" disabled={locked} onClick={()=>void perform(async()=>{
          await api.saveModelConnection({revision:c.revision,enabled:!c.enabled},c.id);return c.enabled?"Подключение отключено.":"Подключение включено.";
        })}>{c.enabled?"Отключить":"Включить"}</button>
        <ArchiveButton key={c.revision} model={c} locked={locked}
          change={(change,check)=>void changeArchive(c,change,check)}/>
        </>}
      </div>
      {catalog?.id===c.id && catalog.revision===c.revision && c.enabled && !c.archive && !outdated && currentSession() &&
        <ModelCatalog result={catalog} tariff={c} contextWindow={c.contextWindow ?? 16384} maxTokens={c.maxTokens} onClose={()=>setCatalog(undefined)}/>}
      {c.archive && editor?.id===c.id && editor.mode==="restore" && editor.revision===c.revision &&
        <RestoreModel key={c.revision} model={c} locked={locked} close={()=>setEditor(null)}
          change={(change,check)=>void changeArchive(c,change,check)}/>}
      {!c.archive && editor?.id===c.id && editor.mode==="tariff" && !c.local &&
        <ModelTariffEditor key={editor.mode+editor.revision} current={c} registry={registry} busy={busy} outdated={outdated}
          reload={()=>edit(c,"tariff")} close={()=>setEditor(null)} save={(patch,check)=>void perform(async()=>{
            await api.reviseModelTariff(c.id,patch,check);
            setEditor(null);
            return "Условия обновлены. Для следующих отправок потребуется новое согласие.";
          },page,true)}/>}
      {!c.archive && editor?.id === c.id && editor.mode !== "tariff" && editor.mode !== "restore" && <form key={editor.mode + editor.revision} className="connection-form connection-edit"
        aria-label={editor.mode === "limits" ? "Лимиты модели " + c.name : "Смена ключа " + c.name} onSubmit={event => {
          event.preventDefault();
          if (editor.revision !== c.revision || locked) return;
          const data = new FormData(event.currentTarget);
          const limits = editor.mode === "limits";
          const change = limits ? { contextWindow: Number(data.get("contextWindow")), maxTokens: Number(data.get("maxTokens")) }
            : { apiKey: data.get("key") };
          void perform(async () => {
            await api.saveModelConnection({ revision: editor.revision, ...change }, editor.id);
            setEditor(null);
            return limits ? "Лимиты модели обновлены." : "Ключ заменён.";
          });
        }}>
        {editor.mode === "limits" ? <TokenLimits connection={c} /> :
          <label className="field"><span>Новый ключ API</span><input name="key" type="password" autoComplete="new-password" minLength={8} required /></label>}
        {outdated ? <p className="form-error">Сохранение недоступно до загрузки текущей версии.</p> : editor.revision === c.revision
          ? <p>После сохранения изменится версия подключения. Ожидающие шаги с прежней версией остановятся.</p>
          : <p className="form-error" role="alert">Вы редактируете версию {editor.revision}. Сейчас действует версия {c.revision}.
              Сверьте изменения перед загрузкой. Введённые значения будут заменены.</p>}
        <div className="connection-actions">
          {editor.revision === c.revision
            ? <button className="button button--primary" disabled={locked}>{editor.mode === "limits" ? "Сохранить параметры" : "Заменить"}</button>
            : <button type="button" className="button button--primary" disabled={locked} onClick={() => edit(c, editor.mode)}>Загрузить версию {c.revision}</button>}
          <button type="button" className="button button--secondary" disabled={busy} onClick={() => setEditor(null)}>Отмена</button>
        </div>
      </form>}
    </div>)}
    {registry && <ModelCallHistory registry={registry} busy={busy} page={page} outdated={outdated}
      go={target => void perform(undefined,target)} submit={action=>void perform(action,page,true)} />}
    {registry && <details><summary>Лимиты расходов проекта</summary>
      {limits && limits.budgetRevision<2_000_000_000
        ? <ModelBudgetEditor key={limits.budgetRevision+"-"+budgetForm} limits={limits} spent={registry.spentMicros}
            locked={locked} save={draft=>void changeLimits(draft)}/>
        : <p className="form-error">Нет действующей версии лимитов для изменения. Проверьте данные и версию сервера.</p>}
    </details>}
  </section>;
}
