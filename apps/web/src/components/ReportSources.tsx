import { useState, type MouseEventHandler } from "react";
import { documentIndexLabel, knowledgeDocumentHref } from "../knowledge";
import type { KnowledgeCollection } from "../types";
import { CollectionDocuments } from "./CollectionDocuments";

interface Props {
  projectId: string;
  busy: boolean;
  onOpen: MouseEventHandler<HTMLAnchorElement>;
}

function SourceCollection({ collection, projectId, busy, onOpen }: Props & { collection: KnowledgeCollection }) {
  const [expanded, setExpanded] = useState(false);
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>
      <span>{collection.name}</span>
      <small>Готово {collection.readyDocuments} из {collection.documentCount}</small>
    </summary>
    {expanded && <>
      <p>Здесь показаны документы для поиска. В готовом отчёте проверьте ссылки на выбранные фрагменты.</p>
      <CollectionDocuments collection={collection} busy={busy}>
        {(document, refreshing) => <div className="report-source" key={document.id}>
          {busy || refreshing ? <span>{document.name}</span> : <a
            href={knowledgeDocumentHref(projectId, document.id, document.contentSha256)}
            onClick={onOpen}>{document.name}</a>}
          <span>{documentIndexLabel(document, collection.embeddingWorkers)}</span>
        </div>}
      </CollectionDocuments>
    </>}
  </details>;
}

export function ReportSources({ sources, ...props }: Props & { sources: KnowledgeCollection[] }) {
  return <section className="report-sources" aria-label="Источники отчёта">
    <h3>Источники отчёта</h3>
    {sources.map(collection => <SourceCollection {...props} key={collection.id} collection={collection} />)}
  </section>;
}
