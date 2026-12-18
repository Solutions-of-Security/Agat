import { useId, useRef, useState } from "react";
import { Icon } from "./Icon";
import { formDefinitionIssues, formFieldLabels, prepareStartForm } from "../processForms";
import { formFileFormats } from "../processInputFiles";
import type { ProcessFormFileFormat, ProcessStartForm, ProcessFormData, ProcessFormField, ProcessFormFieldType } from "../types";
import { ProcessFormFields } from "./ProcessFormFields";

export function ProcessFormBuilder({ form, onChange, start = false }: {
  form: ProcessStartForm | undefined;
  onChange: (form: ProcessStartForm | undefined) => void;
  start?: boolean;
}) {
  const [previewValues, setPreviewValues] = useState<ProcessFormData>({});
  function addField() {
    const fields = form?.fields ?? [];
    let number = fields.length + 1;
    while (fields.some((field) => field.id === `field${number}`)) number++;
    onChange({ ...form, title: form?.title ?? "", description: form?.description ?? "", fields: [...fields, { id: `field${number}`, label: "Новое поле", type: "text", required: false }] });
  }
  function update(index: number, patch: Partial<ProcessFormField>) {
    if (form) onChange({ ...form, fields: form.fields.map((field, itemIndex) => itemIndex === index ? { ...field, ...patch } : field) });
  }
  function move(index: number, offset: number) {
    if (!form) return;
    const fields = [...form.fields];
    [fields[index], fields[index + offset]] = [fields[index + offset]!, fields[index]!];
    onChange({ ...form, fields });
  }
  return (
    <section className="process-form-builder" aria-label="Конструктор формы">
      <h3>{start ? "Форма запуска" : "Форма для человека"}</h3>
      <p className="process-field-help">{start
        ? "Соберите поля для запуска. Первый шаг получит ответы в виде JSON. Для каждого вложения добавьте поле «Файл»."
        : "Соберите поля, которые оператор заполнит перед продолжением процесса."}</p>
      {form ? <>
        <label className="field"><span>Заголовок формы</span><input maxLength={160} value={form.title} onChange={(event) => onChange({ ...form, title: event.target.value })} /></label>
        <label className="field"><span>Описание формы</span><textarea rows={2} maxLength={2_000} value={form.description} onChange={(event) => onChange({ ...form, description: event.target.value })} /></label>
        {start && <label className="field"><span>Пример результата</span>
          <textarea rows={3} maxLength={2_000} value={form.resultExample ?? ""}
            placeholder="Например, проверено 7 строк заявки А"
            onChange={event => onChange({...form, resultExample: event.target.value})} />
          <small>Используйте вымышленные данные. Пример виден читателям проекта.</small>
        </label>}
        {form.fields.map((field, index) => (
          <fieldset className="process-form-builder__field" key={index}>
            <legend>Поле {index + 1}</legend>
            <label className="field"><span>Название поля {index + 1}</span><input maxLength={160} value={field.label} onChange={(event) => update(index, { label: event.target.value })} /></label>
            <div className="process-field-grid">
              <label className="field"><span>Тип поля {index + 1}</span><select value={field.type} onChange={(event) => update(index, { type: event.target.value as ProcessFormFieldType, options: event.target.value === "select" ? ["Да", "Нет"] : undefined, format: event.target.value === "file" ? "txt" : undefined })}>
                {Object.entries(formFieldLabels).filter(([type]) => start || type !== "file").map(([type, label]) => <option key={type} value={type}>{label}</option>)}
              </select></label>
              <label className="field"><span>Ключ поля {index + 1}</span><input maxLength={64} value={field.id} onChange={(event) => update(index, { id: event.target.value })} /></label>
            </div>
            {start && field.type === "file" && <label className="field">
              <span>Формат файла {index + 1}</span>
              <select value={field.format ?? ""} onChange={event => update(index, {format: event.target.value as ProcessFormFileFormat})}>
                {!field.format && <option value="" disabled>Выберите формат</option>}
                {formFileFormats.map(format => <option key={format} value={format}>{format.toUpperCase()}</option>)}
              </select>
              <small>Один файл. В шаг перейдёт только его текст, до 10 000 символов.</small>
            </label>}
            {field.type === "select" ? <label className="field"><span>Варианты поля {index + 1}, по одному в строке</span><textarea rows={4} value={field.options?.join("\n") ?? ""} onChange={(event) => update(index, { options: event.target.value.split("\n") })} /></label> : null}
            {["text", "textarea", "number", "url"].includes(field.type) ? <label className="field"><span>Подсказка поля {index + 1}</span><input maxLength={300} value={field.placeholder ?? ""} onChange={(event) => update(index, { placeholder: event.target.value })} /></label> : null}
            <label className="approval-toggle"><input type="checkbox" checked={field.required} onChange={(event) => update(index, { required: event.target.checked })} /><span>Обязательное поле {index + 1}</span></label>
            <div className="process-form-builder__actions">
              <button type="button" disabled={index === 0} onClick={() => move(index, -1)} aria-label={`Переместить поле ${index + 1} вверх`}>↑</button>
              <button type="button" disabled={index === form.fields.length - 1} onClick={() => move(index, 1)} aria-label={`Переместить поле ${index + 1} вниз`}>↓</button>
              <button type="button" onClick={() => onChange({ ...form, fields: form.fields.filter((_, itemIndex) => itemIndex !== index) })}>Удалить поле {index + 1}</button>
            </div>
            <small className="process-field-help">{start ? "В первом шаге" : "Ответ"} <code>{start ? `{{ json.${field.id} }}` : `{{ json.form.${field.id} }}`}</code></small>
          </fieldset>
        ))}
        {formDefinitionIssues(form, start).map((issue, index) => <p className="process-human-form__error" key={index}>{issue}</p>)}
      </> : null}
      <div className="process-form-builder__actions">
        <button className="process-inline-action" type="button" disabled={(form?.fields.length ?? 0) >= 20} onClick={addField}>{start && !form ? "Добавить форму запуска" : "Добавить поле"}</button>
        {form ? <button className="process-inline-action" type="button" onClick={() => onChange(undefined)}>Убрать форму</button> : null}
      </div>
      {form?.fields.length ? start
        ? <StartFormPreview form={form} />
        : <details className="process-form-builder__preview">
            <summary>Предпросмотр формы</summary>
            <ProcessFormFields form={form} values={previewValues} onChange={setPreviewValues} />
          </details>
      : null}
    </section>
  );
}

function StartFormPreview({form}: {form: ProcessStartForm}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [values, setValues] = useState<ProcessFormData>({});
  const prepared = prepareStartForm(form, values);
  return <>
    <button type="button" className="button button--secondary" disabled={formDefinitionIssues(form, true).length > 0}
      onClick={() => { dialog.current?.showModal(); dialog.current?.scrollTo(0, 0); }}>
      Предпросмотр формы
    </button>
    <dialog ref={dialog} className="run-dialog process-dialog process-start-preview" aria-labelledby={title}
      onClose={() => setValues({})}>
      <div className="dialog-head">
        <div>
          <h2 id={title}>Предпросмотр формы</h2>
          <p>Ответы не сохраняются. Процесс не запустится.</p>
        </div>
        <button type="button" className="icon-button" aria-label="Закрыть предпросмотр" onClick={() => dialog.current?.close()}>
          <Icon name="close" />
        </button>
      </div>
      <ProcessFormFields form={form} defaultTitle="Входные данные" values={values} errors={prepared.visibleErrors} onChange={setValues} />
      {prepared.tooLong && <p className="form-error" role="alert">Сократите ответы. Форма вместе с разметкой превышает 100 000 символов.</p>}
      {form.resultExample && <div className="process-start-example">
        <strong>Пример результата</strong>
        <p>{form.resultExample}</p>
      </div>}
      <button type="button" className="button button--secondary" onClick={() => dialog.current?.close()}>Вернуться к настройке</button>
    </dialog>
  </>;
}
