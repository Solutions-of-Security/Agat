import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../lib/api";
import { activeProjectId, activeProjectRevision, subscribeLocalSession } from "../lib/auth";
import { checkedPermission, type TransferPermission, type PermissionChannel } from "../lib/modelTransfer";
import { Icon } from "./Icon";
import { ModalLayer } from "./ModalLayer";
import "./model-transfer.css";

type Changed = () => Promise<void>;
type Observed = (policy: TransferPermission | undefined, minimum: number) => void;
type KnownPermission = { minimum: number; latest?: TransferPermission };
type Props = {
  channel: PermissionChannel;
  onChanged?: Changed;
  onObserved?: Observed;
  minimumRevision?: number;
};

const labels = {
  model: {
    title:"Внешние модели",
    scope:"Настройка действует на запросы к внешним моделям, их каталоги и черновики A2A через модель.",
    separate:"Локальные модели, прямые обращения к агентам и инструменты MCP работают по своим правилам.",
    deny:"Запросы из очереди не будут отправлены. Уже переданные данные останутся у получателя.",
    allow:"Пользователи смогут отправлять публичные данные внешним моделям. Вызовы могут быть платными.",
    next:"Для новых запусков потребуется заново подтвердить получателей.",
    saved:"Разрешение обновлено. Перед новым запуском проверьте получателей.",
  },
  mcp: {
    title:"MCP по HTTP",
    scope:"Агат запрашивает каталоги у серверов проекта. При вызове сервер получает имя инструмента и аргументы. Запросы могут включать служебные заголовки и настроенные реквизиты доступа.",
    separate:"Для WASI и контейнеров, включая STDIO, действуют отдельные правила. Общий запрет MCP сохраняет приоритет.",
    deny:"Агат остановит новые запросы по HTTP. Прежние согласования больше не позволят выполнить вызов. Уже переданные данные останутся у получателей.",
    allow:"Агат сможет автоматически обновить каталоги включённых HTTP-серверов и передавать им вызовы по правилам проекта.",
    next:"Перед повторным включением проверьте адреса и реквизиты серверов. Для новых вызовов может потребоваться согласование.",
    saved:"Разрешение обновлено. Настройки серверов сохранены.",
  },
  push: {
    title:"Уведомления A2A",
    scope:"Агат отправляет получателю подписки статус входящей задачи, его служебное описание, время, идентификаторы задачи и контекста. Текст запроса и результат в уведомление не входят.",
    separate:"Для доставки нужна доступная точка с включёнными уведомлениями. Прямые обращения к агентам и модели работают по своим правилам.",
    deny:"Агат остановит очередь и перестанет принимать новые подписки. Уже отправленные уведомления могут дойти до получателя.",
    allow:"Отправители смогут снова подписываться на статусы задач в доступных точках с включёнными уведомлениями.",
    next:"Старые подписки после запрета не возобновятся. Для получения статусов потребуется новая подписка с другим идентификатором.",
    saved:"Разрешение обновлено. Настройки точек приёма сохранены.",
  },
  agent: {
    title:"Прямые обращения A2A",
    scope:"Настройка действует на регистрацию внешних агентов, обмен OAuth, отправку поручений, проверку статуса и отмену у агента.",
    separate:"Для черновиков через модель, входящих задач и уведомлений действуют отдельные правила.",
    deny:"Если нужно отменить поручения, сделайте это до запрета. После запрета нельзя будет запросить статус или отменить их у агента.",
    allow:"Пользователи с правом запуска смогут передавать данные внешним агентам. Проверьте получателей.",
    next:"Локальные записи вызовов останутся доступны.",
    saved:"Разрешение обновлено. Откройте форму заново перед отправкой.",
  },
} as const;

export function ModelPermissionButton({onChanged}: {onChanged?: Changed}) {
  return <TransferPermissionButton channel="model" onChanged={onChanged}/>;
}

export function TransferPermissionButton(props: Props) {
  return <PermissionControl key={props.channel} {...props}/>;
}

function PermissionControl(props: Props) {
  const [open,setOpen] = useState(false);
  const known = useRef<KnownPermission>({minimum:0});
  // Session renewal invalidates remembered decisions even for the same principal.
  useEffect(() => subscribeLocalSession(() => {
    known.current = {minimum:0};
    setOpen(false);
  }), []);
  return <>
    <button type="button" className="button button--secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Icon name="shield" size={17}/>{labels[props.channel].title}
    </button>
    {open && <PermissionDialog {...props} known={known} onClose={() => setOpen(false)}/>}
  </>;
}

function PermissionDialog({channel,known,onClose,onChanged,onObserved,minimumRevision=0}: Props & {
  known: {current: KnownPermission}; onClose: () => void;
}) {
  const [project] = useState(activeProjectId);
  const [revision] = useState(activeProjectRevision);
  const copy = labels[channel];
  const [currentPolicy,setPolicy] = useState<TransferPermission>();
  const stale = !!currentPolicy && currentPolicy.revision < minimumRevision;
  const policy = stale ? undefined : currentPolicy;
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [busy,setBusy] = useState<"read"|"write"|null>("read");
  const [confirm,setConfirm] = useState(false);
  const current = useRef<AbortController | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const reload = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  const request = useCallback(async (prior?: TransferPermission, refresh?: Changed, interactiveRead = false) => {
    if (current.current) return;
    const ctrl = new AbortController();
    current.current = ctrl;
    setBusy(prior ? "write" : "read");
    setError("");
    setNotice("");
    try {
      if (revision !== activeProjectRevision()) throw new DOMException("Проект изменился","AbortError");
      const result = await api.transferPermission(channel,ctrl.signal,project,prior,interactiveRead);
      if (ctrl.signal.aborted) return;
      const verified = checkedPermission(result,known.current.latest);
      if (verified.revision < known.current.minimum) throw new Error("Настройка уже изменилась");
      known.current = {minimum:verified.revision, latest:verified};
      setPolicy(verified);
      onObserved?.(verified,verified.revision);
      if (prior) setNotice(labels[channel].saved);
      if (refresh) void refresh().catch(() => {
        if (!ctrl.signal.aborted && known.current.latest === verified)
          setNotice("Настройка подтверждена. Обновите страницу перед запуском.");
      });
    } catch (reason) {
      if (ctrl.signal.aborted) return;
      const status = reason instanceof ApiError ? reason.status : 0;
      if (prior && status === 409) known.current.minimum = Math.max(known.current.minimum,prior.revision+1);
      onObserved?.(undefined,known.current.minimum);
      setPolicy(undefined);
      setError(status === 401 ? "Подтвердите доступ администратора проекта. Выберите «Обновить данные»."
        : status === 403 ? "Для этой операции нужны права администратора проекта."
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
  },[channel,project,revision,known,onObserved]);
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
        <div><h2 id="model-permission-title">{copy.title}</h2>
          <p>Проект <bdi>{project}</bdi></p></div>
        <button type="button" className="icon-button" aria-label="Закрыть окно" disabled={busy==="write"} onClick={close}>
          <Icon name="close"/>
        </button>
      </header>
      <div className="model-permission__body">
        {busy === "read" ? <p role="status">Проверяем разрешение…</p> : stale
          ? <p role="alert">Настройка изменилась. Обновите данные и проверьте разрешение.</p>
          : error ? <p role="alert">{error}</p> : policy && <>
          <div className="model-permission__status" data-enabled={policy.enabled}>
            <span><Icon name="shield" size={19}/>Передача {policy.enabled ? "разрешена" : "запрещена"}</span>
            <small>Версия {policy.revision}</small>
          </div>
          <p>{copy.scope}</p>
          <p>{copy.separate}</p>
          {!policy.configurable ? <p role="status">Для изменения разрешения обновите схему координатора.</p> :
            !onChanged && <p role="status">Доступно только чтение.</p>}
          {notice && <p role="status">{notice}</p>}
          {confirm && <div className="model-permission__confirm" id="transfer-consequences">
            <strong>{policy.enabled ? "Запретить передачу в этом проекте?" : "Разрешить передачу в этом проекте?"}</strong>
            <p>{policy.enabled ? copy.deny : copy.allow}</p>
            <p>{copy.next}</p>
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
            onClick={() => {restore.current=true; void request(undefined,onChanged,true);}}>Обновить данные</button>
          {policy?.configurable && onChanged && <button type="button" className="button button--primary"
            ref={action} disabled={!!busy} onClick={() => {restore.current=true; setNotice(""); setConfirm(true);}}>
            {policy.enabled ? "Запретить передачу" : "Разрешить передачу"}
          </button>}
        </>}
      </div>
    </div>
  </ModalLayer>,document.body);
}
