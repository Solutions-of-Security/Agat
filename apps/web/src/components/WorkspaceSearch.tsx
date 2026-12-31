import type { workspaceCapabilities } from "../navigation";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { searchWorkspace, workspaceItems, type Command } from "../workspaceSearch";
import type { AgatRole, Overview, ProjectSummary } from "../types";
import { Icon } from "./Icon";

interface Props {
  overview: Overview;
  roles: AgatRole[];
  access: ReturnType<typeof workspaceCapabilities>;
  otherProjects: ProjectSummary[];
  onChoose: (command: Command) => void;
}

export function WorkspaceSearch({ overview, roles, otherProjects, access, onChoose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const items = useMemo(
    () => (open ? workspaceItems(overview, roles, otherProjects, access) : []),
    [open, overview, roles, otherProjects, access.canDesign, access.canManageGlobal, access.canCreateRuns],
  );
  const results = useMemo(() => searchWorkspace(items, query), [items, query]);
  const current = Math.min(index, results.length - 1);
  const isMac = /mac|iphone|ipad/i.test(navigator.platform);

  function show() {
    if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
    setOpen(true);
    setIndex(0);
    setQuery("");
    dialog.current?.showModal();
    input.current?.focus();
  }

  useEffect(() => {
    function shortcut(event: globalThis.KeyboardEvent) {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.code !== "KeyK" ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing
      )
        return;
      event.preventDefault();
      if (!event.repeat) show();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  useEffect(() => {
    if (open && current >= 0)
      document.getElementById(`workspace-match-${current}`)?.scrollIntoView({ block: "nearest" });
  }, [current, open, query]);

  function choose(command: Command) {
    dialog.current?.close();
    onChoose(command);
  }

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !results.length) return;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      setIndex((current + (event.key === "ArrowUp" ? -1 : 1) + results.length) % results.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(results[current].command);
    }
  }

  return (
    <>
      <button
        type="button"
        className="workspace-search"
        aria-label="Поиск и действия"
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+k Meta+k"
        onClick={show}
      >
        <Icon name="search" />
        <span>Поиск и действия</span>
        <kbd>{isMac ? "⌘" : "Ctrl"}</kbd>
        <kbd>K</kbd>
      </button>
      <dialog
        ref={dialog}
        className="command-dialog"
        aria-label="Поиск и действия"
        onClose={() => setOpen(false)}
        onClick={(event) => {
          if (event.target === event.currentTarget) dialog.current?.close();
        }}
      >
        <div className="command-dialog__box">
          <div className="command-dialog__field">
            <Icon name="search" />
            <input
              ref={input}
              role="combobox"
              value={query}
              autoComplete="off"
              aria-label="Найти в проекте"
              placeholder="Найти в проекте"
              aria-expanded={open}
              aria-autocomplete="list"
              aria-controls="workspace-matches"
              aria-activedescendant={current >= 0 ? `workspace-match-${current}` : undefined}
              onChange={(event) => {
                setQuery(event.target.value);
                setIndex(0);
              }}
              onKeyDown={navigate}
            />
            <button
              type="button"
              className="icon-button"
              aria-label="Закрыть поиск"
              onClick={() => dialog.current?.close()}
            >
              <Icon name="close" />
            </button>
          </div>
          <div id="workspace-matches" role="listbox" aria-label="Результаты поиска">
            {results.map((item, i) => (
              <div
                role="option"
                id={`workspace-match-${i}`}
                aria-selected={i === current}
                key={JSON.stringify(item.command)}
                onClick={() => choose(item.command)}
              >
                <Icon name={item.icon} size={18} />
                <span>{item.label}</span>
                <small>{item.category}</small>
              </div>
            ))}
          </div>
          {open && !results.length ? <p role="status">Совпадений нет. Попробуйте другое название.</p> : null}
        </div>
      </dialog>
    </>
  );
}
