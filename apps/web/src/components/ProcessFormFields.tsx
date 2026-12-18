import { useId, useRef } from "react";
import type { ProcessApprovalForm, ProcessFormData, ProcessFormField } from "../types";

export function ProcessFormFields({ form, values, errors = {}, disabled = false, onChange, chosenFiles, onFileChange, defaultTitle = "Данные для продолжения" }: {
  form: ProcessApprovalForm;
  defaultTitle?: string;
  values: ProcessFormData;
  errors?: Record<string, string>;
  disabled?: boolean;
  chosenFiles?: ReadonlyMap<string, File>;
  onFileChange?: (key: string, file?: File) => void;
  onChange: (values: ProcessFormData) => void;
}) {
  const prefix = useId();
  return (
    <fieldset className="process-human-form" disabled={disabled}>
      <legend>{form.title || defaultTitle}</legend>
      {form.description ? <p>{form.description}</p> : null}
      {form.fields.map((field, index) => {
        const id = `${prefix}-${index}`;
        const error = Object.prototype.hasOwnProperty.call(errors, field.id) ? errors[field.id] : undefined;
        const value = Object.prototype.hasOwnProperty.call(values, field.id) ? values[field.id] : undefined;
        const help = field.type === "url" ? `${id}-link` : "";
        const describedBy = [help, error && `${id}-error`].filter(Boolean).join(" ");
        const attributes = { id, required: field.required, "aria-invalid": error ? true as const : undefined, "aria-describedby": describedBy || undefined };
        const update = (value: string | boolean) => onChange({ ...values, [field.id]: value });
        return (
          <div className={`process-human-form__field${field.type === "checkbox" ? " process-human-form__field--checkbox" : ""}`} key={index}>
            {field.type === "checkbox" ? <input {...attributes} type="checkbox" checked={value === true} onChange={(event) => update(event.target.checked)} /> : null}
            <label htmlFor={id}>{field.label || "Без названия"}{field.required ? <span title="Обязательное поле"> *</span> : null}</label>
            {field.type === "file" ? (
              <FormFileField id={id} field={field} invalid={Boolean(error)} file={chosenFiles?.get(field.id)} onFileChange={onFileChange} />
            ) : field.type === "url" ? (
              <>
                <textarea {...attributes} rows={2} inputMode="url" autoCapitalize="none" autoComplete="off" spellCheck={false}
                  placeholder={field.placeholder || "https://"} value={String(value ?? "")}
                  onChange={event => update(event.target.value)} />
                <small id={help}>Только HTTPS. Форма передаст адрес как текст. Не вставляйте секретные ссылки.</small>
              </>
            ) : field.type === "textarea" ? (
              <textarea {...attributes} rows={4} maxLength={10_000} placeholder={field.placeholder} value={String(value ?? "")} onChange={(event) => update(event.target.value)} />
            ) : field.type === "select" ? (
              <select {...attributes} value={String(value ?? "")} onChange={(event) => update(event.target.value)}>
                <option value="">Выберите вариант</option>
                {field.options?.map((option, optionIndex) => <option value={option} key={optionIndex}>{option}</option>)}
              </select>
            ) : field.type !== "checkbox" ? (
              <input {...attributes} type={field.type} step={field.type === "number" ? "any" : undefined} maxLength={10_000} placeholder={field.placeholder} value={String(value ?? "")} onChange={(event) => update(event.target.value)} />
            ) : null}
            {error ? <small id={`${id}-error`} className="process-human-form__error" role="alert">{error}</small> : null}
          </div>
        );
      })}
    </fieldset>
  );
}

function FormFileField({id, field, file, invalid, onFileChange}: {
  invalid: boolean;
  id: string;
  field: ProcessFormField;
  file?: File;
  onFileChange?: (key: string, file?: File) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const action = file ? "Заменить файл" : "Выбрать файл";
  return <>
    <small id={`${id}-help`}>{field.format?.toUpperCase()} · {field.required ? "Обязательное поле" : "По желанию"}
      {!onFileChange && ". Выбор файла доступен при запуске."}</small>
    {onFileChange && <input type="file" ref={picker} hidden accept={"." + field.format}
      aria-label={field.label} onChange={event => {
        const selected = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (selected) onFileChange(field.id, selected);
      }} />}
    <span id={`${id}-file`} className="process-form-filename" role="status">{file && <bdi>{file.name}</bdi>}</span>
    <div className="process-form-file">
      <button id={id} ref={button} type="button" className="button button--secondary" disabled={!onFileChange}
        aria-label={`${action} для поля «${field.label}»`} aria-invalid={invalid || undefined}
        aria-describedby={`${id}-help ${id}-file` + (invalid ? ` ${id}-error` : "")}
        onClick={() => picker.current?.click()}>{action}</button>
      {file && <button className="process-inline-action" type="button" aria-label={`Убрать файл из поля «${field.label}»`}
        onClick={() => { onFileChange?.(field.id); button.current?.focus(); }}>Убрать файл</button>}
    </div>
  </>;
}
