import { useEffect, useId, useMemo, useRef, useState } from "react";

import { api } from "../lib/api";
import { PROCESS_INPUT_FILE_ACCEPT, ProcessInputFileError, readProcessFormFiles, readProcessInputFiles } from "../processInputFiles";
import { prepareStartForm, readStartFields } from "../processForms";
import type { ProcessFormData, ProcessInputFile, ProcessStartForm, ProcessVersionDocument } from "../types";
import { ProcessFormFields } from "./ProcessFormFields";

export function ProcessInputField({ processId, version, open, busy, onReadyChange, onFilesChange, onTextChange, onVersionLoaded }: {
  processId: string | null;
  version: number | "draft";
  open: boolean;
  busy: boolean;
  onReadyChange: (ready: boolean) => void;
  onVersionLoaded: (version: ProcessVersionDocument) => void;
  onFilesChange: (files: ProcessInputFile[]) => void;
  onTextChange?: () => void;
}) {
  const fileId = useId();
  const filePicker = useRef<HTMLInputElement>(null);
  const selection = useRef(0);
  const [input, setInput] = useState("");
  const [form, setForm] = useState<ProcessStartForm>();
  const [values, setValues] = useState<ProcessFormData>({});
  const prepared = useMemo(() => form && prepareStartForm(form, values), [form, values]);
  const [files, setFiles] = useState<ProcessInputFile[]>([]);
  const [chosenFiles, setChosenFiles] = useState<ReadonlyMap<string, File>>(() => new Map());
  const hasFileFields = form?.fields.some(field => field.type === "file");
  const formReady = !form || Boolean(prepared?.input && files.length === chosenFiles.size && form.fields.every(field =>
    field.type !== "file" || (!field.required && !chosenFiles.has(field.id)) || files.some(file => file.fieldId === field.id)));
  const [readingFiles, setReadingFiles] = useState(false);
  const [fileError, setFileError] = useState<ProcessInputFileError | null>(null);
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
    setForm(undefined);
    setValues({});
    setChosenFiles(new Map());
    setHasTemplate(false);
    setFiles([]);
    setFileError(null);
    setReadingFiles(false);
    onFilesChange([]);
    if (!open || !processId) return;
    void api.processVersion(processId, version).then((document) => {
      if (cancelled) return;
      const {schema, template} = readStartFields(document, processId, version);
      onVersionLoaded(document);
      setForm(schema);
      setInput(template);
      setHasTemplate(Boolean(template));
      setLoading(false);
    }).catch(() => {
      if (cancelled) return;
      setLoading(false);
      setError("Не удалось загрузить входные данные этой версии процесса.");
    });
    return () => { cancelled = true; selection.current++; };
  }, [processId, version, open, attempt, onReadyChange, onFilesChange, onVersionLoaded]);

  useEffect(() => {
    onReadyChange(Boolean(open && processId && !loading && !error && !readingFiles && fileError === null && formReady));
  }, [open, processId, loading, error, readingFiles, fileError, formReady, files, onReadyChange]);

  function chooseFormFile(key: string, file?: File) {
    if (!form) return;
    const next = new Map(chosenFiles);
    if (file) next.set(key, file);
    else next.delete(key);
    setChosenFiles(next);
    void selectFiles(() => readProcessFormFiles(form.fields, next));
  }

  async function selectFiles(read: () => Promise<ProcessInputFile[]>) {
    const requestId = ++selection.current;
    setReadingFiles(true);
    setFileError(null);
    setFiles([]);
    onFilesChange([]);
    onReadyChange(false);
    try {
      const next = await read();
      if (selection.current !== requestId) return;
      setFiles(next);
      onFilesChange(next);
    } catch (error) {
      if (selection.current === requestId) {
        setFileError(error instanceof ProcessInputFileError ? error
          : new ProcessInputFileError(error instanceof Error && error.message.trim() ? error.message : "Не удалось прочитать файлы"));
      }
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

  if (loading) return <p role="status" className="process-field-help">Загружаем входные данные…</p>;

  if (error) return (
    <div role="alert">
      <p className="form-error">{error}</p>
      <button className="button button--secondary" type="button" disabled={busy} onClick={() => setAttempt(value => value + 1)}>
        Повторить загрузку входных данных
      </button>
    </div>
  );

  if (form && prepared) return (
    <div className="process-start-form">
      <ProcessFormFields form={form} defaultTitle="Входные данные" values={values}
        errors={fileError?.field ? {...prepared.visibleErrors, [fileError.field.id]: fileError.message} : prepared.visibleErrors}
        disabled={busy} chosenFiles={chosenFiles} onFileChange={chooseFormFile}
        onChange={next => { setValues(next); onTextChange?.(); }} />
      <input type="hidden" name="input" value={prepared.input} />
      {hasFileFields && <p className="process-field-help">Всего до 5 МиБ. Из каждого файла в запуск попадёт только текст, до 10 000 символов. На все ответы отведено 100 000 символов.</p>}
      {fileError ? !fileError.field && <p role="alert" className="form-error">{fileError.message}</p>
        : readingFiles ? <p role="status" className="process-field-help">Читаем файлы…</p>
        : prepared.tooLong ? <p className="form-error" role="alert">Сократите ответы. Форма вместе с разметкой превышает 100 000 символов.</p>
        : !formReady ? <p className="process-field-help" role="status">Заполните обязательные поля со звёздочкой и проверьте ответы.</p> : null}
      {form.resultExample ? <details className="process-start-example">
        <summary>Пример результата</summary>
        <p>{form.resultExample}</p>
      </details> : null}
    </div>
  );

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
          disabled={busy}
          aria-describedby="process-input-help"
        />
        <small id="process-input-help">
          {hasTemplate
            ? "Подставлен шаблон процесса. Заполните отмеченные параметры и проверьте значения по умолчанию."
            : "Вставьте текст, добавьте файлы или используйте оба способа."}
        </small>
      </label>
      <div className="field process-input-files">
        <label htmlFor={fileId}>Файлы для процесса</label>
        <input ref={filePicker} id={fileId} type="file" hidden multiple accept={PROCESS_INPUT_FILE_ACCEPT}
          disabled={busy || readingFiles} aria-describedby={`${fileId}-help`}
          onChange={event => {
            const selected = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (selected.length) void selectFiles(() => readProcessInputFiles(selected));
          }} />
        <button type="button" className="button button--secondary" disabled={busy || readingFiles}
          aria-describedby={`${fileId}-help`} onClick={() => filePicker.current?.click()}>Выбрать файлы</button>
        <small id={`${fileId}-help`}>TXT, MD, CSV, TSV, JSON, PDF и DOCX. До 20 файлов, всего до 5 МиБ; текст и файлы вместе — до 100 000 символов. В процессах очистки файлы сохраняются в исходных форматах, несколько файлов — одним ZIP. PDF сохраняет вёрстку, поиск и выделение. Сканы распознаются локально на русском и английском; OCR — до 20 страниц за запуск.</small>
        {readingFiles ? <p role="status">Читаем файлы…</p> : null}
        {files.length ? <small role="status">Выбрано файлов: {files.length}</small> : null}
        {files.length ? <ul className="process-input-files__list" aria-label="Выбранные файлы">{files.map((file, index) =>
          <li key={`${index}:${file.name}`}><span>{file.name}</span><button type="button" className="button button--secondary"
            aria-label={`Удалить файл ${file.name}`} disabled={busy || readingFiles} onClick={() => removeFile(index)}>Удалить</button></li>
        )}</ul> : null}
        {fileError ? <div role="alert"><p className="form-error">{fileError.message}</p><button type="button" className="button button--secondary" disabled={busy}
          onClick={() => { setFileError(null); }}>Продолжить без файлов</button></div> : null}
      </div>
    </>
  );
}
