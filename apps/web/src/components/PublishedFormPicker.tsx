import { useId, useMemo, useRef, useState } from "react";
import type { ProcessDefinition } from "../types";
import { Icon } from "./Icon";

export function PublishedFormPicker({processes, onChoose, busy}: {
  processes: ProcessDefinition[];
  onChoose: (process: ProcessDefinition) => void;
  busy: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const options = useMemo(() => {
    const names = new Map<string, number>();
    const rows = processes.flatMap(process => {
      const form = process.publishedForm;
      if (!form || typeof form.name !== "string" || typeof form.title !== "string"
        || !Number.isSafeInteger(process.publishedVersion) || process.publishedVersion < 1) return [];
      // Only draft names are unique. A published name may be reused after a draft edit.
      const key = form.name.normalize().replace(/\s+/g, " ").trim().toLocaleLowerCase("ru");
      names.set(key, (names.get(key) ?? 0) + 1);
      return [{process, name: form.name, title: form.title, key}];
    });
    return rows.sort((a, b) => a.key.localeCompare(b.key, "ru") || a.process.id.localeCompare(b.process.id))
      .map(row => ({...row, duplicate: names.get(row.key)! > 1}));
  }, [processes]);
  if (!options.length && !open) return null;
  const term = query.trim().toLocaleLowerCase("ru");
  const results = options.filter(item => item.process.id === term ||
    [item.name, item.title].some(value => value.toLocaleLowerCase("ru").includes(term)));
  return <>
    <button type="button" className="button button--secondary" disabled={busy} onClick={() => { ref.current?.showModal(); setOpen(true); }}>
      <Icon name="workflow" size={17}/>По форме
    </button>
    <dialog ref={ref} className="run-dialog process-dialog published-forms" aria-labelledby={title} onClose={() => { setQuery(""); setOpen(false); }}>
      <div className="dialog-head">
        <div>
          <h2 id={title}>Запуск по форме</h2>
          <p>Опубликованные решения текущего проекта</p>
        </div>
        <button className="icon-button" type="button" aria-label="Закрыть" onClick={() => ref.current?.close()}>
          <Icon name="close" />
        </button>
      </div>
      <label className="field">
        <span>Найти форму</span>
        <input type="search" value={query} placeholder="Название процесса или формы" onChange={e => setQuery(e.target.value)} />
      </label>
      {!open ? null : results.length ? <ul aria-label="Опубликованные формы">
        {results.map(({process, name, title: label, duplicate}) => (
          <li key={process.id}>
            <button type="button" disabled={busy} onClick={() => {
              ref.current?.close();
              onChoose(process);
            }}>
              <span><strong>{name}</strong>
                <small>{label && label !== name ? label + " · " : ""}Версия {process.publishedVersion}</small>
                {duplicate && <small>ID {process.id}</small>}
              </span>
              <Icon name="play" size={18} />
            </button>
          </li>
        ))}
      </ul> : <p role="status">Подходящих форм нет. Проверьте название и выбранный проект.</p>}
    </dialog>
  </>;
}
