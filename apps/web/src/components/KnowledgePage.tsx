import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";

import { documentIndexLabel, knowledgeDocumentHref, readKnowledgeFile } from "../knowledge";
import type { workspaceCapabilities } from "../navigation";
import { CollectionDocuments, collectionRevision } from "./CollectionDocuments";
import { KnowledgeCollectionForm } from "./KnowledgeCollectionForm";
import { KnowledgeDocumentPreview } from "./KnowledgeDocumentPreview";
import { DataSanitizationPanel } from "./DataSanitizationPanel";
import { MemoryPanel } from "./MemoryPanel";
import { api, ApiError } from "../lib/api";
import type { MemoryTarget } from "../memory";
import { activeProjectId } from "../lib/auth";
import type {
  Agent,
  ComputeNode,
  KnowledgeDocument,
  KnowledgeOverview,
  KnowledgeSnapshot,
} from "../types";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";
import { useRecoveryTarget, useRecoveryFocus } from "../hooks/useRecoveryTarget";

interface KnowledgePageProps {
  overview: KnowledgeOverview;
  projectId: string;
  agents: Agent[];
  nodes: ComputeNode[];
  access: Pick<ReturnType<typeof workspaceCapabilities>, "canDesign" | "canCreateRuns" | "canReviewExtraction" | "canExportKnowledge" | "canChangeMemory" | "canReadMemoryHistory">;
  onChanged: () => Promise<void>;
}

type KnowledgeWrite = "collection" | "document" | "memory" | "memory-entry" | "other";

function formatDate(value: string | null): string {
  if (!value) return "без срока";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function KnowledgePage({ overview, projectId, agents, nodes, access, onChanged }: KnowledgePageProps) {
  const recovery = useRecoveryTarget();
  const requestAction = useActionDialog();
  const [snapshot, setSnapshot] = useState<KnowledgeSnapshot | null>(null);
  const [snapshotProjectId, setSnapshotProjectId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [writing, setWriting] = useState<KnowledgeWrite | null>(null);
  const [awaitingSnapshot, setAwaitingSnapshot] = useState(false);
  const [snapshotStale, setSnapshotStale] = useState(false);
  const retryWithOverview = useRef(false);
  const busy = writing !== null || awaitingSnapshot || snapshotStale;
  const [publicationPending, setPublicationPending] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<{ projectId: string; message: string } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [ingestCollectionId, setIngestCollectionId] = useState<string | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryKind, setMemoryKind] = useState<"working" | "episodic">("working");
  const [memorySeconds, setMemorySeconds] = useState("86400");
  const [sanitizationOpen, setSanitizationOpen] = useState(false);
  const [documentContent, setDocumentContent] = useState("");
  const [documentName, setDocumentName] = useState("");
  const [documentBase64, setDocumentBase64] = useState<string | null>(null);
  const [fileReading, setFileReading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const fileErrorId = useId();
  const fileReadId = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const [documentMediaType, setDocumentMediaType] = useState("text/plain");
  useRecoveryFocus(recovery.get("collectionId") ? `knowledge-${recovery.get("collectionId")}` : null, snapshot);

  const memoryRevision = `${overview.counts.activeMemory}:${overview.memoryRevision ?? ""}`;
  const loadedMemoryRevision = snapshot && `${snapshot.counts.activeMemory}:${snapshot.memoryRevision ?? ""}`;
  const expectedRevision = useRef(memoryRevision);
  useLayoutEffect(() => { expectedRevision.current = memoryRevision; }, [memoryRevision]);
  const revision = `${overview.counts.collections}:${overview.counts.documents}:${overview.counts.embeddedChunks}:${overview.counts.pendingJobs}:${memoryRevision}:${overview.collections.map(collectionRevision).join(",")}`;
  const embeddingModels = useMemo(
    () => [...new Set(nodes.flatMap((node) => node.embeddingModels))].sort(),
    [nodes],
  );
  const { canDesign: canManage, canCreateRuns: canSaveMemory, canExportKnowledge: canExport } = access;
  const activeRequest = useRef<AbortController | null>(null);
  const [memoryReadBlocked, setMemoryReadBlocked] = useState(false);
  const closedMemory = useRef(new Set<string>());
  const uncertainMemory = useRef(new Map<string, MemoryTarget>());
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeRequest.current?.abort();
    };
  }, []);
  const current = useCallback(() => mounted.current && activeProjectId() === projectId, [projectId]);
  const refreshDetailed = useCallback(async () => {
    if (!current()) return;
    retryWithOverview.current = false;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const { signal } = controller;
    setLoading(true);
    try {
      const next = await api.knowledge(signal);
      if (signal.aborted || !current()) return;
      let unverified = false;
      for (const entry of next.memory) {
        const target = uncertainMemory.current.get(entry.id);
        if (target) {
          // A successful read can still be an earlier snapshot. Verify
          // the immutable version separately after a lost acknowledgement.
          try {
            const page = await api.memoryHistory(target, signal);
            if (signal.aborted || !current()) return;
            if (page.history.some(row => row.version >= target.version)) closedMemory.current.add(entry.id);
            uncertainMemory.current.delete(entry.id);
          } catch {
            if (signal.aborted || !current()) return;
            unverified = true;
            break;
          }
        }
        if (closedMemory.current.has(entry.id)) {
          unverified = true;
          break;
        }
      }
      setMemoryReadBlocked(unverified);
      setSnapshot(unverified ? {...next, memory: []} : next);
      retryWithOverview.current = unverified || `${next.counts.activeMemory}:${next.memoryRevision ?? ""}` !== expectedRevision.current;
      setSnapshotStale(false);
      setAwaitingSnapshot(false);
      setSnapshotProjectId(projectId);
      setError(null);
    } catch (requestError) {
      if (signal.aborted || !current()) return;
      retryWithOverview.current = true;
      setSnapshotStale(true);
      setError(requestError instanceof Error ? requestError.message : "Не удалось загрузить базу знаний");
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [projectId, current]);

  useEffect(() => {
    void refreshDetailed();
    return () => activeRequest.current?.abort();
  }, [refreshDetailed, revision]);

  // A failed read can be the final document change. Retry on the next
  // overview, even if its revision is unchanged. A committed write keeps
  // its explicit recovery action until we can safely re-enable mutations.
  useEffect(() => {
    if (retryWithOverview.current && !awaitingSnapshot) void refreshDetailed();
  }, [overview, refreshDetailed, awaitingSnapshot]);

  async function mutate(kind: KnowledgeWrite, action: () => Promise<unknown>, after?: () => void, onRejected?: (message: string, cause: unknown) => void) {
    if (!current()) return;
    let saved = false;
    setWriting(kind);
    setError(null);
    setUploadNotice(null);
    try {
      await action();
      if (!current()) return;
      saved = true;
      // A newer overview can abort our refresh and start another one.
      // Only a successful post-write snapshot makes old actions safe again.
      setAwaitingSnapshot(true);
      after?.();
      await Promise.all([refreshDetailed(), onChanged()]);
    } catch (requestError) {
      if (!current()) return;
      const message = requestError instanceof Error && requestError.message.trim()
        ? requestError.message : "Не удалось выполнить операцию в базе знаний";
      // Refresh failures after a successful write belong to the page. The
      // form has closed and the user should not repeat a committed write.
      if (!saved && onRejected) onRejected(message, requestError);
      else setError(message);
    } finally {
      setWriting(null);
    }
  }

  function resetDocumentForm() {
    fileReadId.current += 1;
    if (fileInput.current) fileInput.current.value = "";
    setFileError(null);
    setFileReading(false);
    clearDocumentFields();
  }

  function clearDocumentFields() {
    setDocumentContent("");
    setDocumentName("");
    setDocumentMediaType("text/plain");
    setDocumentBase64(null);
  }

  function ingestDocument(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ingestCollectionId || busy || fileReading || fileError !== null) return;
    const data = new FormData(event.currentTarget);
    const metadata = { name: documentName, sourceUri: String(data.get("sourceUri") ?? ""), mediaType: documentMediaType };
    void mutate("document", async () => {
      const document = documentBase64 !== null
        ? await api.uploadKnowledgeDocument(ingestCollectionId, { ...metadata, contentBase64: documentBase64 })
        : await api.ingestKnowledgeDocument(ingestCollectionId, { ...metadata, content: documentContent });
      if ("upload" in document && (document.upload as { disposition: string }).disposition === "existing") {
        setUploadNotice({ projectId, message: `Файл «${documentName}» уже загружен как «${document.name}». Открыт сохранённый документ с текущим состоянием проверки и индексации.` });
      }
      window.location.hash = knowledgeDocumentHref(projectId, document.id);
    }, () => {
      setIngestCollectionId(null);
      resetDocumentForm();
    });
  }

  async function readDocumentFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    const readId = ++fileReadId.current;
    // Keep editable text until its replacement is readable. A previous binary
    // attachment must never outlive its selection in the native file input.
    if (documentBase64 !== null) clearDocumentFields();
    if (!file) {
      setFileReading(false);
      return;
    }
    setFileError(null);
    setFileReading(true);
    setError(null);
    try {
      const selection = await readKnowledgeFile(file);
      if (readId !== fileReadId.current) return;
      setDocumentName(selection.name);
      setDocumentMediaType(selection.mediaType);
      setDocumentBase64("contentBase64" in selection ? selection.contentBase64 : null);
      setDocumentContent("content" in selection ? selection.content : "");
    } catch (reason) {
      if (readId !== fileReadId.current) return;
      input.value = "";
      setFileError(reason instanceof Error && !(reason instanceof DOMException) && reason.message.trim()
        ? reason.message : "Не удалось прочитать файл. Выберите его снова.");
    } finally {
      if (readId === fileReadId.current) setFileReading(false);
    }
  }

  function saveMemory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const kind = data.get("kind") === "episodic" ? "episodic" : "working";
    void mutate("memory", () => api.saveMemory({
      content: String(data.get("content") ?? ""),
      agentId: String(data.get("agentId") ?? "") || null,
      ...(kind === "working" ? {kind, ttlSeconds: Number(data.get("ttlSeconds") ?? 86_400)} : {kind}),
    }), () => setMemoryOpen(false));
  }

  async function protectCollection(id: string, name: string, documentCount: number) {
    if (documentCount > 0) {
      const decision = await requestAction({
        title: "Включить защищённую индексацию?",
        description: "Вернуться к обычной индексации в этой коллекции нельзя.",
        subject: name,
        subjectLabel: "Коллекция",
        impact: "Старые векторы будут удалены. Поиск станет доступен после повторной индексации на внутренней модели.",
        recovery: "Тексты попадут в очередь автоматически. Загруженные файлы нужно заново разобрать и проверить.",
        confirmLabel: "Включить и переиндексировать",
        tone: "warning",
      });
      if (!decision.confirmed) return;
    }
    await mutate("other", () => api.protectKnowledgeCollection(id));
  }

  async function removeCollection(id: string, name: string) {
    const decision = await requestAction({
      title: "Удалить коллекцию знаний?",
      description: "Агенты перестанут находить материалы этой коллекции при следующих запусках.",
      subject: name,
      subjectLabel: "Коллекция",
      impact: "Коллекция, документы, chunks и embeddings будут удалены. Артефакты и trace уже завершённых запусков не изменятся.",
      recovery: "Создайте коллекцию заново, повторно загрузите источники и дождитесь индексации.",
      confirmLabel: "Удалить коллекцию",
      tone: "danger",
    });
    if (!decision.confirmed) return;
    void mutate("other", () => api.deleteKnowledgeCollection(id));
  }

  async function removeDocument(document: KnowledgeDocument) {
    const decision = await requestAction({
      title: "Удалить документ?",
      description: "Документ больше не будет участвовать в поиске по базе знаний.",
      subject: document.name,
      subjectLabel: "Документ",
      impact: "Исходный документ, его chunks и embeddings будут удалены из коллекции.",
      recovery: "Загрузите документ повторно и дождитесь новой индексации.",
      confirmLabel: "Удалить документ",
      tone: "danger",
    });
    if (!decision.confirmed) return;
    void mutate("other", () => api.deleteKnowledgeDocument(document.id));
  }

  function mutateMemory(target: MemoryTarget, apply: () => Promise<void>) {
    if (busy) return;
    const {id} = target;
    const hidePrevious = () => setSnapshot(previous => previous && {
      ...previous,
      memory: previous.memory.filter(item => item.id !== id),
    });
    void mutate("memory-entry", apply, () => {
      closedMemory.current.add(id);
      hidePrevious();
    }, (_message, cause) => {
      if (!(cause instanceof ApiError && [400, 401, 403].includes(cause.status))) uncertainMemory.current.set(id, target);
      hidePrevious();
      setMemoryReadBlocked(true);
      void refreshDetailed();
    });
  }

  async function exportKnowledge() {
    setWriting("other");
    setError(null);
    try {
      const blob = await api.exportKnowledge();
      downloadBlob(blob, `agat-knowledge-${projectId}.json`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось экспортировать knowledge base");
    } finally {
      setWriting(null);
    }
  }

  const data = snapshot && snapshotProjectId === projectId
    ? snapshot
    : { ...overview, documents: [], memory: [] };
  const memoryUnavailable = memoryReadBlocked || snapshotStale || snapshotProjectId !== projectId || loadedMemoryRevision !== memoryRevision;
  const previewId = recovery.get("documentId");
  const creatingCollection = createOpen && canManage;
  // Worker heartbeats change independently of the document revision. Use the
  // project overview without invalidating the open archive page or draft.
  const workerCounts = new Map(overview.collections.map(item => [item.id, item.embeddingWorkers]));

  return (
    <main className="main-column section-page knowledge-page" id="knowledge">
      <div className="page-title page-title--section knowledge-page__title">
        <div>
          <h1>Локальные знания</h1>
          <p>Соберите документы проекта в коллекции, чтобы находить ответы со ссылками на источник.</p>
        </div>
        <div className="knowledge-page__actions">
          {canSaveMemory ? <button className="button button--secondary" type="button" aria-expanded={sanitizationOpen} onClick={() => setSanitizationOpen(value => !value)}>
            Обезличить данные
          </button> : null}
          <button className="button button--secondary" type="button" disabled={busy || !canExport} onClick={() => void exportKnowledge()}>
            <Icon name="save" size={16} />Экспорт
          </button>
          <button className="button button--secondary" type="button" disabled={busy || !canSaveMemory} onClick={() => { setMemoryKind("working"); setMemorySeconds("86400"); setMemoryOpen(value => !value); }}>
            <Icon name="plus" size={16} />Память
          </button>
          <button className="button button--primary" type="button" disabled={busy || !canManage} onClick={() => setCreateOpen((value) => !value)}>
            <Icon name="plus" size={16} />Коллекция
          </button>
        </div>
      </div>

      {sanitizationOpen && canSaveMemory ? <DataSanitizationPanel key={projectId} collections={data.collections} canManage={canManage}
        onChanged={async () => { await Promise.all([refreshDetailed(), onChanged()]); }} onClose={() => setSanitizationOpen(false)} /> : null}

      <div className="live-source knowledge-locality">
        <span><i />Локальный поиск</span>
        <p>Узел строит индекс своей моделью. Координатор хранит фрагменты и векторы.</p>
        <strong>Известных моделей · {embeddingModels.length}</strong>
      </div>

      <section className="knowledge-summary" aria-label="Состояние локальной базы знаний">
        <div><strong>{data.counts.collections}</strong><span>коллекций</span></div>
        <div><strong>{data.counts.documents}</strong><span>документов</span></div>
        <div><strong>{data.counts.embeddedChunks}/{data.counts.chunks}</strong><span>фрагментов в индексе</span></div>
        <div><strong>{data.counts.activeMemory}</strong><span>записей памяти</span></div>
      </section>

      {error ? <button className="connection-toast knowledge-page__error" type="button" onClick={() => setError(null)}>{error}</button> : null}
      {(awaitingSnapshot || snapshotStale) && !loading ? <div className="knowledge-pages" role="status">
        {awaitingSnapshot ? "Изменения сохранены. Чтобы продолжить, обновите список документов."
          : "Сведения о документах могут быть устаревшими. Обновите список, чтобы проверить индексацию."}
        <button className="button button--secondary" type="button" onClick={() => void refreshDetailed()}>Повторить обновление списка</button>
      </div> : null}
      {uploadNotice?.projectId === projectId ? <p role="status">{uploadNotice.message}</p> : null}

      {previewId ? <KnowledgeDocumentPreview
        key={JSON.stringify([projectId, recovery.get("projectId"), previewId])} documentId={previewId} projectId={projectId}
        requestedProjectId={recovery.get("projectId")} chunkId={recovery.get("chunkId")} expectedSha256={recovery.get("sha256")}
        pageNumber={Number(recovery.get("page") || 1)} collections={data.collections}
        canReview={access.canReviewExtraction}
        onReviewed={async () => { await Promise.all([refreshDetailed(), onChanged()]); }}
        onClose={() => { window.location.hash = "#knowledge"; }} /> : null}

      {creatingCollection ? (
        <KnowledgeCollectionForm models={embeddingModels} busy={busy} creating={writing === "collection"} onClose={() => setCreateOpen(false)}
          onCreate={(input, onRejected) => void mutate("collection", () => api.createKnowledgeCollection(input), () => setCreateOpen(false), onRejected)} />
      ) : null}

      {memoryOpen && canSaveMemory ? (
        <form className="knowledge-form" onSubmit={saveMemory}>
          <header><div><strong>Новая запись памяти</strong><small>Текст смогут получать агенты в будущих заданиях проекта.</small></div><button className="icon-button" type="button" onClick={() => setMemoryOpen(false)} aria-label="Закрыть"><Icon name="close" /></button></header>
          <div className="knowledge-form__grid">
            <label className="field"><span>Тип</span><select name="kind" value={memoryKind} onChange={event => setMemoryKind(event.target.value === "episodic" ? "episodic" : "working")}><option value="working">Временная запись</option><option value="episodic">Заметка без срока</option></select></label>
            <label className="field"><span>Агент</span><select name="agentId" defaultValue=""><option value="">Все агенты проекта</option>{agents.map((agent) => <option value={agent.id} key={agent.id}>{agent.name}</option>)}</select></label>
            {memoryKind === "working" ? <label className="field"><span>Срок в секундах</span><input name="ttlSeconds" type="number" required min={60} max={2_592_000} value={memorySeconds} onChange={event => setMemorySeconds(event.target.value)} /></label>
              : <small>Заметка сохранится до отзыва или удаления.</small>}
          </div>
          <label className="field"><span>Содержимое</span><textarea name="content" rows={4} required maxLength={20_000} placeholder="Проверенный факт, решение оператора или контекст для следующих запусков" /></label>
          <footer><button className="button button--primary" type="submit" disabled={busy}>{writing === "memory" ? "Сохраняем…" : "Сохранить запись"}</button></footer>
        </form>
      ) : null}

      {data.collections.length === 0 && !creatingCollection && (
        <section className="large-empty-state">
          <Icon name="knowledge" size={34} />
          <h2>Коллекций пока нет</h2>
          <p>Создайте коллекцию и добавьте PDF, DOCX, CSV, XLSX или текстовый документ. После индексации коллекцию можно подключить к запуску или процессу.</p>
          {canManage ? <button className="button button--primary" type="button" disabled={busy} onClick={() => setCreateOpen(true)}><Icon name="plus" size={16} />Создать первую коллекцию</button> : null}
        </section>
      )}
      {data.collections.length > 0 && (
        <section className="knowledge-collection-list" aria-label="Knowledge collections">
          {data.collections.map((collection) => {
            const documents = data.documents.filter((document) => document.collectionId === collection.id);
            const workers = workerCounts.get(collection.id) ?? collection.embeddingWorkers;
            const progress = collection.chunkCount === 0 ? 0 : Math.floor(100 * collection.embeddedChunks / collection.chunkCount);
            return (
              <article className="knowledge-collection" id={`knowledge-${collection.id}`} tabIndex={-1} key={collection.id}>
                <header>
                  <span className="knowledge-collection__icon"><Icon name="knowledge" size={21} /></span>
                  <div>
                    <h2>{collection.name}</h2>
                    <p>{collection.description || "Описание не задано"}</p>
                  </div>
                  <span className={`knowledge-worker-state${workers > 0 ? " is-online" : ""}`} role="status">
                    <i />{workers > 0 ? `Узлов с моделью · ${workers}` : "Нет узла с моделью"}
                  </span>
                  <div className="knowledge-collection__actions">
                    <button className="button button--secondary" type="button" disabled={!canManage || busy} onClick={() => { resetDocumentForm(); setIngestCollectionId(collection.id); }}><Icon name="plus" size={14} />Документ</button>
                    <button className="icon-button icon-button--danger" type="button" disabled={!canManage || busy} onClick={() => void removeCollection(collection.id, collection.name)} aria-label={`Удалить коллекцию ${collection.name}`}><Icon name="trash" size={16} /></button>
                  </div>
                </header>
                <div className="data-policy-notice">
                  {collection.dataProtected ? <strong>Защищённая индексация · только внутренние модели со всеми допусками</strong> : <>
                    <p>Для процесса «Обработка запросов» нужна внутренняя индексация. Выключить её для этой коллекции будет нельзя.</p>
                    <button type="button" className="button button--secondary" disabled={!canManage || busy} onClick={() => void protectCollection(collection.id, collection.name, collection.documentCount)}>Включить защищённую индексацию</button>
                  </>}
                </div>
                <div className="knowledge-collection__meta">
                  <span><small>Модель</small><code title={collection.embeddingModel}>{collection.embeddingModel}</code></span>
                  <span><small>Размер / перекрытие</small><strong>{collection.chunkSize} / {collection.chunkOverlap}</strong></span>
                  <span><small>TOP K</small><strong>{collection.topK}</strong></span>
                  <span><small>Готово документов</small><strong>{collection.readyDocuments}/{collection.documentCount}</strong></span>
                </div>
                <div className="knowledge-progress"><span><i style={{ width: `${progress}%` }} /></span><small>В индексе {collection.embeddedChunks} из {collection.chunkCount} · {progress}%</small></div>
                {!snapshotStale && !loading && workers === 0 && collection.pendingJobs > 0 && (
                  <p className="knowledge-index-wait">
                    Для индексации нужен подключённый узел с моделью <b>{collection.embeddingModel}</b>.
                    Задания сохранены. Загружать документы повторно не нужно.
                  </p>
                )}

                {ingestCollectionId === collection.id ? (
                  <form className="knowledge-ingest" onSubmit={ingestDocument}>
                    <header><strong>Добавить документ</strong><button className="icon-button" type="button" onClick={() => { resetDocumentForm(); setIngestCollectionId(null); }} aria-label="Закрыть"><Icon name="close" size={17} /></button></header>
                    <div className="knowledge-form__grid">
                      <label className="field"><span>Название</span><input required readOnly={fileReading} maxLength={180} value={documentName} onChange={(event) => setDocumentName(event.target.value)} placeholder="Privacy policy.md" /></label>
                      <label className="field"><span>Source URI</span><input name="sourceUri" maxLength={2_048} placeholder="agat://handbook/privacy" /></label>
                      <label className="field"><span>Media type</span><input required readOnly={fileReading || documentBase64 !== null} maxLength={120} value={documentMediaType} onChange={(event) => setDocumentMediaType(event.target.value)} /></label>
                      <label className="field knowledge-file"><span>PDF, DOCX, CSV, XLSX до 5 МиБ · текст UTF-8 до 2 МБ</span>
                        <input ref={fileInput} disabled={busy} type="file" aria-invalid={fileError !== null}
                          aria-describedby={fileError !== null ? fileErrorId : undefined} accept="application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/*,.pdf,.docx,.xlsx,.md,.txt,.csv,.json" onChange={(event) => void readDocumentFile(event)} /></label>
                    </div>
                    {fileError !== null && (
                      <div className="knowledge-file-error">
                        <span role="alert" id={fileErrorId}>{fileError}</span>
                        <button className="button button--secondary" type="button" onClick={() => setFileError(null)}>
                          {documentContent || documentName ? "Вернуться к черновику" : "Ввести текст"}
                        </button>
                      </div>
                    )}
                    {documentBase64 !== null ? <p>Файл выбран. После загрузки откроется предпросмотр извлечённого текста.</p> : <label className="field"><span>Текст</span><textarea required readOnly={fileReading} rows={7} maxLength={2_000_000} value={documentContent} onChange={(event) => setDocumentContent(event.target.value)} placeholder="Вставьте текст или выберите файл" /></label>}
                    <footer><small>Разбор выполняется локально. PDF/DOCX требуют проверки извлечённого текста перед индексацией. Для CSV нужен UTF-8, для XLSX — копия без формул и макросов. Даты и форматирование ячеек не интерпретируются. PDF-сканы требуют OCR.</small><button className="button button--primary" type="submit" disabled={busy || fileReading || fileError !== null}>{fileReading ? "Читаем файл…" : writing === "document" ? "Разбираем документ…" : "Загрузить и разобрать"}</button></footer>
                  </form>
                ) : null}

                <CollectionDocuments key={projectId} collection={collection} recent={documents} busy={busy}>
                  {(document, refreshing) => (
                    <div className="knowledge-document" key={document.id}>
                      <span className={`knowledge-document__status is-${document.status}`}><i />{documentIndexLabel(document, workers)}</span>
                      <div><a href={knowledgeDocumentHref(projectId, document.id)}>{document.name}</a><small>{document.sourceUri ?? document.mediaType} · SHA {document.contentSha256.slice(0, 10)}</small>{document.error ? <em role="alert">{document.error}</em> : null}
                        <label className="data-policy-publication"><input type="checkbox" checked={publicationPending[document.id] ?? document.publication?.isPublic === true} disabled={!canManage || busy || refreshing || (!document.publication?.isPublic && !document.publication?.revisionSha256)} onChange={event => {
                          const isPublic = event.target.checked;
                          setPublicationPending(current => ({ ...current, [document.id]: isPublic }));
                          void mutate("other", () => api.setDocumentPublication(document.id, isPublic, document.publication?.revisionSha256)).finally(() => setPublicationPending(current => { const next = { ...current }; delete next[document.id]; return next; }));
                        }} />Подтверждаю публичность этой версии документа</label>
                        {document.publication?.updatedBy ? <small>Отметил: {document.publication.updatedBy} · {formatDate(document.publication.updatedAt!)}</small> : null}
                      </div>
                      <span>В индексе {document.embeddedCount}/{document.chunkCount}</span>
                      <time>{formatDate(document.updatedAt)}</time>
                      <button className="button button--secondary" type="button" disabled={!canManage || busy || refreshing} onClick={() => void mutate("other", () => api.reindexKnowledgeDocument(document.id))} aria-label={`Переиндексировать ${document.name}`}>Переиндексировать</button>
                      <button className="icon-button icon-button--danger" type="button" disabled={!canManage || busy || refreshing} onClick={() => void removeDocument(document)} aria-label={`Удалить документ ${document.name}`}><Icon name="trash" size={15} /></button>
                    </div>
                  )}
                </CollectionDocuments>
              </article>
            );
          })}
        </section>
      )}

      <MemoryPanel entries={data.memory} total={data.counts.activeMemory} projectId={projectId}
        unavailable={memoryUnavailable} refreshing={loading || writing !== null}
        canDelete={canManage} canChange={access.canChangeMemory} canReadHistory={access.canReadMemoryHistory}
        busy={busy} onMutate={mutateMemory} onRefresh={() => {
          void refreshDetailed();
          void onChanged().catch(() => setError("Не удалось обновить обзор проекта"));
        }} />

      {loading ? <p className="knowledge-loading">Обновляем состояние индексации…</p> : null}
    </main>
  );
}
