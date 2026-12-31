import React from "react";
import { createKnowledgeCitationResolver, knowledgeSourceHref, knowledgeSourceLocation } from "../knowledge";
import type { KnowledgeSource, Stage } from "../types";

export function KnowledgeLinkedOutput({ text, sources, runId }: { text: string; runId?: string; sources: KnowledgeSource[] }) {
  return <pre>{createKnowledgeCitationResolver(sources)(text).map((part, index) => part.source
    ? <a key={index} href={knowledgeSourceHref(part.source, runId)} title={part.source.provenance.documentName}>{part.text}</a>
    : part.text)}</pre>;
}

export function KnowledgeSources({ sources, stages, runId, history = false }: { runId?: string; sources: KnowledgeSource[]; stages: Stage[]; history?: boolean }) {
  if (!sources.length) return null;
  return <section className="knowledge-sources" aria-label={history ? "История поиска" : "Источники результата"}>
    <h4>{history ? "История поиска" : "Источники результата"}</h4>
    <p>{history ? "Здесь собраны найденные фрагменты. Один и тот же фрагмент может встречаться в нескольких попытках."
      : "Фрагменты, переданные модели. Откройте документ, чтобы проверить выводы отчёта."}</p>
      {sources.map((entry) => {
        const { provenance } = entry;
        return (
          <div className="knowledge-source" key={`${entry.retrievalId}:${entry.marker}`}>
            <a href={knowledgeSourceHref(entry, runId)}>
              [{entry.marker}] {provenance.documentName} · {knowledgeSourceLocation(entry)}
            </a>
            <small>{provenance.collectionName} · {stages.find((stage) => stage.id === entry.stageId)?.agent.name ?? entry.stageId}{history && (typeof entry.stageAttempt === "number" && Number.isSafeInteger(entry.stageAttempt) && entry.stageAttempt > 0
                ? " · Попытка " + entry.stageAttempt : " · Номер попытки неизвестен")}</small>
            <details>
              <summary>Сохранённая цитата <span className="sr-only">[{entry.marker}] {provenance.documentName}</span></summary>
              <blockquote>{entry.content ?? entry.excerpt}</blockquote>
              <small>Символы {provenance.charStart}–{provenance.charEnd} · SHA-256 фрагмента <code>{provenance.chunkSha256}</code></small>
            </details>
          </div>
        );
      })}
  </section>;
}
