import { useLayoutEffect, useRef, useState } from "react";
import type { CreateAgentRequest, ModelConnection } from "../types";
import { api } from "../lib/api";
import { activeProjectId, activeProjectRevision, localSessionRevision } from "../lib/auth";
import type { AgentPreview, CheckedAgent } from "../lib/agentModelCheck";

const formats = {text:"Текст",json_schema:"JSON по схеме",answer_tool:"Ответ через return_answer"};
const number = new Intl.NumberFormat("ru-RU");

function Preview({result,name}: {result: AgentPreview; name: string}) {
  const {budget} = result;
  return <div className="agent-check__result">
    <strong>Настройки проверены</strong>
    <span>{result.provider === "a2a" ? name : result.model} · версия подключения {result.revision} · {formats[result.answerFormat]}</span>
    {budget ? <span>Вход до {number.format(budget.estimatedInputTokens)} токенов · ответ до {number.format(budget.maxTokens)}
      {" · окно "}{number.format(budget.contextWindow)}</span> : <span>Цена за обращение фиксирована.</span>}
    {result.memory !== "none" && <span>{result.memory === "partial"
      ? "Общая память поместилась только частично." : "Учтена общая память проекта."}</span>}
    {!result.local && <span>Сейчас лимитов достаточно. Перед запуском потребуется согласие на передачу.</span>}
  </div>;
}

type Attempt = {key: string; result?: AgentPreview; error?: string; pending?: boolean};

export function useAgentModelCheck(project: string, active: boolean, form: CreateAgentRequest,
  connection: ModelConnection | undefined, busy: boolean, clearError: () => void) {
  const [sample, setSample] = useState("");
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const request = useRef<AbortController | null>(null);
  const draft = {agent:form,revision:connection?.revision ?? 0,sample};
  const key = active ? JSON.stringify([project,activeProjectRevision(),localSessionRevision(),draft,connection]) : "";
  const current = attempt?.key === key ? attempt : null;
  const checked: CheckedAgent | undefined = current?.result ? {draft,checkSha256:current.result.checkSha256} : undefined;
  const pending = Boolean(current?.pending);

  useLayoutEffect(() => {
    setAttempt(null);
    if (!active) setSample("");
    return () => { request.current?.abort(); request.current = null; };
  }, [active,key]);

  async function check() {
    if (busy || pending || !connection?.enabled || !sample.trim() || project !== activeProjectId()) return;
    const revision=activeProjectRevision(), session=localSessionRevision();
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    const live = () => !controller.signal.aborted && project === activeProjectId()
      && revision === activeProjectRevision() && session === localSessionRevision();
    clearError();
    setAttempt({key,pending:true});
    try {
      const result = await api.checkAgentModel(project,draft,connection,controller.signal,()=>{
        if (!live()) throw new DOMException("Условия проверки изменились","AbortError");
      });
      if (live()) setAttempt({key,result});
    } catch (error) {
      if (live()) setAttempt({key,error:error instanceof Error ? error.message : "Не удалось проверить настройки."});
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  const ready = sample.trim() && form.name.trim() && form.role.trim() && form.systemPrompt.trim();
  const panel = active && <section className="agent-check" aria-label="Проверка настроек">
    <label className="field">
      <span>Пример задания <small>(необязательно)</small></span>
      <textarea value={sample} rows={2} maxLength={4000} disabled={busy} onChange={e=>setSample(e.target.value)}
        placeholder="Например, сократи текст до двух предложений" />
    </label>
    <p>Агат проверит настройки и объём запроса без вызова модели и списаний. Пример не сохранится.</p>
    <div className="agent-check__actions">
      <button type="button" className="button button--secondary" disabled={busy || pending || !ready || !connection?.enabled}
        onClick={()=>void check()}>{pending ? "Проверяем…" : "Проверить настройки"}</button>
      {sample && <button type="button" className="button button--secondary" disabled={busy}
        onClick={()=>{ setSample(""); clearError(); }}>Убрать пример</button>}
    </div>
    <div role="status">
      {!connection?.enabled ? <span className="form-error">Подключение недоступно. Выберите другое.</span>
        : pending ? <span>Проверяем настройки…</span>
        : current?.error ? <span className="form-error">{current.error}</span>
        : current?.result ? <Preview result={current.result} name={connection.name} />
        : sample && !busy ? <span>{!ready ? "Заполните имя, роль, инструкцию и пример задания."
          : "Проверьте настройки или уберите пример перед созданием агента."}</span> : null}
    </div>
  </section>;
  return {panel, checked, blocked:active && (!connection?.enabled || Boolean(sample && !checked)),
    consume:()=>setAttempt(null)};
}
