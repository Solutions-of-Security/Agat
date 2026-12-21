import { useLayoutEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { activeProjectId, matchesLocalSession } from "../lib/auth";
import { connectionIsCurrent } from "../lib/connectionDirectory";
import type { ProjectSummary } from "../types";

export function RunProjectPicker({ projects, subject, busy, onOpen, view }: {
  projects: ProjectSummary[];
  subject: string;
  view: "runs" | "approvals";
  busy: boolean;
  onOpen: (id: string) => void;
}) {
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => { request.current?.abort(); }, []);
  const allowed = !busy && !checking && !!selected && projects.some(project => project.id === selected);
  const current = connectionIsCurrent();

  async function open() {
    if (!allowed || request.current || !current()) return;
    const controller = new AbortController();
    request.current = controller;
    setChecking(true);
    setError("");
    try {
      const user = await api.me(controller.signal);
      if (controller.signal.aborted || !current()) return;
      if (user.subject !== subject || user.activeProjectId !== activeProjectId() ||
          !(user.globalProjectAccess === true || user.projectIds.includes(selected))) {
        setError("Доступ изменился. Обновите страницу и проверьте проект.");
        setSelected("");
        return;
      }
      const sameSession = await matchesLocalSession(controller.signal);
      if (controller.signal.aborted || !current()) return;
      if (!sameSession) {
        setError("Сеанс изменился. Обновите страницу и выберите проект заново.");
        setSelected("");
        return;
      }
      onOpen(selected);
    } catch {
      if (!controller.signal.aborted && current()) setError("Не удалось проверить доступ. Повторите попытку.");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setChecking(false);
    }
  }

  return (
    <form className="run-link-project" onSubmit={event => { event.preventDefault(); void open(); }}>
      <label className="field">
        <span>Проверить ссылку в другом проекте</span>
        <select value={selected} onChange={event => { setError(""); setSelected(event.target.value); }} required disabled={busy || checking}>
          <option value="" disabled>Выберите проект</option>
          {projects.map(project => <option value={project.id} key={project.id}>{project.name} · {project.id}</option>)}
        </select>
      </label>
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="button button--secondary" disabled={!allowed}>
        {checking ? "Проверяем доступ…" : view === "approvals"
          ? "Сменить проект и открыть согласования" : "Сменить проект и открыть запуск"}
      </button>
    </form>
  );
}
