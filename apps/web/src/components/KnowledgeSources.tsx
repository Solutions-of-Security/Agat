import React from "react";
import { createKnowledgeCitationResolver, knowledgeSourceHref, knowledgeSourceLocation } from "../knowledge";
import type { KnowledgeSource, Stage } from "../types";

export function KnowledgeLinkedOutput({ text, sources }: { text: string; sources: KnowledgeSource[] }) {
  return <pre>{createKnowledgeCitationResolver(sources)(text).map((part, index) => part.source
    ? <a key={index} href={knowledgeSourceHref(part.source)} title={part.source.provenance.documentName}>{part.text}</a>
    : part.text)}</pre>;
}

export function KnowledgeSources({ sources, stages, history = false }: { sources: KnowledgeSource[]; stages: Stage[]; history?: boolean }) {
  if (!sources.length) return null;
  return <section className="knowledge-sources" aria-label={history ? "История поиска" : "Источники результата"}>
    <h4>{history ? "История поиска" : "Источники Knowledge"}</h4>
    <p>{history ? "Здесь собраны найденные фрагменты. Один и тот же фрагмент может встречаться в нескольких попытках."
      : "Фрагменты, переданные модели. Откройте документ, чтобы проверить выводы отчёта."}</p>
    {sources.map((source) => <details key={`${source.retrievalId}:${source.marker}`}>
      <summary><span>[{source.marker}] </span><a href={knowledgeSourceHref(source)}>{source.provenance.documentName} · {knowledgeSourceLocation(source)}</a>
        <small>Этап: {stages.find((stage) => stage.id === source.stageId)?.agent.name ?? source.stageId}
          {history && (typeof source.stageAttempt === "number" && Number.isSafeInteger(source.stageAttempt) && source.stageAttempt > 0
            ? " · Попытка " + source.stageAttempt : " · Номер попытки неизвестен")}</small></summary>
      <blockquote>{source.content ?? source.excerpt}</blockquote>
      <small>Символы {source.provenance.charStart}–{source.provenance.charEnd} · SHA-256 фрагмента: <code>{source.provenance.chunkSha256}</code></small>
    </details>)}
  </section>;
}
