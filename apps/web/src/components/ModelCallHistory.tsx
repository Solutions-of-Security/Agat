import { providerFailureLabel } from "../../../coordinator/src/model-provider-error";
import { answerFormatLabel, callStatus, receiptIdentifier, receiptLabel } from "../lib/connectionLabels";
import { useId, useState } from "react";
import { canSettle } from "./model-settlement";
import { ModelSettlementForm } from "./ModelSettlementForm";
import { isOutboundTaskId, outboundTaskRoute } from "../navigation";
import type { ModelRegistry } from "../types";
import { microsAsInteger, splitSpend, usd } from "./model-cost";

export interface JournalPage {
  held: boolean;
  cursors: string[];
}

const number = new Intl.NumberFormat("ru-RU");
const date = new Intl.DateTimeFormat("ru-RU", {dateStyle:"short", timeStyle:"medium"});

export function ProjectSpend({registry}:{registry:ModelRegistry}) {
  const {spentMicros, budgetMicros, confirmedMicros, heldMicros} = registry;
  const spent = microsAsInteger(spentMicros);
  return <>
    <dl className="model-spend" aria-label="Расходы проекта">
      <div><dt>Занято из лимита</dt><dd>{usd(spentMicros)} <span>из {usd(budgetMicros)}</span></dd></div>
      <div><dt>Подтверждено</dt><dd>{confirmedMicros == null ? "Нет данных" : usd(confirmedMicros)}</dd></div>
      <div><dt>В резерве</dt><dd>{heldMicros == null ? "Нет данных" : usd(heldMicros)}</dd></div>
    </dl>
    {spent != null && spent > budgetMicros && <p className="connection-call__failure">Лимит проекта превышен на {usd(String(spent-BigInt(budgetMicros)))}.</p>}
  </>;
}

export function ModelCallHistory({registry, page, go, busy, outdated, submit}:{
  submit:(action:()=>Promise<string>)=>void;
  registry: ModelRegistry; page: JournalPage; go: (page:JournalPage)=>void; busy:boolean; outdated:boolean;
}) {
  const connections = new Map(registry.connections.map(c => [c.id, c]));
  const [editor,setEditor]=useState<{registry:ModelRegistry;id:string}|null>(null);
  const {held,cursors} = page;
  const {nextBefore} = registry;
  const note = useId();
  return <details className="connection-history">
    <summary>Журнал вызовов</summary>
    <div className="connection-bar">
      <p id={note}>До 30 вызовов на странице. Резерв занимает лимит до подтверждения стоимости.</p>
      <button type="button" disabled={busy} className="button button--secondary" onClick={()=>go(page)}>Обновить журнал</button>
    </div>
    {registry.callFilter && <div className="connection-pages" aria-label="Страницы журнала" role="group">
      <label><input type="checkbox" checked={held} disabled={busy} aria-describedby={note}
        onChange={e=>go({held:e.target.checked,cursors:[]})}/> Только с резервом</label>
      <span aria-live="polite" aria-atomic="true">Страница {cursors.length+1} · вызовов {registry.calls.length}</span>
      {(nextBefore || cursors.length>0) && <div className="connection-actions">
        {cursors.length>1 && <button className="button button--secondary" type="button" disabled={busy}
          onClick={()=>go({held,cursors:[]})}>К последним</button>}
        <button className="button button--secondary" type="button" disabled={busy || !cursors.length}
          onClick={()=>go({held,cursors:cursors.slice(0,-1)})}>Новее</button>
        <button className="button button--secondary" type="button" disabled={busy || !nextBefore}
          onClick={()=>nextBefore && go({held,cursors:[...cursors,nextBefore]})}>Ранее</button>
      </div>}
    </div>}
    {outdated && <p className="connection-call__failure">Данные могли измениться. Обновите журнал.</p>}
    {!registry.calls.length && <p>{cursors.length ? "На этой странице больше нет записей."
      : held ? "Средств в резерве нет." : "Вызовов пока нет."}</p>}
    {registry.calls.map(call => {
      const info = call.details;
      const connection = connections.get(call.connection_id);
      const local = info.reservation ? info.reservation.kind === "local" : connection?.local;
      const original = info.reservation?.reservedMicros ?? info.reconciliation?.reservedMicros;
      const difference = original == null ? null : call.charged_micros - original;
      const status = local ? call.status === "reserved" ? "Ожидание ответа"
        : call.status === "settled" ? "Выполнено" : call.status.startsWith("failed") ? "Ошибка" : null
        : call.status === "reserved" && call.interrupted === true ? "Этап прерван, расход неизвестен"
        : call.status === "failed_settled" && info.reconciliation?.priorStatus === "reserved" ? "Этап прерван, расход учтён" : null;
      const editing = editor?.registry===registry && editor.id===call.id;
      const payable = !local && canSettle(call);
      const provider=info.provider ?? connection?.provider;
      const outboundId=provider==="a2a" ? receiptIdentifier(info.requestId) : null;
      const skill=provider==="a2a" && [info.actualModel,info.skillId].find(value=>typeof value==="string" && value.trim());
      const external=local===false || (local==null && (provider==="openrouter" || provider==="anthropic"));
      const showReceipt=external
        && ["openrouter","anthropic","openai-compatible","ollama"].includes(provider ?? "")
        && call.status!=="reserved" && call.status!=="blocked";
      const run = call.runSpend;
      const tokensIn = info.reconciliation?.inputTokens ?? info.inputTokens;
      const tokensOut = info.reconciliation?.outputTokens ?? info.outputTokens;
      const reserved = ["reserved", "failed_unknown", "unknown"].includes(call.status);
      const failure = info.contextLimit === "model_input" ? "Превышено окно контекста"
        : info.contextLimit === "model_output" ? "Исчерпан лимит ответа"
        : info.contextLimit === "a2a_output" ? "Черновик не подтверждён. Сверьте исходящую задачу."
        : info.contextLimit === "incomplete_output" ? "Неполный ответ" : null;
      return <article className="connection-call" key={call.id}>
        <div className="connection-call__main">
          <strong>{connection?.name ?? info.model ?? "Подключение"} · версия {call.revision}</strong>
          <time dateTime={call.created_at}>{date.format(new Date(call.created_at))}</time>
          {provider==="openrouter" &&
            <small>Формат · {answerFormatLabel(info.answerFormat)}</small>}
          {failure && <span className="connection-call__failure">{failure}</span>}
          {info.providerFailure!==undefined &&
            <span className="connection-call__failure">{providerFailureLabel(info.providerFailure)}</span>}
          {Object.hasOwn(info,"serverTools") && <span className="connection-call__failure">
            {info.serverTools==="reported" ? "Поставщик сообщил о запросе или выполнении серверных инструментов"
              : "Не удалось проверить сведения о серверных инструментах"}
          </span>}
        </div>
        <div>
          {status ?? callStatus[call.status] ?? "Статус неизвестен"}
          <strong>{local ? "Локальный вызов" : (reserved ? "Резерв " : "") + usd(Number(call.charged_micros))}</strong>
          {!reserved && difference != null && difference>0 &&
            <small className="connection-call__failure">Сверх резерва {usd(difference)}</small>}
          {info.reconciliation && <small>Сверено {date.format(new Date(info.reconciliation.recordedAt))}
            {info.reconciliation.source === "tokens" ? " по токенам" : " по сумме"}</small>}
        </div>
        <div>
          {(connection?.provider ?? info.provider) === "a2a" ?
            <span>{info.reservation?.kind === "fixed" ? "Цена за черновик " + usd(info.reservation.reservedMicros)
              : connection?.priceMicros && connection.revision === call.revision
              ? "Цена за черновик " + usd(connection.priceMicros) : "Черновик A2A"}</span>
            : tokensIn != null || tokensOut != null
            ? <span>Вход {tokensIn == null ? "—" : number.format(tokensIn)} · ответ {tokensOut == null ? "—" : number.format(tokensOut)}</span>
            : info.totalTokens == null && <span>Нет данных о токенах</span>}
          {skill && <small>Навык {skill}</small>}
          {outboundId && <small>Исходящий вызов {outboundId}</small>}
          {info.totalTokens != null && <span>Всего {number.format(info.totalTokens)} токенов</span>}
          {info.budget && <small>Окно {number.format(info.budget.contextWindow)} · лимит ответа {number.format(info.budget.maxTokens)}</small>}
        </div>
        <div>
          {isOutboundTaskId(outboundId) &&
            <a href={outboundTaskRoute(outboundId)} aria-label={"Сверить вызов " + outboundId}>Сверить вызов</a>}
          <a href={"#runs/" + encodeURIComponent(call.run_id)} aria-label={"К запуску " + call.run_id}>К запуску</a>
          {payable && <button type="button" className="button button--secondary"
            disabled={busy || outdated} aria-expanded={editing} aria-label={"Сверить расход " + call.id}
            onClick={()=>setEditor(editing ? null : {registry,id:call.id})}>Сверить расход</button>}
        </div>
        {showReceipt && <dl className="connection-call__receipt" aria-label="Сведения из ответа поставщика">
          <div><dt>Модель в ответе</dt><dd>{receiptLabel(info.actualModel)}</dd></div>
          <div><dt>Поставщик в ответе</dt><dd>{receiptLabel(info.actualProvider)}</dd></div>
          <div><dt>Идентификатор запроса</dt><dd>{receiptLabel(info.requestId)}</dd></div>
        </dl>}
        {run && (!local || (microsAsInteger(run.spentMicros) ?? 0n) > 0n) && <div className="connection-call__run">
          <span>Весь запуск · {usd(run.spentMicros)} из {usd(registry.runMicros)}</span>
          {splitSpend(run) && <small>{splitSpend(run)}</small>}
        </div>}
        {payable && editing && <ModelSettlementForm call={call} busy={busy} outdated={outdated}
          submit={submit} close={()=>setEditor(null)}/>}
      </article>;
    })}
  </details>;
}
