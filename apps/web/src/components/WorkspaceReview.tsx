import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../lib/api";
import {
  activeProjectId, activeProjectRevision, localSessionRevision, matchesLocalSession, oidcEnabled,
  oidcSessionAuthenticated, subscribeActiveProject, subscribeLocalSession,
} from "../lib/auth";
import { readWorkspaceReview, type WorkspaceReviewData, type WorkspaceTarget } from "../lib/workspaceReview";
import { Icon } from "./Icon";
import "./workspace-review.css";

interface Props {
  target: WorkspaceTarget;
  download: (blob: Blob, name: string) => void;
  onClose: () => void;
}

function Patch({ text }: { text: string }) {
  const lines = text.slice(0, -1).split("\n");
  // Avoid thousands of DOM nodes for a large patch. The raw text keeps all
  // whitespace, LF endings and the +/- indicators in either presentation.
  return <pre className="git-review__patch" tabIndex={0} aria-label="Изменения файлов">
    {lines.length > 2000 ? text : lines.map((line, index) => {
      const kind = line.startsWith("@@") ? "range" : line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : undefined;
      return <span key={index} data-line={kind}>{line + "\n"}</span>;
    })}
  </pre>;
}

function Summary({ result, target }: { result: WorkspaceReviewData; target: WorkspaceTarget }) {
  const state = result.timedOut ? "Время истекло" : result.invalidUtf8 ? "Ошибка кодировки"
    : result.truncated ? "Вывод обрезан" : result.passed ? "Тест пройден" : "Тест не пройден";
  return <>
    <div className="git-review__status">
      <strong data-passed={result.passed}><Icon name={result.passed ? "check" : "warning"} size={17} />{state}</strong>
      <span>Код выхода {result.code}</span>
      <span>{result.repository} · <code>{result.commit.slice(0, 12)}</code></span>
    </div>
    <section>
      <h3>Изменения <span>{result.paths.length}</span></h3>
      <Patch text={result.text} />
    </section>
    <section>
      <h3>Запуск теста</h3>
      <pre className="git-review__command">{result.command}</pre>
      {result.timedOut && <p>Исполнение прервано по лимиту времени.</p>}
      {result.invalidUtf8 && <p>Один из потоков содержит некорректный UTF-8.</p>}
      {result.truncated && <p>Объём вывода превысил лимит. Часть данных отсутствует.</p>}
      {result.stdout && <><h4>Стандартный вывод</h4><pre>{result.stdout}</pre></>}
      {result.stderr && <><h4>Поток ошибок</h4><pre>{result.stderr}</pre></>}
      {!result.stdout && !result.stderr && <p>Вывод отсутствует.</p>}
    </section>
    <details>
      <summary>Происхождение и ограничения</summary>
      <dl>
        <dt>Файлы</dt><dd>{result.paths.join(", ")}</dd>
        <dt>Коммит</dt><dd>{result.commit}</dd>
        <dt>Снимок SHA-256</dt><dd>{result.snapshot ?? "Версия не зафиксирована"}</dd>
        <dt>Патч SHA-256</dt><dd>{result.hash}</dd>
        <dt>Профиль SHA-256</dt><dd>{target.profileSha256}</dd>
        <dt>Трасса</dt><dd>{target.traceId}</dd>
        <dt>Вызов</dt><dd>{target.callId}</dd>
        <dt>Python</dt><dd>{result.version || "Версия неизвестна"}</dd>
        <dt>Лимиты</dt><dd>{result.limits
          ? result.limits.timeout + " с, по " + result.limits.output + " байт на поток" : "Не зафиксированы"}</dd>
      </dl>
    </details>
  </>;
}

export default function WorkspaceReview({ target, onClose, download }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [result, setResult] = useState<WorkspaceReviewData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [action, setAction] = useState<{ save?: "patch" | "json" }>({});
  const [saving, setSaving] = useState(false);
  // The parent keys this dialog by the event and the current access revision.
  const [selection] = useState(() => {
    const project = activeProjectRevision(), session = localSessionRevision();
    const current = () => activeProjectRevision() === project && activeProjectId() === target.projectId
      && localSessionRevision() === session && (!oidcEnabled() || oidcSessionAuthenticated());
    return { target, current };
  });
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useLayoutEffect(() => {
    const project = subscribeActiveProject(onClose), session = subscribeLocalSession(onClose);
    return () => { project(); session(); };
  }, [onClose]);

  useLayoutEffect(() => {
    if (!globalThis.crypto?.subtle) {
      setProblem("Для проверки SHA-256 откройте Агат в браузере с поддержкой Web Crypto по HTTPS или на localhost.");
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const check = () => {
      if (signal.aborted || !selection.current()) throw new DOMException("Контекст изменился", "AbortError");
    };
    void (async () => {
      try {
        check();
        // Re-read on every download so the coordinator checks current permissions.
        const data = await api.workspaceEvidence(selection.target.callId, signal, check);
        check();
        const receipt = await readWorkspaceReview(selection.target, data);
        check();
        if (!await matchesLocalSession(signal)) throw new Error("Сеанс изменился");
        check();
        setResult(receipt);
        if (action.save) {
          const name = "agat-" + receipt.commit.slice(0, 12) + "-" + selection.target.callId.slice(0, 8);
          download(receipt[action.save], name + "." + action.save);
        }
      } catch (error) {
        if (signal.aborted) return;
        setResult(null);
        setProblem(error instanceof ApiError && [401, 403].includes(error.status)
          ? "Нет доступа к результату проверки Git." : "Не удалось подтвердить результат проверки Git. Обновите журнал или повторите запрос.");
      } finally {
        if (!signal.aborted) setSaving(false);
      }
    })();
    return () => controller.abort();
  }, [selection, action, download]);

  function save(type: "patch" | "json") {
    if (!result || !selection.current()) return onClose();
    if (saving) return;
    setSaving(true);
    setAction({ save: type });
  }
  return createPortal(
    <dialog ref={dialog} className="git-review" aria-labelledby="git-review-title"
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <header>
        <div><h2 id="git-review-title">Проверка Git</h2><code>{target.tool}</code></div>
        <button type="button" className="icon-button" aria-label="Закрыть проверку Git" onClick={onClose}><Icon name="close" /></button>
      </header>
      <div className="git-review__body">
        {problem ? <div role="alert"><p>{problem}</p>
          <button className="button button--secondary" type="button" onClick={() => {
            setProblem(null);
            setAction({});
          }}>Повторить запрос</button></div>
          : result ? <Summary result={result} target={target} /> : <p role="status">Проверяем результат…</p>}
      </div>
      {saving && <p role="status" className="git-review__saving">Проверяем доступ к файлу…</p>}
      {result && <footer>
        <button type="button" className="button button--secondary" disabled={saving} onClick={() => save("json")}>Скачать JSON</button>
        <button type="button" className="button button--primary" disabled={saving} onClick={() => save("patch")}>
          <Icon name="save" size={15} />Скачать патч
        </button>
      </footer>}
    </dialog>, document.body,
  );
}
