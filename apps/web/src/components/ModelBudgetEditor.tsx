import { useId, useState } from "react";
import type { ModelBudget, ModelRegistry } from "../types";
import { dollarsToMicros } from "./model-tariff";
import { microsAsInteger, usd } from "./model-cost";

function amount(x:unknown):x is number {
  return typeof x==="number" && Number.isSafeInteger(x) && x>=0 && x<=2_000_000_000;
}

export function projectLimits(registry:ModelRegistry):ModelBudget|null {
  const {budgetRevision,budgetMicros,runMicros}=registry;
  if (!amount(budgetRevision) || !amount(budgetMicros) || !amount(runMicros) || runMicros>budgetMicros ||
      (budgetRevision===0 && budgetMicros!==0)) return null;
  return {budgetRevision,budgetMicros,runMicros};
}

export function confirmsLimits(current:ModelBudget|null,expected:ModelBudget) {
  return !!current && (current.budgetRevision>expected.budgetRevision ||
    (current.budgetRevision===expected.budgetRevision && current.budgetMicros===expected.budgetMicros &&
      current.runMicros===expected.runMicros));
}

const dollars=(amount:number)=>String(amount/1_000_000).replace(".",",");

export function ModelBudgetEditor({limits,spent,locked,save}:{
  limits:ModelBudget; spent:ModelRegistry["spentMicros"]; locked:boolean; save:(draft:ModelBudget)=>void;
}) {
  const hint=useId();
  const [project,setProject]=useState(()=>dollars(limits.budgetMicros));
  const [run,setRun]=useState(()=>dollars(limits.runMicros));
  const budgetMicros=dollarsToMicros(project),runMicros=dollarsToMicros(run);
  const changed=budgetMicros!==limits.budgetMicros || runMicros!==limits.runMicros;
  const used=microsAsInteger(spent);
  const problem=budgetMicros===null || runMicros===null
    ? "Укажите от 0 до 2 000 долларов, до шести знаков после запятой."
    : runMicros>budgetMicros ? "Лимит запуска не может быть больше лимита проекта." : "";
  return <form className="connection-form connection-edit" aria-label="Лимиты расходов проекта"
    onSubmit={event=>{
      event.preventDefault();
      if (locked || !changed || problem || budgetMicros===null || runMicros===null) return;
      save({budgetRevision:limits.budgetRevision,budgetMicros,runMicros});
    }}>
    <label className="field"><span>Всего на проект, $</span>
      <input name="project" type="text" inputMode="decimal" autoComplete="off" aria-describedby={hint}
        value={project} disabled={locked} onChange={e=>setProject(e.target.value)} required/>
    </label>
    <label className="field"><span>На один запуск, $</span>
      <input name="run" type="text" inputMode="decimal" autoComplete="off" aria-describedby={hint}
        value={run} disabled={locked} onChange={e=>setRun(e.target.value)} required/>
    </label>
    <p id={hint} aria-live="polite" className={problem ? "form-error" : undefined}>
      {problem || <>Версия {limits.budgetRevision} · занято {usd(spent)}. Изменение не отменяет прежние расходы и резервы.
        {runMicros===0 ? " Новые платные вызовы будут заблокированы."
          : used!==null && budgetMicros!==null && used>=budgetMicros ? " Свободных средств не останется." : ""}</>}
    </p>
    <button className="button button--primary" disabled={locked || !!problem || !changed}>Сохранить лимиты</button>
  </form>;
}
