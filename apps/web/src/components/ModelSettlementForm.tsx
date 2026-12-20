import { useId, useState } from "react";
import { api } from "../lib/api";
import { receiptIdentifier } from "../lib/connectionLabels";
import type { ModelCallSummary } from "../types";
import { usd } from "./model-cost";
import { useModelEditContext } from "./model-edit-context";
import {
  canSettleTokens, previewSettlement, receiptDigest, receiptLineValid,
  type ReceiptLine, type SettlementFields,
} from "./model-settlement";

type Props = {
  call: ModelCallSummary;
  busy: boolean;
  outdated: boolean;
  submit: (action:()=>Promise<string>)=>void;
  close: ()=>void;
};

function confirmation(interrupted:boolean, zero:boolean, mode:SettlementFields["mode"]) {
  if (!interrupted) return zero ? "Подтверждаю нулевой расход по этой строке счёта" : "Сумма и строка счёта относятся к этому вызову";
  if (zero) return "Поставщик подтвердил отсутствие начисления за этот вызов";
  return mode==="tokens" ? "Поставщик подтвердил итоговые счётчики этого вызова"
    : "Поставщик подтвердил итоговую сумму за этот вызов";
}

export function ModelSettlementForm({call,busy,outdated,submit,close}:Props) {
  const check=useModelEditContext();
  const hint=useId(), note=useId();
  const info=call.details, rates=info.reservation;
  const requestId=receiptIdentifier(info.requestId);
  const [fields,setFields]=useState<SettlementFields>({mode:"amount",amount:"",
    input:String(info.inputTokens ?? ""),output:String(info.outputTokens ?? "")});
  const [line,setLine]=useState<ReceiptLine>({method:globalThis.crypto?.subtle?"id":"hash",value:""});
  const [confirmed,setConfirmed]=useState(false);
  const preview=previewSettlement(call,fields);
  const valid=receiptLineValid(line);
  const locked=busy || outdated;
  const ready=!locked && valid && preview!==null;
  const delta=preview ? preview.costMicros-call.charged_micros : 0;
  const update=(change:Partial<SettlementFields>)=>{
    setFields({...fields,...change});
    setConfirmed(false);
  };
  return <form className="connection-form connection-edit connection-settlement"
    aria-label={"Сверка расхода "+call.id} onSubmit={e=>{
      e.preventDefault();
      if (!ready || !confirmed || !preview) return;
      setConfirmed(false);
      // Keep the original only in this attempt's closure, never on the
      // disabled form if the response is lost.
      setLine({method:line.method,value:""});
      submit(async()=>{
        check();
        const receiptSha256=await receiptDigest(line);
        check();
        const result=await api.settleModelCall({callId:call.id,failed:call.status==="failed_unknown" || call.status==="reserved",
          costMicros:preview.costMicros,body:{...preview.body,receiptSha256}},check);
        close();
        return (result.replayed?"Расход уже был учтён. ":"Расход подтверждён. ") + usd(preview.costMicros)
          + ". Повторной отправки нет.";
      });
    }}>
    <p>Вызов {call.id} · версия {call.revision}. Запуск {call.run_id}.
      {requestId && <> Запрос {requestId}.</>}</p>
    {call.interrupted && <p className="connection-call__failure">
      Этап прерван. Поставщик мог выполнить запрос. Сверьте итоговую сумму или счётчики с данными поставщика.
    </p>}
    <div className="connection-receipt-line">
      <label className="field"><span>Данные строки счёта</span>
        <select value={line.method} disabled={locked} onChange={e=>{
          setLine({method:e.target.value==="id"?"id":"hash",value:""});setConfirmed(false);
        }}>
          {globalThis.crypto?.subtle && <option value="id">Идентификатор</option>}
          <option value="hash">Готовый SHA-256</option>
        </select>
      </label>
      <label className="field"><span>{line.method==="id"?"Идентификатор строки счёта":"SHA-256 строки счёта"}</span>
        <input type="text" autoComplete="off" spellCheck={false} required value={line.value} disabled={locked}
          aria-invalid={Boolean(line.value) && !valid} aria-describedby={hint}
          onChange={e=>{setLine({...line,value:e.target.value});setConfirmed(false);}}/>
      </label>
    </div>
    <p id={hint}>{line.method==="id"
      ? "Укажите уникальную строку с поставщиком и номером счёта, до 512 символов без пробелов по краям. На сервер уйдёт только SHA-256 идентификатора."
      : "Укажите SHA-256 идентификатора в UTF-8. Нужны 64 шестнадцатеричных символа в нижнем регистре."}</p>
    {canSettleTokens(call) && <label className="field"><span>Способ сверки</span>
      <select disabled={locked} value={fields.mode} onChange={e=>update({mode:e.target.value==="tokens"?"tokens":"amount"})}>
        <option value="amount">По итоговой сумме</option><option value="tokens">По счётчикам токенов</option>
      </select>
    </label>}
    {fields.mode==="tokens" && canSettleTokens(call) && rates?.kind==="tokens" ? <>
      <label className="field"><span>Входных токенов</span>
        <input type="text" inputMode="numeric" value={fields.input} readOnly={info.inputTokens!=null}
          required disabled={locked} aria-describedby={note} onChange={e=>update({input:e.target.value})}/>
      </label>
      <label className="field"><span>Токенов ответа</span>
        <input type="text" inputMode="numeric" value={fields.output} readOnly={info.outputTokens!=null}
          required disabled={locked} aria-describedby={note} onChange={e=>update({output:e.target.value})}/>
      </label>
      <p id={note}>Тариф вызова за миллион токенов · вход {rates.inputMicros} $ · ответ {rates.outputMicros} $.
        {info.totalTokens!=null && <> Всего должно быть {info.totalTokens} токенов.</>}
        {!preview && " Проверьте оба целых счётчика и их сумму."}</p>
    </> : <>
      <label className="field"><span>Подтверждённый расход, $</span>
        <input type="text" inputMode="decimal" value={fields.amount} disabled={locked} required
          aria-describedby={note} aria-invalid={Boolean(fields.amount) && !preview}
          onChange={e=>update({amount:e.target.value})}/>
      </label>
      <p id={note}>{Object.hasOwn(info,"serverTools") &&
        "Сверьте полную сумму за вызов. В неё может входить плата за инструменты, которую нельзя рассчитать по токенам. "}
        До шести знаков после запятой. Ноль допустим только при подтверждении поставщика.</p>
    </>}
    {preview && <p aria-live="polite">Резерв {usd(call.charged_micros)} заменится на <b>{usd(preview.costMicros)}</b>.
      {delta>0 ? <span className="connection-call__failure"> Сверх резерва {usd(delta)}.</span>
        : delta<0 ? " Освободится "+usd(-delta)+"." : " Занятый лимит не изменится."}</p>}
    <p>Сверка изменит только учёт расходов. Состояние запуска и доставки сохранится.</p>
    <label className="connection-confirm">
      <input type="checkbox" checked={confirmed} required disabled={!ready} onChange={e=>setConfirmed(e.target.checked)}/>
      {confirmation(call.interrupted===true,preview?.costMicros===0,fields.mode)}
    </label>
    <div className="connection-actions">
      <button className="button button--primary" disabled={!ready || !confirmed}>Подтвердить расход</button>
      <button className="button button--secondary" type="button" onClick={close} disabled={busy}>Отмена</button>
    </div>
  </form>;
}
