import { useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";

import { knowledgeDocumentHref, readKnowledgeFile } from "../knowledge";
import type { workspaceCapabilities } from "../navigation";
import { CollectionDocuments, collectionRevision } from "./CollectionDocuments";
import { KnowledgeDocumentPreview } from "./KnowledgeDocumentPreview";
import { DataSanitizationPanel } from "./DataSanitizationPanel";
import { api } from "../lib/api";
import type {
  Agent,
  ComputeNode,
  KnowledgeDocument,
  KnowledgeOverview,
  KnowledgeSnapshot,
  MemoryEntry,
} from "../types";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";
import { useRecoveryTarget, useRecoveryFocus } from "../hooks/useRecoveryTarget";

interface KnowledgePageProps {
  overview: KnowledgeOverview;
  projectId: string;
  agents: Agent[];
  nodes: ComputeNode[];
  access: Pick<ReturnType<typeof workspaceCapabilities>, "canDesign" | "canCreateRuns" | "canReviewExtraction" | "canExportKnowledge">;
  onChanged: () => Promise<void>;
}

const documentStatusCopy: Record<KnowledgeDocument["status"], string> = {
  pending: "В очереди",
  indexing: "Индексируется",
  ready: "Готов",
  failed: "Ошибка",
  review_required: "Проверьте текст",
};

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
  const [writing, setWriting] = useState(false);
  const [awaitingSnapshot, setAwaitingSnapshot] = useState(false);
  const busy = writing || awaitingSnapshot;
  const [publicationPending, setPublicationPending] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<{ projectId: string; message: string } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [ingestCollectionId, setIngestCollectionId] = useState<string | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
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

  const revision = `${overview.counts.collections}:${overview.counts.documents}:${overview.counts.embeddedChunks}:${overview.counts.pendingJobs}:${overview.counts.activeMemory}:${overview.collections.map(collectionRevision).join(",")}`;
  const embeddingModels = useMemo(
    () => [...new Set(nodes.flatMap((node) => node.embeddingModels))].sort(),
    [nodes],
  );
  const { canDesign: canManage, canCreateRuns: canSaveMemory, canExportKnowledge: canExport } = access;
  const activeRequest = useRef<AbortController | null>(null);
  const refreshDetailed = useCallback(async () => {
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const { signal } = controller;
    setLoading(true);
    try {
      const next = await api.knowledge(signal);
      if (signal.aborted) return;
      setSnapshot(next);
      setAwaitingSnapshot(false);
      setSnapshotProjectId(projectId);
      setError(null);
    } catch (requestError) {
      if (!signal.aborted) setError(requestError instanceof Error ? requestError.message : "Не удалось загрузить базу знаний");
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void refreshDetailed();
    return () => activeRequest.current?.abort();
  }, [refreshDetailed, revision]);

  async function mutate(action: () => Promise<unknown>, after?: () => void) {
    setWriting(true);
    setError(null);
    setUploadNotice(null);
    try {
      await action();
      // A newer overview can abort our refresh and start another one.
      // Only a successful post-write snapshot makes old actions safe again.
      setAwaitingSnapshot(true);
      after?.();
      await Promise.all([refreshDetailed(), onChanged()]);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Операция knowledge base завершилась ошибкой");
    } finally {
      setWriting(false);
    }
  }

  function createCollection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void mutate(() => api.createKnowledgeCollection({
      name: String(data.get("name") ?? ""),
      description: String(data.get("description") ?? ""),
      embeddingModel: String(data.get("embeddingModel") ?? ""),
      ...(data.get("chunkSize") ? { chunkSize: Number(data.get("chunkSize")) } : {}),
      chunkOverlap: Number(data.get("chunkOverlap") ?? 160),
      topK: Number(data.get("topK") ?? 6),
    }), () => setCreateOpen(false));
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
    void mutate(async () => {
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
    const data = new FormData(event.currentTarget);
    const kind = data.get("kind") === "episodic" ? "episodic" : "working";
    void mutate(() => api.saveMemory({
      kind,
      content: String(data.get("content") ?? ""),
      agentId: String(data.get("agentId") ?? "") || null,
      ttlSeconds: kind === "working" ? Number(data.get("ttlSeconds") ?? 86_400) : undefined,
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
    await mutate(() => api.protectKnowledgeCollection(id));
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
    void mutate(() => api.deleteKnowledgeCollection(id));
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
    void mutate(() => api.deleteKnowledgeDocument(document.id));
  }

  async function removeMemory(entry: MemoryEntry) {
    const memoryKind = entry.kind === "episodic" ? "эпизодическую" : "рабочую";
    const decision = await requestAction({
      title: `Удалить ${memoryKind} память?`,
      description: "Эта запись больше не будет доступна агентам в текущем проекте.",
      subject: entry.content.slice(0, 120),
      subjectLabel: "Запись памяти",
      impact: "Запись и её индекс будут удалены из активной памяти.",
      recovery: "Содержимое можно сохранить повторно только вручную, если исходный текст остался у оператора.",
      confirmLabel: "Удалить память",
      tone: "danger",
    });
    if (!decision.confirmed) return;
    void mutate(() => api.deleteMemory(entry.id));
  }

  async function exportKnowledge() {
    setWriting(true);
    setError(null);
    try {
      const blob = await api.exportKnowledge();
      downloadBlob(blob, `agat-knowledge-${projectId}.json`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось экспортировать knowledge base");
    } finally {
      setWriting(false);
    }
  }

  const data = snapshot && snapshotProjectId === projectId
    ? snapshot
    : { ...overview, documents: [], memory: [] };
  const previewId = recovery.get("documentId");

  return (
    <main className="main-column section-page knowledge-page" id="knowledge">
      <div className="page-title page-title--section knowledge-page__title">
        <div>
          <h1>Локальные знания</h1>
          <p>Project-scoped RAG, управляемая память и provenance каждого найденного фрагмента</p>
        </div>
        <div className="knowledge-page__actions">
          {canSaveMemory ? <button className="button button--secondary" type="button" aria-expanded={sanitizationOpen} onClick={() => setSanitizationOpen(value => !value)}>
            Обезличить данные
          </button> : null}
          <button className="button button--secondary" type="button" disabled={busy || !canExport} onClick={() => void exportKnowledge()}>
            <Icon name="save" size={16} />Экспорт
          </button>
          <button className="button button--secondary" type="button" disabled={busy || !canSaveMemory} onClick={() => setMemoryOpen((value) => !value)}>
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
        <span><i />LOCAL ONLY</span>
        <p>Worker вычисляет embeddings на своём model endpoint; coordinator хранит chunks и vectors, но не обращается к модели.</p>
        <strong>{embeddingModels.length} embedding models</strong>
      </div>

      <section className="knowledge-summary" aria-label="Состояние локальной базы знаний">
        <div><strong>{data.counts.collections}</strong><span>коллекций</span></div>
        <div><strong>{data.counts.documents}</strong><span>документов</span></div>
        <div><strong>{data.counts.embeddedChunks}/{data.counts.chunks}</strong><span>chunks готовы</span></div>
        <div><strong>{data.counts.activeMemory}</strong><span>memory entries</span></div>
      </section>

      {error ? <button className="connection-toast knowledge-page__error" type="button" onClick={() => setError(null)}>{error}</button> : null}
      {awaitingSnapshot && !loading ? <div className="knowledge-pages" role="status">
        Изменения сохранены. Чтобы продолжить, обновите список документов.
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

      {createOpen ? (
        <form className="knowledge-form" onSubmit={createCollection}>
          <header><div><strong>Новая коллекция</strong><small>Embedding-модель закрепляется и не меняется после индексации</small></div><button className="icon-button" type="button" onClick={() => setCreateOpen(false)} aria-label="Закрыть"><Icon name="close" /></button></header>
          <div className="knowledge-form__grid">
            <label className="field"><span>Название</span><input name="name" required maxLength={120} autoFocus placeholder="Product handbook" /></label>
            <label className="field"><span>Embedding-модель</span><input name="embeddingModel" required maxLength={200} defaultValue={embeddingModels[0] ?? "embeddinggemma"} list="embedding-model-options" /></label>
            <label className="field"><span>Размер фрагмента</span><input name="chunkSize" type="number" min={400} max={4_000} defaultValue={1_200} placeholder="1 200" aria-describedby="chunk-size-hint" /></label>
            <label className="field"><span>Перекрытие</span><input name="chunkOverlap" type="number" min={0} max={1_000} defaultValue={160} aria-describedby="chunk-size-hint" /></label>
            <label className="field"><span>Top K</span><input name="topK" type="number" min={1} max={20} defaultValue={6} /></label>
          </div>
          <small id="chunk-size-hint">Размер и перекрытие указаны в единицах UTF-16. Для EmbeddingGemma каждый фрагмент дополнительно ограничен 2 040 байтами UTF-8.</small>
          <label className="field"><span>Описание</span><textarea name="description" rows={2} maxLength={1_000} placeholder="Какие знания входят и для каких задач" /></label>
          <footer><button className="button button--primary" type="submit" disabled={busy}>{busy ? "Создаём…" : "Создать коллекцию"}</button></footer>
          <datalist id="embedding-model-options">{embeddingModels.map((model) => <option value={model} key={model} />)}</datalist>
        </form>
      ) : null}

      {memoryOpen ? (
        <form className="knowledge-form" onSubmit={saveMemory}>
          <header><div><strong>Сохранить память явно</strong><small>Working memory имеет TTL; episodic не истекает и удаляется только вручную</small></div><button className="icon-button" type="button" onClick={() => setMemoryOpen(false)} aria-label="Закрыть"><Icon name="close" /></button></header>
          <div className="knowledge-form__grid">
            <label className="field"><span>Тип</span><select name="kind" defaultValue="working"><option value="working">Working · с TTL</option><option value="episodic">Episodic · постоянная</option></select></label>
            <label className="field"><span>Агент</span><select name="agentId" defaultValue=""><option value="">Все агенты проекта</option>{agents.map((agent) => <option value={agent.id} key={agent.id}>{agent.name}</option>)}</select></label>
            <label className="field"><span>TTL working memory, сек.</span><input name="ttlSeconds" type="number" min={60} max={2_592_000} defaultValue={86_400} /></label>
          </div>
          <label className="field"><span>Содержимое</span><textarea name="content" rows={4} required maxLength={20_000} placeholder="Проверенный факт, решение оператора или контекст для следующих запусков" /></label>
          <footer><button className="button button--primary" type="submit" disabled={busy}>{busy ? "Сохраняем…" : "Сохранить явно"}</button></footer>
        </form>
      ) : null}

      {data.collections.length === 0 ? (
        <section className="large-empty-state">
          <Icon name="knowledge" size={34} />
          <h2>Коллекций пока нет</h2>
          <p>Создайте коллекцию, выберите локальную embedding-модель и добавьте PDF, DOCX, CSV, XLSX или текстовый документ. После индексации коллекцию можно подключить к запуску или процессу.</p>
          {canManage ? <button className="button button--primary" type="button" onClick={() => setCreateOpen(true)}><Icon name="plus" size={16} />Создать первую коллекцию</button> : null}
        </section>
      ) : (
        <section className="knowledge-collection-list" aria-label="Knowledge collections">
          {data.collections.map((collection) => {
            const documents = data.documents.filter((document) => document.collectionId === collection.id);
            const progress = collection.chunkCount === 0 ? 0 : Math.round(collection.embeddedChunks / collection.chunkCount * 100);
            return (
              <article className="knowledge-collection" id={`knowledge-${collection.id}`} tabIndex={-1} key={collection.id}>
                <header>
                  <span className="knowledge-collection__icon"><Icon name="knowledge" size={21} /></span>
                  <div>
                    <h2>{collection.name}</h2>
                    <p>{collection.description || "Описание не задано"}</p>
                  </div>
                  <span className={`knowledge-worker-state${collection.embeddingWorkers > 0 ? " is-online" : ""}`}><i />{collection.embeddingWorkers > 0 ? `${collection.embeddingWorkers} worker` : "нет embedding worker"}</span>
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
                  <span><small>MODEL</small><code>{collection.embeddingModel}</code></span>
                  <span><small>CHUNK</small><strong>{collection.chunkSize} / {collection.chunkOverlap}</strong></span>
                  <span><small>TOP K</small><strong>{collection.topK}</strong></span>
                  <span><small>DOCS</small><strong>{collection.readyDocuments}/{collection.documentCount}</strong></span>
                </div>
                <div className="knowledge-progress"><span><i style={{ width: `${progress}%` }} /></span><small>{collection.embeddedChunks} из {collection.chunkCount} chunks · {progress}%</small></div>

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
                    <footer><small>Разбор выполняется локально. PDF/DOCX требуют проверки извлечённого текста перед индексацией. Для CSV нужен UTF-8, для XLSX — копия без формул и макросов. Даты и форматирование ячеек не интерпретируются. PDF-сканы требуют OCR.</small><button className="button button--primary" type="submit" disabled={busy || fileReading || fileError !== null}>{fileReading ? "Читаем файл…" : busy ? "Разбираем документ…" : "Загрузить и разобрать"}</button></footer>
                  </form>
                ) : null}

                <CollectionDocuments key={projectId} collection={collection} recent={documents} busy={busy}>
                  {(document, refreshing) => (
                    <div className="knowledge-document" key={document.id}>
                      <span className={`knowledge-document__status is-${document.status}`}><i />{documentStatusCopy[document.status]}</span>
                      <div><a href={knowledgeDocumentHref(projectId, document.id)}>{document.name}</a><small>{document.sourceUri ?? document.mediaType} · SHA {document.contentSha256.slice(0, 10)}</small>{document.error ? <em role="alert">{document.error}</em> : null}
                        <label className="data-policy-publication"><input type="checkbox" checked={publicationPending[document.id] ?? document.publication?.isPublic === true} disabled={!canManage || busy || refreshing || (!document.publication?.isPublic && !document.publication?.revisionSha256)} onChange={event => {
                          const isPublic = event.target.checked;
                          setPublicationPending(current => ({ ...current, [document.id]: isPublic }));
                          void mutate(() => api.setDocumentPublication(document.id, isPublic, document.publication?.revisionSha256)).finally(() => setPublicationPending(current => { const next = { ...current }; delete next[document.id]; return next; }));
                        }} />Подтверждаю публичность этой версии документа</label>
                        {document.publication?.updatedBy ? <small>Отметил: {document.publication.updatedBy} · {formatDate(document.publication.updatedAt!)}</small> : null}
                      </div>
                      <span>{document.embeddedCount}/{document.chunkCount} chunks</span>
                      <time>{formatDate(document.updatedAt)}</time>
                      <button className="button button--secondary" type="button" disabled={!canManage || busy || refreshing} onClick={() => void mutate(() => api.reindexKnowledgeDocument(document.id))} aria-label={`Переиндексировать ${document.name}`}>Переиндексировать</button>
                      <button className="icon-button icon-button--danger" type="button" disabled={!canManage || busy || refreshing} onClick={() => void removeDocument(document)} aria-label={`Удалить документ ${document.name}`}><Icon name="trash" size={15} /></button>
                    </div>
                  )}
                </CollectionDocuments>
              </article>
            );
          })}
        </section>
      )}

      <section className="knowledge-memory">
        <header><div><span>MEMORY</span><h2>Управляемая память</h2></div><small>Автоматической вечной памяти нет: episodic записи появляются только после явного сохранения.</small></header>
        {data.memory.length === 0 ? <p className="knowledge-memory__empty">Активных memory entries нет.</p> : (
          <div>{data.memory.map((entry) => (
            <article key={entry.id}>
              <span className={`memory-kind memory-kind--${entry.kind}`}>{entry.kind}</span>
              <p>{entry.provenance?.profile === "report-claim.v1" && (
                <><a href={`#runs/${encodeURIComponent(entry.provenance.runId)}`}
                  title={`Утверждение ${entry.provenance.claimId} · решение №${entry.provenance.revision} · ${entry.provenance.citations.map(c => c.marker).join(", ")}`}>Из отчёта</a> · </>
              )}{entry.content}</p>
              <small>{entry.agentName ?? "Все агенты"} · {entry.expiresAt ? `истекает ${formatDate(entry.expiresAt)}` : "без срока"} · SHA {entry.contentSha256.slice(0, 10)}</small>
              <button className="icon-button icon-button--danger" type="button" disabled={!canManage || busy} onClick={() => void removeMemory(entry)} aria-label="Удалить memory entry"><Icon name="trash" size={15} /></button>
            </article>
          ))}</div>
        )}
      </section>

      {loading ? <p className="knowledge-loading">Обновляем состояние индексации…</p> : null}
    </main>
  );
}
