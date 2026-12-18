import {useEffect, useState, type ReactNode} from "react";
import {api} from "../lib/api";
import type {KnowledgeCollection, KnowledgeDocument} from "../types";

type Selection = {view: "all" | "attention"; cursors: string[]};
type Result = {
  selection: Selection;
  id: string;
  revision: string;
  page?: Awaited<ReturnType<typeof api.collectionDocuments>>;
  error?: string;
};

export function collectionRevision(c: KnowledgeCollection): string {
  return JSON.stringify([c.id, c.updatedAt, c.documentCount, c.readyDocuments, c.failedDocuments, c.attentionDocuments,
    c.indexingDocuments, c.documentsUpdatedAt, c.publicationsUpdatedAt, c.embeddedChunks, c.pendingJobs, c.dataProtected]);
}

export function CollectionDocuments({collection, recent, busy, children}: {
  collection: KnowledgeCollection;
  recent?: KnowledgeDocument[];
  busy: boolean;
  children: (document: KnowledgeDocument, refreshing: boolean) => ReactNode;
}) {
  // The launch dialog has no project-wide snapshot. Start directly on
  // the first page of the requested collection when the user opens it.
  const [selection, select] = useState<Selection | null>(recent ? null : {view: "all", cursors: []});
  const [response, setResponse] = useState<Result>();
  const id = collection.id;
  const revision = collectionRevision(collection);
  // Keep this page mounted during background refresh. A different project,
  // filter or cursor never reuses these rows.
  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    const {signal} = controller;
    void api.collectionDocuments(id, selection.view, selection.cursors.at(-1), signal)
      .then(page => { if (!signal.aborted) setResponse({selection, id, revision, page}); })
      .catch(() => {
        if (!signal.aborted) setResponse({selection, id, revision, error: "Не удалось загрузить документы коллекции."});
      });
    return () => controller.abort();
  }, [selection, id, revision]);

  const current = response && response.selection === selection && response.id === id ? response : undefined;
  const page = current?.page;
  const refreshing = Boolean(page && current?.revision !== revision);
  const documents = selection ? page?.documents : recent;
  const hidden = recent && collection.documentCount > recent.length;
  const attention = collection.attentionDocuments ?? collection.failedDocuments ?? 0;
  const position = selection?.cursors.length ?? 0;
  const controls = hidden || attention > 0 || (selection && (recent || selection.view === "attention" || position || page?.nextCursor));

  return <div className="knowledge-documents">
    {controls ? <div className="knowledge-pages" role="group" aria-label={`Документы коллекции ${collection.name}`}>
      {!selection && hidden ? <span>В обзоре показано {recent.length} из {collection.documentCount} документов.</span> : null}
      {hidden || selection ? <button type="button" className="button button--secondary" disabled={busy}
        aria-pressed={selection?.view === "all"} onClick={() => select({view: "all", cursors: []})}>Все документы</button> : null}
      {attention > 0 || selection?.view === "attention" ? <button type="button" className="button button--secondary" disabled={busy}
        aria-pressed={selection?.view === "attention"} onClick={() => select({view: "attention", cursors: []})}>
        Ошибки и проверка · {attention}</button> : null}
      {selection ? <>
        {recent ? <button type="button" className="button button--secondary" disabled={busy} onClick={() => select(null)}>К обзору</button> : null}
        {position || page?.nextCursor ? <>
          <button type="button" className="button button--secondary" disabled={busy || !position}
            onClick={() => select({...selection, cursors: selection.cursors.slice(0, -1)})}>Назад</button>
          <span role="status">Страница {position + 1}</span>
          <button type="button" className="button button--secondary" disabled={busy || !page?.nextCursor}
            onClick={() => page?.nextCursor && select({...selection, cursors: [...selection.cursors, page.nextCursor]})}>Далее</button>
        </> : null}
      </> : null}
    </div> : null}
    {refreshing ? <p role="status">Обновляем список документов…</p> : null}
    {current?.error && selection ? <div className="knowledge-pages" role="alert">{current.error}
      <button type="button" className="button button--secondary" disabled={busy}
        onClick={() => select({...selection})}>Повторить загрузку</button>
    </div> : !documents ? <p role="status">Загружаем документы…</p>
      : documents.length ? documents.map(document => children(document, refreshing))
      : position ? <p role="status">Документов на этой странице больше нет. Вернитесь на предыдущую страницу.</p>
      : selection?.view === "attention" ? <p role="status">Документов с ошибками или ожидающих проверки нет.</p>
      : !hidden ? <p>Документов пока нет.</p> : null}
  </div>;
}
