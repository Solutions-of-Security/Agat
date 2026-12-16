import { useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import type { ModelRegistry } from "../types";
import "./model-connections.css";

const fixed: Record<string,string> = { openrouter:"https://openrouter.ai/api/v1", anthropic:"https://api.anthropic.com/v1" };
const usd = (value:number) => new Intl.NumberFormat("ru-RU",{style:"currency",currency:"USD",maximumFractionDigits:6}).format(value/1e6);
const micros = (data:FormData,name:string) => Math.round(Number(data.get(name))*1e6);
const failure = (e:unknown) => e instanceof Error ? e.message : "Не удалось выполнить запрос";

export function ModelConnectionsPanel({onChanged}:{onChanged:()=>Promise<void>}) {
  const [registry,setRegistry] = useState<ModelRegistry>();
  const [provider,setProvider] = useState("ollama");
  const [endpoint,setEndpoint] = useState("");
  const [open,setOpen] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [rotation,setRotation] = useState("");
  useEffect(()=>{
    const controller = new AbortController();
    api.modelRegistry(controller.signal).then(setRegistry).catch(e=>{if(!controller.signal.aborted) setError(failure(e));});
    return ()=>controller.abort();
  },[]);
  async function perform(action:()=>Promise<string>) {
    setBusy(true);setNotice("");setError("");
    try {
      const message=await action();
      const next=await api.modelRegistry();
      setRegistry(next);
      setNotice(message);
      await onChanged();
    } catch(e) { setError(failure(e)); }
    finally {setBusy(false);}
  }
  const a2a = provider==="a2a";
  const endpoints = (registry?.endpoints ?? []).filter(url=> URL.canParse(url)
    && (fixed[provider] ? url===fixed[provider] : !Object.values(fixed).includes(url)));
  const remote = registry?.remotes.find(r=>r.id===endpoint) ?? registry?.remotes[0];
  const address = a2a ? remote?.endpoint ?? "" : endpoints.includes(endpoint) ? endpoint : endpoints[0] ?? "";
  const external = a2a || address && !["localhost","127.0.0.1","[::1]"].includes(new URL(address).hostname);
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=event.currentTarget;
    const data=new FormData(form);
    void perform(async()=>{
      await api.saveModelConnection({name:data.get("name"),provider,model:a2a ? remote?.id : data.get("model"),endpoint:address,
        apiKey:data.get("key"),upstream:a2a ? remote?.cardSha256 : data.get("upstream"),
        maxTokens:a2a?undefined:Number(data.get("maxTokens")),priceMicros:micros(data,"price"),
        inputMicros:Number(data.get("input")),outputMicros:Number(data.get("output")),budgetMicros:micros(data,"budget")});
      form.reset();setOpen(false);
      return "Подключение добавлено. Теперь его можно выбрать при создании агента.";
    });
  }
  return <section className="data-model-policies model-connections" aria-labelledby="connections-title">
    <div className="connection-bar"><h2 id="connections-title">Подключения проекта</h2>
      <button type="button" className="button button--secondary" disabled={busy || !registry} onClick={()=>{setOpen(!open);setError("");setNotice("");}}>
        {open?"Закрыть форму":"Добавить подключение"}
      </button>
    </div>
    {registry && <p>Сервер выполняет текстовые задачи без локального воркера. Расход с учётом резервов — {usd(registry.spentMicros)} из {usd(registry.budgetMicros)}.</p>}
    {open && <form className="connection-form" onSubmit={submit} aria-label="Новое подключение" autoComplete="off">
      <label className="field"><span>Провайдер</span><select value={provider} onChange={event=>{setProvider(event.target.value);setEndpoint("");}}>
        <option value="ollama">Ollama</option><option value="openai-compatible">OpenAI-совместимый API</option>
        <option value="a2a">A2A · внешний агент</option>
        <option value="openrouter">OpenRouter</option><option value="anthropic">Anthropic</option>
      </select></label>
      {a2a ? remote ? <label className="field"><span>Внешний агент и навык</span>
        <select value={remote.id} onChange={event=>setEndpoint(event.target.value)}>
          {registry?.remotes.map(r=><option value={r.id} key={r.id}>{r.name} · {r.skill}</option>)}
        </select></label> : <p>Добавьте текстового агента в разделе A2A и разрешите его адрес в AGAT_MODEL_ENDPOINTS.</p>
        : address ? <label className="field"><span>Разрешённый адрес</span><select value={address} onChange={event=>setEndpoint(event.target.value)}>
        {endpoints.map(url=><option key={url}>{url}</option>)}</select></label> :
        <p>Администратор установки должен добавить {fixed[provider] ?? "адрес модели"} в AGAT_MODEL_ENDPOINTS.</p>}
      <label className="field"><span>Название подключения</span><input name="name" maxLength={80} required /></label>
      {!a2a && <>
      <label className="field"><span>Идентификатор модели</span><input name="model" maxLength={160} required /></label>
      {provider==="openrouter" && <label className="field"><span>Поставщик OpenRouter</span><input name="upstream" required /></label>}
      <label className="field"><span>Ключ API{external?"":" (необязательно)"}</span><input key={provider+address} name="key" type="password" autoComplete="new-password" required={Boolean(external)} minLength={8} /></label>
      <label className="field"><span>Лимит токенов ответа</span><input name="maxTokens" type="number" min={1} max={32768} required defaultValue={1024}/></label>
      </>}
      {external && <>
        {a2a ? <label className="field"><span>Цена черновика, $</span><input name="price" type="number" min={0.000001} step="0.000001" required/></label> : <>
        <label className="field"><span>Вход, $ за миллион токенов</span><input name="input" type="number" min={1} required/></label>
        <label className="field"><span>Ответ, $ за миллион токенов</span><input name="output" type="number" min={1} required/></label>
        </>}
        <label className="field"><span>Лимит подключения, $</span><input name="budget" type="number" min={0.01} step="0.01" required/></label>
        <p>{a2a ? "Только черновики по фиксированной цене." : "Укажите верхние границы тарифа с округлением вверх."} До первого вызова задайте лимиты проекта и запуска.</p>
      </>}
      <button className="button button--primary" disabled={busy || !address}>Сохранить подключение</button>
    </form>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {registry?.connections.map(c=><div className="connection-row" key={c.id}>
      <div><strong>{c.name}</strong><small>{c.provider} · {c.model} · версия {c.revision} · {c.enabled?"включено":"отключено"}</small>
        {!c.local && <small>{usd(c.spentMicros)} из {usd(c.budgetMicros)}</small>}</div>
      <div className="connection-actions">
        {c.provider!=="a2a" && <>
        <button className="button button--secondary" disabled={busy || !c.enabled} onClick={()=>void perform(async()=>{
          const list=await api.catalogModels(c.id);
          return list.some(x=>x.id===c.model) ? "Модель найдена в каталоге провайдера." : "Каталог доступен. Указанная модель в нём не найдена.";
        })}>Проверить</button>
        <button className="button button--secondary" disabled={busy} onClick={()=>setRotation(rotation===c.id?"":c.id)}>Сменить ключ</button>
        </>}
        <button className="button button--secondary" disabled={busy} onClick={()=>void perform(async()=>{
          await api.saveModelConnection({revision:c.revision,enabled:!c.enabled},c.id);return c.enabled?"Подключение отключено.":"Подключение включено.";
        })}>{c.enabled?"Отключить":"Включить"}</button>
      </div>
      {rotation===c.id && <form className="connection-actions" onSubmit={event=>{
        event.preventDefault();
        const apiKey=new FormData(event.currentTarget).get("key");
        void perform(async()=>{await api.saveModelConnection({revision:c.revision,apiKey},c.id);setRotation("");return "Ключ заменён.";});
      }}><label className="field"><span>Новый ключ API</span><input name="key" type="password" autoComplete="new-password" minLength={8} required /></label>
        <button className="button button--primary" disabled={busy}>Заменить</button></form>}
    </div>)}
    {registry && <details><summary>Лимиты расходов проекта</summary><form className="connection-form" key={registry.runMicros+"-"+registry.budgetMicros}
      onSubmit={event=>{event.preventDefault();const data=new FormData(event.currentTarget);
        void perform(async()=>{await api.modelLimits(micros(data,"project"),micros(data,"run"));return "Лимиты обновлены.";});}}>
      <label className="field"><span>Всего на проект, $</span><input name="project" type="number" min={0} step="0.000001" defaultValue={registry.budgetMicros/1e6} required/></label>
      <label className="field"><span>На один запуск, $</span><input name="run" type="number" min={0} step="0.000001" defaultValue={registry.runMicros/1e6} required/></label>
      <button className="button button--primary" disabled={busy}>Сохранить лимиты</button>
    </form></details>}
  </section>;
}
