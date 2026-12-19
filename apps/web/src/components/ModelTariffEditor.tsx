import { useId, useState } from "react";
import { useModelEditContext } from "./model-edit-context";
import type { ModelRegistry } from "../types";
import { microsAsInteger, usd } from "./model-cost";
import { editTariff, tariffPreview, type Connection, type TariffDraft } from "./model-tariff";

type Props = {
  current:Connection;
  registry:ModelRegistry;
  busy:boolean;
  outdated:boolean;
  reload:()=>void;
  close:()=>void;
  save:(patch:{revision:number} & Record<string,number>, check:()=>void)=>void;
};

export function ModelTariffEditor({current,registry,busy,outdated,reload,close,save}:Props) {
  const [original]=useState(current);
  const check=useModelEditContext();
  const [fields,setFields]=useState(()=>editTariff(original));
  const [confirmed,setConfirmed]=useState(false);
  const hint=useId();
  const stale=original.id!==current.id || original.revision!==current.revision;
  const disabled=stale || outdated || busy;
  const fixed=original.provider==="a2a";
  const preview=tariffPreview(original,fields);
  const project=microsAsInteger(registry.spentMicros), used=microsAsInteger(current.spentMicros);
  const exceeds=preview && (project===null || used===null ||
    used+BigInt(preview.reservedMicros)>preview.budgetMicros ||
    project+BigInt(preview.reservedMicros)>registry.budgetMicros ||
    preview.reservedMicros>registry.runMicros);
  const input=(key:keyof TariffDraft,label:string) =>
    <label className="field"><span>{label}</span>
      <input name={key} type="text" inputMode={key==="input" || key==="output" ? "numeric" : "decimal"}
        disabled={disabled} autoComplete="off" aria-describedby={hint} required value={fields[key]}
        onChange={e=>{setFields({...fields,[key]:e.target.value});setConfirmed(false);}}/>
    </label>;
  return <form className="connection-form connection-edit" aria-label={"Тариф и бюджет "+original.name}
    onSubmit={e=>{
      e.preventDefault();
      if (!disabled && preview?.changed && confirmed) {
        setConfirmed(false);
        save(preview.patch,check);
      }
    }}>
    {fixed ? input("price","Цена черновика, $") : <>
      {input("input","Вход, $ за миллион токенов")}
      {input("output","Ответ, $ за миллион токенов")}
    </>}
    {input("budget","Лимит подключения, $")}
    <p id={hint}>{fixed ? "Укажите положительную цену до 2 000 $." :
      "Укажите целые верхние ставки от 1 до 1 000 000 $ за миллион токенов."} Лимит от 0 до 2 000 $. Для сумм допустимо до шести знаков после запятой.</p>
    {!stale && !outdated && <p aria-live="polite" className={preview ? undefined : "form-error"}>
      {preview ? <>Резерв на один вызов <strong>{usd(preview.reservedMicros)}</strong>. Уже занято {usd(current.spentMicros)}.
        {exceeds && <span className="connection-call__failure"> Для следующего вызова недостаточно лимита подключения, проекта или запуска.</span>}</>
        : "Проверьте тариф, лимит подключения и параметры окна модели."}
    </p>}
    {outdated ? <p className="form-error">Обновите журнал перед изменением тарифа.</p> : stale ?
      <p className="form-error" role="alert">Вы редактируете версию {original.revision}. Сейчас действует версия {current.revision}.
        При загрузке текущей версии введённые значения будут заменены.</p> : <>
      <p>Изменение создаст версию {original.revision+1}. Для новых отправок потребуется новое согласие.
        Ожидающие шаги с прежней версией остановятся. Предыдущие вызовы сохранят исходный тариф.</p>
      <label className="connection-confirm">
        <input type="checkbox" checked={confirmed} disabled={disabled || !preview?.changed}
          onChange={e=>setConfirmed(e.target.checked)} required/>
        Подтверждаю смену версии подключения
      </label>
    </>}
    <div className="connection-actions">
      {stale ? <button className="button button--primary" type="button" disabled={busy || outdated} onClick={reload}>
        Загрузить версию {current.revision}</button> :
        <button className="button button--primary" disabled={disabled || !preview?.changed || !confirmed}>Сохранить условия</button>}
      <button type="button" className="button button--secondary" onClick={close} disabled={busy}>Отмена</button>
    </div>
  </form>;
}
