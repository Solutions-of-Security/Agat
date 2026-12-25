import { useEffect, useRef, useState, type FormEvent } from "react";

import { suggestedProjectId } from "../projectId";
import type { ProjectSummary } from "../types";
import { Icon } from "./Icon";

interface ProjectDialogProps {
  open: boolean;
  projects: ProjectSummary[];
  onOpenExisting: (id: string) => void;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (name: string, id: string) => void;
}

export function ProjectDialog({ open, projects, busy, error, onClose, onSubmit, onOpenExisting }: ProjectDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [customId, setCustomId] = useState<string | null>(null);
  const projectIds = projects.map((project) => project.id);
  const existing = projects.find(
    (project) => project.name.toLocaleLowerCase("ru") === name.trim().toLocaleLowerCase("ru"),
  );
  const id = customId ?? suggestedProjectId(name, projectIds);
  const taken = projectIds.includes(id);
  const valid = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) && !taken;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setName("");
      setCustomId(null);
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!busy && name.trim() && !existing && valid) onSubmit(name.trim(), id);
  }

  return (
    <dialog
      className="run-dialog project-dialog"
      ref={dialogRef}
      aria-labelledby="project-dialog-title"
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onClose();
      }}
      onClose={onClose}
    >
      <form onSubmit={submit}>
        <div className="dialog-head">
          <div>
            <h2 id="project-dialog-title">Новый проект</h2>
            <p>У каждого проекта свои агенты, процессы и запуски.</p>
          </div>
          <button className="icon-button" type="button" disabled={busy} onClick={onClose} aria-label="Закрыть">
            <Icon name="close" />
          </button>
        </div>
        <label className="field">
          <span>Название</span>
          <input
            required
            maxLength={100}
            autoFocus
            value={name}
            aria-invalid={!!existing}
            aria-describedby={existing ? "project-name-conflict" : undefined}
            onChange={(event) => setName(event.target.value)}
            placeholder="Например, Аналитика"
          />
        </label>
        {existing && (
          <div className="project-existing">
            <span id="project-name-conflict" role="status">
              Проект с таким названием уже существует.
            </span>
            <button
              type="button"
              className="button button--secondary"
              disabled={busy}
              onClick={() => onOpenExisting(existing.id)}
            >
              Открыть проект
            </button>
          </div>
        )}
        <label className="field">
          <span>ID проекта</span>
          <input
            required
            maxLength={64}
            value={id}
            onChange={(event) => setCustomId(event.target.value.toLowerCase())}
            aria-invalid={!!id && !valid}
            aria-describedby="project-id-hint"
            placeholder="analitika"
          />
        </label>
        <small className={id && !valid ? "field-error" : "field-hint"} id="project-id-hint" aria-live="polite">
          {taken
            ? "Такой ID уже занят. Укажите другой."
            : id && !valid
              ? "Начните с латинской буквы или цифры. Допустимы также дефис и подчёркивание."
              : "ID нужен для доступа через Keycloak. После создания его нельзя изменить."}
        </small>
        {customId !== null && (
          <button className="button button--secondary" type="button" onClick={() => setCustomId(null)}>
            Подставить из названия
          </button>
        )}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="dialog-actions">
          <button className="button button--secondary" type="button" disabled={busy} onClick={onClose}>
            Отмена
          </button>
          <button
            className="button button--primary"
            type="submit"
            disabled={busy || !name.trim() || !!existing || !valid}
          >
            {busy ? "Создаём…" : "Создать"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
