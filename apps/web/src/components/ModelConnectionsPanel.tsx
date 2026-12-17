import { useEffect, useId, useState, type FormEvent } from "react";
import { api, ApiError } from "../lib/api";
import { outboundTaskRoute } from "../navigation";
import type { ModelRegistry } from "../types";
import "./model-connections.css";

const fixed: Record<string,string> = { openrouter:"https://openrouter.ai/api/v1", anthropic:"https://api.anthropic.com/v1" };
const usd = (value:number) => new Intl.NumberFormat("ru-RU",{style:"currency",currency:"USD",maximumFractionDigits:6}).format(value/1e6);
const micros = (data:FormData,name:string) => Math.round(Number(data.get(name))*1e6);
const failure = (e:unknown) => e instanceof Error ? e.message : "Не удалось выполнить запрос";

type Connection = ModelRegistry["connections"][number];
const remoteKey = (remote: ModelRegistry["remotes"][number]) =>
  JSON.stringify([remote.id, remote.cardSha256, remote.endpoint, remote.skillId, remote.tenant, remote.skill]);
function addresses(registry: ModelRegistry | undefined, provider: string) {
  return (registry?.endpoints ?? []).filter(url => URL.canParse(url)
    && (fixed[provider] ? url === fixed[provider] : !Object.values(fixed).includes(url)));
}

type Editor = { id: string; revision: number; mode: "limits" | "key" };
const number = new Intl.NumberFormat("ru-RU");
const date = new Intl.DateTimeFormat("ru-RU", {dateStyle: "short", timeStyle: "medium"});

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

const callStatus = {
  settled: "Расход учтён", unknown: "Стоимость неизвестна", reserved: "Средства зарезервированы",
  failed_settled: "Ошибка, расход учтён", failed_unknown: "Ошибка, стоимость неизвестна", blocked: "Отправка отменена",
};

function ModelCallHistory({ registry, refresh, busy }: { registry: ModelRegistry; refresh: () => void; busy: boolean }) {
  const connections = new Map(registry.connections.map(c => [c.id, c]));
  return <details className="connection-history">
    <summary>Последние вызовы ({registry.calls.length})</summary>
    <div className="connection-bar">
      <p>До 30 последних вызовов проекта. При неизвестной стоимости сохраняется резерв. Перед повтором сверьте счёт поставщика.</p>
      <button type="button" disabled={busy} className="button button--secondary" onClick={refresh}>Обновить журнал</button>
    </div>
    {!registry.calls.length && <p>Вызовов пока нет.</p>}
    {registry.calls.map(call => {
      const info = call.details;
      const connection = connections.get(call.connection_id);
      const status = connection?.local ? call.status === "reserved" ? "Ожидание ответа"
        : call.status === "settled" ? "Выполнено" : call.status.startsWith("failed") ? "Ошибка" : null : null;
      const reserved = ["reserved", "failed_unknown", "unknown"].includes(call.status);
      const failure = info.contextLimit === "model_input" ? "Превышено окно контекста"
        : info.contextLimit === "model_output" ? "Исчерпан лимит ответа"
        : info.contextLimit === "a2a_output" ? "Черновик не подтверждён. Сверьте исходящую задачу."
        : info.contextLimit === "incomplete_output" ? "Неполный ответ" : null;
      return <article className="connection-call" key={call.id}>
        <div className="connection-call__main">
          <strong>{connection?.name ?? info.model ?? "Подключение"} · версия {call.revision}</strong>
          <time dateTime={call.created_at}>{date.format(new Date(call.created_at))}</time>
          {failure && <span className="connection-call__failure">{failure}</span>}
        </div>
        <div>
          {status ?? callStatus[call.status] ?? "Статус неизвестен"}
          <strong>{connection?.local ? "Локальный вызов" : (reserved ? "Резерв " : "") + usd(Number(call.charged_micros))}</strong>
        </div>
        <div>
          {(connection?.provider ?? info.provider) === "a2a" ?
            <span>{connection?.priceMicros && connection.revision === call.revision
              ? "Цена за черновик " + usd(connection.priceMicros) : "Черновик A2A"}</span>
            : info.inputTokens != null || info.outputTokens != null
            ? <span>Вход {info.inputTokens == null ? "—" : number.format(info.inputTokens)} · ответ {info.outputTokens == null ? "—" : number.format(info.outputTokens)}</span>
            : info.totalTokens == null && <span>Нет данных о токенах</span>}
          {info.provider === "a2a" && (info.actualModel ?? info.skillId) && <small>Навык {info.actualModel ?? info.skillId}</small>}
          {info.provider === "a2a" && info.requestId && <small>Исходящий вызов {info.requestId}</small>}
          {info.totalTokens != null && <span>Всего {number.format(info.totalTokens)} токенов</span>}
          {info.budget && <small>Окно {number.format(info.budget.contextWindow)} · лимит ответа {number.format(info.budget.maxTokens)}</small>}
        </div>
        <div>
          {info.provider === "a2a" && info.requestId &&
            <a href={outboundTaskRoute(info.requestId)}>Сверить вызов</a>}
          <a href={"#runs/" + encodeURIComponent(call.run_id)}>К запуску</a>
        </div>
      </article>;
    })}
  </details>;
}

export function ModelConnectionsPanel({onChanged}:{onChanged:()=>Promise<void>}) {
  const [registry,setRegistry] = useState<ModelRegistry>();
  const [provider,setProvider] = useState("ollama");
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
    api.modelRegistry(controller.signal).then(setRegistry).catch(e=>{if(!controller.signal.aborted) setError(failure(e));});
    return ()=>controller.abort();
  },[]);
  async function reloadRegistry() {
    try {
      const next = await api.modelRegistry();
      setRegistry(next);
      if (endpoint) {
        const available = provider === "a2a"
          ? next.remotes.some(r => remoteKey(r) === endpoint)
          : addresses(next, provider).includes(endpoint);
        if (!available) setEndpoint(null);
      }
      setOutdated(false);
      return true;
    } catch {
      setOutdated(true);
      setError("Не удалось получить свежие данные. Повторите загрузку перед сохранением.");
      return false;
    }
  }
  async function perform(action?:()=>Promise<string>) {
    if (busy || (action && outdated)) return;
    setBusy(true);setNotice("");setError("");
    try {
      if (action) setNotice(await action());
      const updated = await reloadRegistry();
      if (!action && updated) setNotice("Журнал вызовов обновлён.");
      if (action) await onChanged();
    } catch(e) {
      setError(failure(e));
      if (e instanceof ApiError && e.code === "MODEL_REVISION_CONFLICT") {
        if (!await reloadRegistry()) setError("Настройки изменились. Не удалось получить текущую версию. Повторите загрузку и сверьте значения.");
      }
    }
    finally {setBusy(false);}
  }
  const a2a = provider==="a2a";
  function chooseProvider(next: string) {
    setProvider(next);
    setEndpoint(next === "a2a" ? "" : addresses(registry, next)[0] ?? "");
  }
  const endpoints = addresses(registry, provider);
  const remote = registry?.remotes.find(r => remoteKey(r) === endpoint);
  const address = a2a ? remote?.endpoint ?? "" : endpoint && endpoints.includes(endpoint) ? endpoint : "";
  const external = a2a || address && !["localhost","127.0.0.1","[::1]"].includes(new URL(address).hostname);
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || !address) return;
    const form=event.currentTarget;
    const data=new FormData(form);
    void perform(async()=>{
      await api.saveModelConnection({name:data.get("name"),provider,model:a2a ? remote?.id : data.get("model"),endpoint:address,
        apiKey:data.get("key"),upstream:a2a ? remote?.cardSha256 : data.get("upstream"),
        ...(a2a && remote ? {skillId:remote.skillId, tenant:remote.tenant} : {}),
        contextWindow:a2a?undefined:Number(data.get("contextWindow")),
        maxTokens:a2a?undefined:Number(data.get("maxTokens")),priceMicros:micros(data,"price"),
        inputMicros:Number(data.get("input")),outputMicros:Number(data.get("output")),budgetMicros:micros(data,"budget")});
      form.reset();setOpen(false);
      return "Подключение добавлено. Теперь его можно выбрать при создании агента.";
    });
  }
  return <section className="data-model-policies model-connections" aria-labelledby="connections-title">
    <div className="connection-bar"><h2 id="connections-title">Подключения проекта</h2>
      <button type="button" className="button button--secondary" disabled={locked || !registry} onClick={()=>{if (!open) chooseProvider(provider);setOpen(!open);setError("");setNotice("");}}>
        {open?"Закрыть форму":"Добавить подключение"}
      </button>
    </div>
    {registry && <p>Сервер выполняет текстовые задачи без локального воркера. Расход с учётом резервов — {usd(registry.spentMicros)} из {usd(registry.budgetMicros)}.</p>}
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
      {provider==="openrouter" && <label className="field"><span>Поставщик OpenRouter</span><input name="upstream" required /></label>}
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
      <button className="button button--primary" disabled={locked || !address}>Сохранить подключение</button>
    </form>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {(!registry || outdated) && error && <button className="button button--secondary" disabled={busy} onClick={() => void perform()}>Повторить загрузку</button>}
    {registry?.connections.map(c=><div className="connection-row" key={c.id}>
      <div><strong>{c.name}</strong><small>{c.provider === "a2a" ? "A2A · " + (c.skillId ? c.endpoint : c.model) : c.provider + " · " + c.model} · версия {c.revision} · {c.enabled?"включено":"отключено"}</small>
        {c.provider === "a2a" && c.skillId && <small>Навык {c.skillId}{c.tenant ? " · "+c.tenant : ""}</small>}
        {c.provider === "a2a" && c.priceMicros != null && <small>Цена за черновик {usd(c.priceMicros)}</small>}
        {c.provider !== "a2a" && <small>Окно {number.format(c.contextWindow ?? 16384)} · лимит ответа {number.format(c.maxTokens)} токенов</small>}
        {c.provider !== "a2a" && c.maxTokens >= (c.contextWindow ?? 16384) &&
          <small className="connection-call__failure">Ответ занимает всё окно. Исправьте лимиты до запуска.</small>}
        {!c.local && <small>{usd(c.spentMicros)} из {usd(c.budgetMicros)}</small>}</div>
      <div className="connection-actions">
        {c.provider!=="a2a" && <>
        <button className="button button--secondary" disabled={locked || !c.enabled} onClick={()=>void perform(async()=>{
          const list=await api.catalogModels(c.id);
          return list.some(x=>x.id===c.model) ? "Модель найдена в каталоге провайдера." : "Каталог доступен. Указанная модель в нём не найдена.";
        })}>Проверить</button>
        {(["limits", "key"] as const).map(mode => {
          const active = editor?.id === c.id && editor.mode === mode;
          return <button key={mode} className="button button--secondary" type="button" disabled={locked}
            aria-expanded={active} onClick={() => active ? setEditor(null) : edit(c, mode)}>
            {mode === "limits" ? "Настроить лимиты" : "Сменить ключ"}
          </button>;
        })}
        </>}
        <button className="button button--secondary" disabled={locked} onClick={()=>void perform(async()=>{
          await api.saveModelConnection({revision:c.revision,enabled:!c.enabled},c.id);return c.enabled?"Подключение отключено.":"Подключение включено.";
        })}>{c.enabled?"Отключить":"Включить"}</button>
      </div>
      {editor?.id === c.id && <form key={editor.mode + editor.revision} className="connection-form connection-edit"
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
    {registry && <ModelCallHistory registry={registry} busy={busy}
      refresh={() => void perform()} />}
    {registry && <details><summary>Лимиты расходов проекта</summary><form className="connection-form" key={registry.runMicros+"-"+registry.budgetMicros}
      onSubmit={event=>{event.preventDefault();const data=new FormData(event.currentTarget);
        void perform(async()=>{await api.modelLimits(micros(data,"project"),micros(data,"run"));return "Лимиты обновлены.";});}}>
      <label className="field"><span>Всего на проект, $</span><input name="project" type="number" min={0} step="0.000001" defaultValue={registry.budgetMicros/1e6} required/></label>
      <label className="field"><span>На один запуск, $</span><input name="run" type="number" min={0} step="0.000001" defaultValue={registry.runMicros/1e6} required/></label>
      <button className="button button--primary" disabled={locked}>Сохранить лимиты</button>
    </form></details>}
  </section>;
}
