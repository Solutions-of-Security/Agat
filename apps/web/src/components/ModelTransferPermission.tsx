import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../lib/api";
import { activeProjectId, activeProjectRevision, subscribeLocalSession } from "../lib/auth";
import { checkedPermission, type ModelPermission } from "../lib/modelTransfer";
import { Icon } from "./Icon";
import { ModalLayer } from "./ModalLayer";
import "./model-transfer.css";

type Changed = () => Promise<void>;
type KnownPermission = { minimum: number; latest?: ModelPermission };

export function ModelPermissionButton({onChanged}: {onChanged?: Changed}) {
  const [open,setOpen] = useState(false);
  const known = useRef<KnownPermission>({minimum:0});
  // ModelsPage is keyed by project and principal. A renewed local
  // session with the same principal also invalidates this dialog.
  useEffect(() => subscribeLocalSession(() => {
    known.current = {minimum:0};
    setOpen(false);
  }), []);
  return <>
    <button type="button" className="button button--secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Icon name="shield" size={17}/>Внешние модели
    </button>
    {open && <PermissionDialog known={known} onClose={() => setOpen(false)} onChanged={onChanged}/>}
  </>;
}

function PermissionDialog({known,onClose,onChanged}: {
  known: {current: KnownPermission}; onClose: () => void; onChanged?: Changed;
}) {
  const [project] = useState(activeProjectId);
  const [revision] = useState(activeProjectRevision);
  const [policy,setPolicy] = useState<ModelPermission>();
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [busy,setBusy] = useState<"read"|"write"|null>("read");
  const [confirm,setConfirm] = useState(false);
  const current = useRef<AbortController | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const reload = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  const request = useCallback(async (prior?: ModelPermission, refresh?: Changed) => {
    if (current.current) return;
    const ctrl = new AbortController();
    current.current = ctrl;
    setBusy(prior ? "write" : "read");
    setError("");
    setNotice("");
    try {
      if (revision !== activeProjectRevision()) throw new DOMException("Проект изменился","AbortError");
      const result = await api.modelPermission(ctrl.signal,project,prior);
      if (ctrl.signal.aborted) return;
      const verified = checkedPermission(result,known.current.latest);
      if (verified.revision < known.current.minimum) throw new Error("Настройка уже изменилась");
      known.current = {minimum:verified.revision, latest:verified};
      setPolicy(verified);
      if (prior) setNotice("Разрешение обновлено. Перед новым запуском проверьте получателей.");
      if (refresh) void refresh().catch(() => {
        if (!ctrl.signal.aborted && known.current.latest === verified)
          setNotice("Настройка подтверждена. Обновите страницу перед запуском.");
      });
    } catch (reason) {
      if (ctrl.signal.aborted) return;
      const status = reason instanceof ApiError ? reason.status : 0;
      if (prior && status === 409) known.current.minimum = Math.max(known.current.minimum,prior.revision+1);
      setPolicy(undefined);
      setError(status === 401 || status === 403 ? "Для этой операции нужны права администратора проекта."
        : prior && status === 409 ? "Настройку уже изменили. Обновите данные и проверьте разрешение."
        : prior ? "Не удалось подтвердить изменение. Обновите данные, чтобы узнать результат."
        : "Не удалось проверить разрешение проекта. Обновите данные.");
    } finally {
      if (!ctrl.signal.aborted) {
        current.current = null;
        setBusy(null);
        setConfirm(false);
      }
    }
  },[project,revision,known]);
  useEffect(() => {
    void request();
    return () => {
      current.current?.abort();
      current.current = null;
    };
  },[request]);
  useLayoutEffect(() => {
    if (busy) return;
    if (confirm) cancel.current?.focus();
    else if (restore.current) {
      restore.current = false;
      (action.current ?? reload.current)?.focus();
    }
  },[busy,confirm]);
  const close = () => {
    if (busy !== "write") onClose();
  };
  return createPortal(<ModalLayer className="eval-modal model-permission" labelledBy="model-permission-title" onClose={close}>
    <div className="eval-modal__surface">
      <header>
        <div><h2 id="model-permission-title">Внешние модели</h2>
          <p>Проект <bdi>{project}</bdi></p></div>
        <button type="button" className="icon-button" aria-label="Закрыть окно" disabled={busy==="write"} onClick={close}>
          <Icon name="close"/>
        </button>
      </header>
      <div className="model-permission__body">
        {busy === "read" ? <p role="status">Проверяем разрешение…</p> : error ? <p role="alert">{error}</p> : policy && <>
          <div className="model-permission__status" data-enabled={policy.enabled}>
            <span><Icon name="shield" size={19}/>Передача {policy.enabled ? "разрешена" : "запрещена"}</span>
            <small>Версия {policy.revision}</small>
          </div>
          <p>Настройка действует на запросы к внешним моделям, их каталоги и черновики A2A через модель.</p>
          <p>Локальные модели, прямые обращения к агентам и инструменты MCP работают по своим правилам.</p>
          {!policy.configurable ? <p role="status">Для изменения разрешения обновите схему координатора.</p> :
            !onChanged && <p role="status">Доступно только чтение.</p>}
          {notice && <p role="status">{notice}</p>}
          {confirm && <div className="model-permission__confirm" id="transfer-consequences">
            <strong>{policy.enabled ? "Запретить передачу в этом проекте?" : "Разрешить передачу в этом проекте?"}</strong>
            <p>{policy.enabled
              ? "Запросы из очереди не будут отправлены. Уже переданные данные останутся у получателя."
              : "Пользователи смогут отправлять публичные данные внешним моделям. Вызовы могут быть платными."}</p>
            <p>Для новых запусков потребуется заново подтвердить получателей.</p>
          </div>}
        </>}
      </div>
      <div className="model-permission__buttons">
        {confirm && policy && onChanged ? <>
          <button type="button" className="button button--primary" aria-describedby="transfer-consequences"
            disabled={!!busy} onClick={event => { if (event.detail <= 1) void request(policy,onChanged); }}>
            {busy ? "Сохраняем…" : policy.enabled ? "Подтвердить запрет" : "Подтвердить разрешение"}
          </button>
          <button type="button" className="button button--secondary" ref={cancel} disabled={!!busy}
            onClick={() => setConfirm(false)}>Отмена</button>
        </> : <>
          <button type="button" className="button button--secondary" disabled={!!busy} ref={reload}
            onClick={() => {restore.current=true; void request(undefined,onChanged);}}>Обновить данные</button>
          {policy?.configurable && onChanged && <button type="button" className="button button--primary"
            ref={action} disabled={!!busy} onClick={() => {restore.current=true; setNotice(""); setConfirm(true);}}>
            {policy.enabled ? "Запретить передачу" : "Разрешить передачу"}
          </button>}
        </>}
      </div>
    </div>
  </ModalLayer>,document.body);
}
