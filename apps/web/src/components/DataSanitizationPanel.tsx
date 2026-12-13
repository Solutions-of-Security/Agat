import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { downloadSanitized, readSanitizationFiles, sanitizedArchive, sanitizationEntities, type SanitizationResult } from "../dataSanitization";
import { Icon } from "./Icon";
import "./data-sanitization.css";

interface Props {
  collections: Array<{ id: string; name: string }>;
  canManage: boolean;
  onChanged: () => Promise<void>;
  onClose: () => void;
}

export function DataSanitizationPanel({ collections, canManage, onChanged, onClose }: Props) {
  const [mode, setMode] = useState<"text" | "files">("text");
  const [text, setText] = useState("");
  const [name, setName] = useState("input.txt");
  const [files, setFiles] = useState<File[]>([]);
  const [personal, setPersonal] = useState(true);
  const [commercial, setCommercial] = useState(true);
  const [people, setPeople] = useState("");
  const [companies, setCompanies] = useState("");
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SanitizationResult | null>(null);
  const [selectedFile, setSelectedFile] = useState(0);
  const [collectionId, setCollectionId] = useState("");
  const [saved, setSaved] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; controller.current?.abort(); };
  }, []);

  function clearResult() { setResult(null); setSaved([]); setSelectedFile(0); setError(null); }

  async function process(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearResult(); setBusy(true);
    const request = new AbortController();
    controller.current?.abort(); controller.current = request;
    try {
      const sources = mode === "text" ? [{ name, content: text }] : await readSanitizationFiles(files);
      if (request.signal.aborted) return;
      const output = await api.sanitizeData({ files: sources, options: { personal, commercial },
        entities: sanitizationEntities(people, companies) }, request.signal);
      if (!request.signal.aborted) setResult(output);
    } catch (reason) {
      if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : "Не удалось обработать данные");
    } finally {
      if (mounted.current && controller.current === request) { setBusy(false); controller.current = null; }
    }
  }

  async function saveCopies() {
    if (!result || !collectionId || saving) return;
    setSaving(true); setError(null);
    try {
      for (const file of result.files) {
        if (!mounted.current) break;
        if (saved.includes(file.id) || !file.content.trim()) continue;
        await api.ingestKnowledgeDocument(collectionId, { name: file.name,
          mediaType: file.mediaType.startsWith("text/") ? file.mediaType : "text/plain", content: file.content });
        if (mounted.current) setSaved(current => [...current, file.id]);
      }
      if (mounted.current) await onChanged();
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : "Не удалось сохранить очищенные копии");
    } finally { if (mounted.current) setSaving(false); }
  }

  const preview = result?.files[selectedFile];
  const savableCount = result?.files.filter(file => file.content.trim()).length ?? 0;
  const locked = busy || saving;
  return (
    <section className="data-sanitization" aria-labelledby="data-sanitization-title">
      <header className="data-sanitization__header">
        <div><h2 id="data-sanitization-title">Обезличивание данных и файлов</h2>
          <p>Деперсонализация и декоммерциализация перед передачей материалов или загрузкой в базу знаний.</p></div>
        <button className="icon-button" type="button" onClick={onClose} disabled={saving} aria-label="Закрыть обезличивание"><Icon name="close" /></button>
      </header>
      <p className="data-sanitization__note">Обработка на сервере Агата без обращения к моделям. Исходники не сохраняются этим инструментом. Все выходные файлы получают нейтральные имена.</p>
      <form onSubmit={event => void process(event)}>
        <fieldset disabled={locked} onChange={clearResult}>
          <legend className="sr-only">Параметры обезличивания</legend>
          <div className="data-sanitization__choices" role="group" aria-label="Источник данных">
            <label><input type="radio" name="sanitization-source" checked={mode === "text"} onChange={() => setMode("text")} />Текст</label>
            <label><input type="radio" name="sanitization-source" checked={mode === "files"} onChange={() => setMode("files")} />Файлы</label>
          </div>
          {mode === "text" ? <>
            <label className="field"><span>Имя исходного файла</span><input value={name} onChange={event => setName(event.target.value)} required maxLength={200} autoComplete="off" /></label>
            <label className="field"><span>Исходный текст</span><textarea value={text} onChange={event => setText(event.target.value)} rows={6} required maxLength={1_000_000} spellCheck={false} placeholder="Вставьте текст, JSON или CSV. Укажите соответствующее расширение в имени файла." /></label>
          </> : <label className="field"><span>Файлы для обработки</span>
            <input type="file" multiple accept=".txt,.md,.csv,.tsv,.json,.pdf,.docx" onChange={event => setFiles(Array.from(event.target.files ?? []))} />
            <small>До 20 файлов, суммарно до 5 МиБ и 1 000 000 символов. TXT, MD, CSV, TSV, JSON, PDF и DOCX. PDF/DOCX преобразуются в TXT без оформления и вложений.</small>
            {files.length ? <small>Выбрано файлов: {files.length}</small> : null}
          </label>}
          <div className="data-sanitization__choices" role="group" aria-label="Виды обработки">
            <label><input type="checkbox" checked={personal} onChange={event => setPersonal(event.target.checked)} />Деперсонализация</label>
            <label><input type="checkbox" checked={commercial} onChange={event => setCommercial(event.target.checked)} />Декоммерциализация</label>
          </div>
          <p className="data-sanitization__note">Типовые контакты, реквизиты и суммы определяются автоматически. Найденные секреты удаляются в обоих режимах. Для имён, брендов и необычных обозначений дополните словарь.</p>
          <details className="data-sanitization__dictionary">
            <summary>Словарь имён и организаций</summary>
            <p>Одна сущность на строку. Варианты написания, склонения и транслитерацию разделяйте символом | — они получат один маркер во всех файлах.</p>
            <div className="data-sanitization__grid">
              <label className="field"><span>Люди и варианты имён</span><textarea rows={3} value={people} onChange={event => setPeople(event.target.value)} spellCheck={false} autoComplete="off" placeholder="Иванов Иван Иванович | Иванову Ивану Ивановичу | ivanov" maxLength={30_000} /></label>
              <label className="field"><span>Организации, бренды и проекты</span><textarea rows={3} value={companies} onChange={event => setCompanies(event.target.value)} spellCheck={false} autoComplete="off" placeholder="ООО «Пример» | Пример | Primer" maxLength={30_000} /></label>
            </div>
          </details>
        </fieldset>
        <div className="data-sanitization__actions">
          <button className="button button--primary" type="submit" disabled={locked || (!personal && !commercial) || (mode === "text" ? !text.trim() : !files.length)}>{busy ? "Обрабатываем…" : "Обезличить"}</button>
          {busy ? <button className="button button--secondary" type="button" onClick={() => controller.current?.abort()}>Отменить</button> : null}
        </div>
      </form>
      {error ? <p className="data-sanitization__error" role="alert">{error}</p> : null}
      {result && preview ? <section className="data-sanitization__result" aria-label="Результат обезличивания">
        <h3>Очищенные копии</h3>
        <p role="status">Файлов: {result.summary.files} · Замен: {result.summary.replacements} · Сущностей: {result.summary.entities}</p>
        <div className="data-sanitization__warnings">{result.warnings.map(warning => <p key={warning}>{warning}</p>)}</div>
        <label className="field"><span>Просмотр файла</span><select value={selectedFile} onChange={event => setSelectedFile(Number(event.target.value))}>
          {result.files.map((file, index) => <option value={index} key={file.id}>{file.name}</option>)}
        </select></label>
        {preview.warnings.length ? <div className="data-sanitization__warnings">{preview.warnings.map(warning => <p key={warning}>{warning}</p>)}</div> : null}
        <pre className="data-sanitization__preview" tabIndex={0} aria-label="Очищенный текст">{preview.content.length > 30_000 ? preview.content.slice(0, 30_000) + "\n… Предпросмотр сокращён. Полный текст доступен в скачанном файле." : preview.content || "Пустой файл"}</pre>
        <div className="data-sanitization__actions">
          <button className="button button--primary" type="button" onClick={() => downloadSanitized(sanitizedArchive(result.archiveBase64), "sanitized-files.zip")}><Icon name="save" size={16} />Скачать ZIP и отчёт</button>
          <button className="button button--secondary" type="button" onClick={() => downloadSanitized(new Blob([preview.content], { type: preview.mediaType }), preview.name)}>Скачать текущий файл</button>
        </div>
        {canManage && collections.length ? <div className="data-sanitization__save">
          <label className="field"><span>Коллекция для очищенных копий</span><select value={collectionId} disabled={saving || saved.length > 0} onChange={event => setCollectionId(event.target.value)}>
            <option value="">Выберите коллекцию</option>{collections.map(collection => <option key={collection.id} value={collection.id}>{collection.name}</option>)}
          </select></label>
          <button className="button button--secondary" type="button" disabled={!collectionId || saving || saved.length === savableCount} onClick={() => void saveCopies()}>{saving ? "Сохраняем…" : "Добавить очищенные копии"}</button>
          {savableCount < result.files.length ? <p>Пустые файлы доступны для скачивания и не добавляются в базу знаний.</p> : null}
          {saved.length ? <p role="status">Сохранено в коллекцию: {saved.length} из {savableCount}. Документы ожидают индексации.</p> : null}
        </div> : null}
      </section> : null}
    </section>
  );
}
