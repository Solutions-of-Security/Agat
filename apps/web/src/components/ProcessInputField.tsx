import { useEffect, useId, useRef, useState } from "react";

import { api } from "../lib/api";
import { PROCESS_INPUT_FILE_ACCEPT, readProcessInputFiles } from "../processInputFiles";
import type { ProcessInputFile } from "../types";

export function ProcessInputField({ processId, version, open, busy, onReadyChange, onFilesChange, onTextChange }: {
  processId: string | null;
  version: number | "draft";
  open: boolean;
  busy: boolean;
  onReadyChange: (ready: boolean) => void;
  onFilesChange: (files: ProcessInputFile[]) => void;
  onTextChange?: () => void;
}) {
  const fileId = useId();
  const filePicker = useRef<HTMLInputElement>(null);
  const selection = useRef(0);
  const [input, setInput] = useState("");
  const [files, setFiles] = useState<ProcessInputFile[]>([]);
  const [readingFiles, setReadingFiles] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [hasTemplate, setHasTemplate] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    selection.current++;
    onReadyChange(false);
    setLoading(true);
    setError(null);
    setInput("");
    setHasTemplate(false);
    setFiles([]);
    setFileError(null);
    setReadingFiles(false);
    onFilesChange([]);
    if (!open || !processId) return;
    void api.processVersion(processId, version).then((document) => {
      if (cancelled) return;
      const template = document.graph.nodes.find((node) => node.type === "start")?.config.inputTemplate ?? "";
      setInput(template);
      setHasTemplate(Boolean(template));
      setLoading(false);
    }).catch(() => {
      if (cancelled) return;
      setLoading(false);
      setError("Не удалось загрузить входные данные этой версии процесса.");
    });
    return () => { cancelled = true; selection.current++; };
  }, [processId, version, open, attempt, onReadyChange, onFilesChange]);

  useEffect(() => {
    onReadyChange(Boolean(open && processId && !loading && !error && !readingFiles && !fileError));
  }, [open, processId, loading, error, readingFiles, fileError, onReadyChange]);

  async function selectFiles(selected: File[]) {
    const requestId = ++selection.current;
    setReadingFiles(true);
    setFileError(null);
    setFiles([]);
    onFilesChange([]);
    onReadyChange(false);
    try {
      const next = await readProcessInputFiles(selected);
      if (selection.current !== requestId) return;
      setFiles(next);
      onFilesChange(next);
    } catch (error) {
      if (selection.current === requestId) setFileError(error instanceof Error ? error.message : "Не удалось прочитать файлы");
    } finally {
      if (selection.current === requestId) setReadingFiles(false);
    }
  }

  function removeFile(index: number) {
    const next = files.filter((_, current) => current !== index);
    setFiles(next);
    onFilesChange(next);
    setFileError(null);
  }

  return (
    <>
      <label className="field">
        <span>Входные данные</span>
        <textarea
          name="input"
          required={!files.length}
          rows={hasTemplate ? 16 : 7}
          maxLength={100_000}
          placeholder="Задача, исходные данные, ограничения и критерии результата"
          value={input}
          onChange={(event) => { setInput(event.target.value); onTextChange?.(); }}
          disabled={busy || loading || Boolean(error)}
          aria-describedby="process-input-help"
        />
        <small id="process-input-help">
          {loading ? "Загружаем шаблон входных данных…" : hasTemplate
            ? "Подставлен шаблон процесса. Заполните отмеченные параметры и проверьте значения по умолчанию."
            : "Вставьте текст, добавьте файлы или используйте оба способа."}
        </small>
      </label>
      <div className="field process-input-files">
        <label htmlFor={fileId}>Файлы для процесса</label>
        <input ref={filePicker} id={fileId} type="file" hidden multiple accept={PROCESS_INPUT_FILE_ACCEPT}
          disabled={busy || loading || readingFiles || Boolean(error)} aria-describedby={`${fileId}-help`}
          onChange={event => {
            const selected = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (selected.length) void selectFiles(selected);
          }} />
        <button type="button" className="button button--secondary" disabled={busy || loading || readingFiles || Boolean(error)}
          aria-describedby={`${fileId}-help`} onClick={() => filePicker.current?.click()}>Выбрать файлы</button>
        <small id={`${fileId}-help`}>TXT, MD, CSV, TSV, JSON, PDF и DOCX. До 20 файлов, всего до 5 МиБ; текст и файлы вместе — до 100 000 символов. В процессах очистки файлы сохраняются в исходных форматах, несколько файлов — одним ZIP. PDF сохраняет вёрстку, поиск и выделение. Сканы распознаются локально на русском и английском; OCR — до 20 страниц за запуск.</small>
        {readingFiles ? <p role="status">Читаем файлы…</p> : null}
        {files.length ? <small role="status">Выбрано файлов: {files.length}</small> : null}
        {files.length ? <ul className="process-input-files__list" aria-label="Выбранные файлы">{files.map((file, index) =>
          <li key={`${index}:${file.name}`}><span>{file.name}</span><button type="button" className="button button--secondary"
            aria-label={`Удалить файл ${file.name}`} disabled={busy || readingFiles} onClick={() => removeFile(index)}>Удалить</button></li>
        )}</ul> : null}
        {fileError ? <div role="alert"><p className="form-error">{fileError}</p><button type="button" className="button button--secondary" disabled={busy}
          onClick={() => { setFileError(null); }}>Продолжить без файлов</button></div> : null}
      </div>
      {error ? <div role="alert">
        <p className="form-error">{error}</p>
        <button className="button button--secondary" type="button" disabled={busy} onClick={() => setAttempt((value) => value + 1)}>Повторить загрузку входных данных</button>
      </div> : null}
    </>
  );
}
