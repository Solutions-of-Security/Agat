import React from "react";
import { sourcesForAttempts } from "../../../coordinator/src/knowledge-attempts";
import { createKnowledgeCitationResolver, knowledgeSourceHref } from "../knowledge";
import { draftFormula, reportForApproval } from "../reportPreview";
import { tableOperations } from "../reportTable";
import type { AgatEvent, Approval, KnowledgeSource, Run } from "../types";

export function ReportDraft({ run, approval, sources, events }: { run?: Run; approval: Approval; sources?: KnowledgeSource[]; events?: AgatEvent[] }) {
  const draft = reportForApproval(run, approval, events);
  if (!draft || !run) return null;
  const eligible = run.stages.filter(s => s.status === "completed" && s.position <= draft.reviewer.position);
  const resolve = createKnowledgeCitationResolver(sourcesForAttempts(sources ?? [], eligible));
  function references(markers: string[]) {
    return resolve(markers.map(marker => "[" + marker + "]").join(" ")).map(({ text, source }, index) => source
      ? <a key={index} href={knowledgeSourceHref(source)} title={source.provenance.documentName}>{text}</a> : text);
  }
  const { body, question, period, labels, requirements, table, cells } = draft;
  return <section className="report-draft" aria-label="Черновик отчёта">
    <header><h3>Черновик отчёта</h3><span>{period}</span></header>
    <p><strong>{question}</strong></p>
    {table && <section className="report-draft__table" aria-label="Параметры сравнения">
      <h4>{table.groupColumn} · {table.group}</h4>
      <p>{tableOperations[table.operation]} · лист «{table.sheet}»</p>
      <table>
        <thead><tr><th scope="col">{table.periodColumn}</th><th scope="col">{table.valueColumn}</th>
          {cells && <th scope="col">Ячейка</th>}</tr></thead>
        <tbody>{[table.firstPeriod, table.secondPeriod].map((item, i) => <tr key={item}>
          <th scope="row">{item}</th>
          <td><strong>{String(body.calculations[0].operands[i]).replace(".", ",")}</strong></td>
          {cells && <td><code>{cells[i]}</code></td>}
        </tr>)}</tbody>
      </table>
    </section>}
    {requirements.length > 0 && <details><summary>Требования к отчёту ({requirements.length})</summary>
      <ul>{requirements.map((text, i) => <li key={i}>{text}</li>)}</ul>
    </details>}
    <p>{body.summary}</p>
    <h4>Утверждения и источники</h4>
    <ul>{body.claims.map((c, i) => <li key={i}>{c.text} {references(c.sourceRefs)}</li>)}</ul>
    {body.calculations.length > 0 && <><h4>Расчёты</h4>
      <ul>{body.calculations.map((c, i) => <li key={i}><strong>{draftFormula(c)}</strong> {references(c.sourceRefs)}</li>)}</ul></>}
    {body.limitations.length > 0 && <><h4>Ограничения</h4>
      <ul>{body.limitations.map((text, i) => <li key={i}>{text}</li>)}</ul></>}
    <p className="report-draft__check">{table ? <>Сверьте выбранные строки и единицы измерения с документом. Проверьте, что выводы относятся к указанной группе.</>
      : labels.length ? <>Метки в задании · <strong>{labels.join(", ")}</strong>.
      Сверьте числа со строками нужной группы в документе.</> : <>Обязательные метки не заданы.
      Проверьте, что значения относятся к нужной группе и периоду.</>}
      {sources === undefined && <> <a href={"#runs/" + approval.runId}>Открыть запуск и источники</a></>}
    </p>
  </section>;
}
