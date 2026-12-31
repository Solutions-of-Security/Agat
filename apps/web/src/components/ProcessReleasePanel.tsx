import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react";

import { ApiError, api } from "../lib/api";
import { localAuthEnabled } from "../lib/auth";
import type {
  ProcessDefinition,
  ProcessSchedule,
  ProcessVersionDiff,
  ProcessWebhook,
  ProcessWebhookSecret,
  SaveProcessScheduleRequest,
} from "../types";
import { AccessibleTabList, TabPanel, type TabDefinition } from "./AccessibleTabs";
import { useActionDialog } from "./ActionDialog";
import { Icon } from "./Icon";
import { ProcessScheduleStatus } from "./ProcessScheduleStatus";
import { ScheduleConflict } from "./ScheduleConflict";
import { WebhookReceiptLookup } from "./WebhookReceiptLookup";

type ReleaseTab = "triggers" | "versions" | "bpmn";

const releaseTabs: readonly TabDefinition<ReleaseTab>[] = [
  { id: "triggers", label: "Триггеры" },
  { id: "versions", label: "Версии" },
  { id: "bpmn", label: "BPMN 2.0" },
];

interface ProcessReleasePanelProps {
  embedded?: boolean;
  scheduleSupported?: boolean;
  canDesign: boolean;
  canRun: boolean;
  initialTab?: ReleaseTab;
  open: boolean;
  process: ProcessDefinition | null;
  onClose: () => void;
  onChanged: () => void | Promise<void>;
}

const defaultSchedule: SaveProcessScheduleRequest = {
  input: "",
  kind: "interval",
  everySeconds: 3_600,
  cronExpression: "0 8 * * MON-FRI",
  calendar: { minute: 0, hour: 8 },
  timezone: "UTC",
  priority: 50,
  paused: false,
  knowledgeCollectionIds: [],
};

function scheduleRequest(schedule: ProcessSchedule | null): SaveProcessScheduleRequest {
  if (!schedule) return structuredClone(defaultSchedule);
  return {
    input: schedule.input,
    kind: schedule.kind,
    everySeconds: schedule.everySeconds || 3_600,
    cronExpression: schedule.cronExpression || "0 8 * * MON-FRI",
    calendar: schedule.calendar ?? { minute: 0, hour: 8 },
    timezone: schedule.timezone || "UTC",
    priority: schedule.priority,
    paused: schedule.paused,
    knowledgeCollectionIds: schedule.knowledgeCollectionIds,
  };
}

async function readSchedule(processId: string) {
  try {
    return await api.processSchedule(processId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

function scheduleBlock(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 503) return null;
  if (error.code === "schedule_identity_unqualified") {
    return "Локальные учётные записи не поддерживают автоматический запуск. Проверьте ручной запуск на вкладке «Готовность».";
  }
  if (error.code === "schedule_temporal_disabled") {
    return localAuthEnabled() ? "В этой установке Temporal выключен."
      : "Temporal выключен. Для запусков по времени попросите администратора подключить Temporal и запустить воркер. Затем обновите статус.";
  }
  return null;
}

function scheduleFailure(error: unknown) {
  return scheduleBlock(error) ?? "Не удалось прочитать расписание. Обновите статус. Если ошибка повторится, проверьте связь с Temporal вместе с администратором.";
}

export function ProcessReleasePanel({ open, process, onClose, onChanged, canDesign, canRun, scheduleSupported = true, embedded = false, initialTab = "triggers" }: ProcessReleasePanelProps) {
  const requestAction = useActionDialog();
  const local = localAuthEnabled();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<ReleaseTab>("triggers");
  const [schedule, setSchedule] = useState<ProcessSchedule | null>(null);
  const [scheduleDraft, setScheduleDraft] = useState<SaveProcessScheduleRequest>(defaultSchedule);
  const [calendarText, setCalendarText] = useState(JSON.stringify(defaultSchedule.calendar, null, 2));
  const [webhooks, setWebhooks] = useState<ProcessWebhook[]>([]);
  const webhookForm = useRef<HTMLFormElement>(null);
  const [webhookKind, setWebhookKind] = useState("start");
  const [secret, setSecret] = useState<ProcessWebhookSecret | null>(null);
  const [diff, setDiff] = useState<ProcessVersionDiff | null>(null);
  const [diffFrom, setDiffFrom] = useState<number | "draft">("draft");
  const [diffTo, setDiffTo] = useState<number | "draft">("draft");
  const [bpmnVersion, setBpmnVersion] = useState<number | "draft">("draft");
  const [busy, setBusy] = useState(false);
  const [scheduleLoading, setScheduleLoading] = useState(true);
  const [webhookState, setWebhookState] = useState<"loading" | "error" | "ready">("loading");
  const [webhookRefresh, setWebhookRefresh] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [scheduleUnavailable, setScheduleUnavailable] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [draftOrigin, setDraftOrigin] = useState<ProcessSchedule | null>(null);
  const savedDraft = scheduleRequest(draftOrigin);
  const stale = schedule?.editVersion !== draftOrigin?.editVersion || Boolean(schedule) !== Boolean(draftOrigin);
  const ruleModified = scheduleDraft.kind !== savedDraft.kind
    || (scheduleDraft.kind === "interval" && scheduleDraft.everySeconds !== savedDraft.everySeconds)
    || (scheduleDraft.kind === "cron" && scheduleDraft.cronExpression !== savedDraft.cronExpression)
    || (scheduleDraft.kind === "calendar" && calendarText !== JSON.stringify(savedDraft.calendar, null, 2));

  const modified = ruleModified || scheduleDraft.input !== savedDraft.input
    || scheduleDraft.paused !== savedDraft.paused || scheduleDraft.timezone !== savedDraft.timezone;

  function displaySchedule(next: ProcessSchedule | null, keepDraft = false) {
    setSchedule(next);
    setScheduleUnavailable(next && !/^[a-f0-9]{64}$/.test(next.editVersion ?? "")
      ? "Сервер не передал версию расписания. Обновите координатор и прочитайте расписание снова." : null);
    if (!keepDraft) {
      setDraftOrigin(next);
      const draft = scheduleRequest(next);
      setScheduleDraft(draft);
      setCalendarText(JSON.stringify(draft.calendar, null, 2));
    }
  }

  useEffect(() => { if (open) setTab(initialTab); }, [initialTab, open]);

  // A new published revision invalidates the verification, not a schedule draft in progress.
  const needsScheduler = !scheduleSupported && !process?.publishedVersion;

  const signalNames = useMemo(() => [...new Set((process?.draftGraph.nodes ?? [])
    .filter((node) => node.type === "signal" && node.config.signalName)
    .map((node) => node.config.signalName!))], [process?.draftGraph]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (!open || !process) return;
    const latest = process.versions[0]?.version;
    setDiffFrom(latest ?? "draft");
    setDiffTo("draft");
    setBpmnVersion("draft");
    if (initialTab !== "triggers") return;
    let active = true;
    setScheduleLoading(true);
    setError(null);
    setSecret(null);
    setScheduleUnavailable(null);
    setNotice(null);
    setSubmitted(false);
    displaySchedule(null);
    if (needsScheduler) {
      setScheduleLoading(false);
      setScheduleUnavailable("Для запуска по расписанию администратору нужно подключить Temporal к координатору.");
      return;
    }
    void readSchedule(process.id)
      .then(result => { if (active) displaySchedule(result); })
      .catch(error => { if (active) setScheduleUnavailable(scheduleFailure(error)); })
      .finally(() => { if (active) setScheduleLoading(false); });
    return () => { active = false; };
  }, [initialTab, open, process?.id, needsScheduler]);

  useEffect(() => {
    if (!open || !process || tab !== "triggers" || (embedded && initialTab !== "triggers")) return;
    let active = true;
    setWebhooks([]);
    setWebhookState("loading");
    void api.processWebhooks(process.id)
      .then(result => {
        if (!active) return;
        setWebhooks(result.webhooks);
        setWebhookState("ready");
      })
      .catch(() => { if (active) setWebhookState("error"); });
    return () => { active = false; };
  }, [embedded, initialTab, open, process?.id, tab, webhookRefresh]);

  useEffect(() => {
    if (!open || !process || tab !== "versions" || !process.versions.length) return;
    let active = true;
    setError(null);
    void api.diffProcessVersions(process.id, diffFrom, diffTo)
      .then((result) => { if (active) setDiff(result); })
      .catch((requestError: unknown) => {
        if (active) {
          setDiff(null);
          setError(requestError instanceof Error ? requestError.message : "Не удалось сравнить версии");
        }
      });
    return () => { active = false; };
  }, [diffFrom, diffTo, open, process?.id, process?.versions.length, tab]);

  function transferEdits() {
    if (!stale || busy || scheduleUnavailable) return;
    setDraftOrigin(schedule);
    if (!schedule) return;
    const latest = scheduleRequest(schedule);
    // Periodicity and its rule are one choice. Priority and collections
    // are not editable here and must always come from the latest server read.
    setScheduleDraft({
      ...latest,
      input: scheduleDraft.input === savedDraft.input ? latest.input : scheduleDraft.input,
      paused: scheduleDraft.paused === savedDraft.paused ? latest.paused : scheduleDraft.paused,
      timezone: scheduleDraft.timezone === savedDraft.timezone ? latest.timezone : scheduleDraft.timezone,
      ...(ruleModified ? {
        kind: scheduleDraft.kind, calendar: scheduleDraft.calendar,
        everySeconds: scheduleDraft.everySeconds, cronExpression: scheduleDraft.cronExpression,
      } : {}),
    });
    if (!ruleModified) setCalendarText(JSON.stringify(latest.calendar, null, 2));
  }

  async function openResult(event: MouseEvent<HTMLAnchorElement>) {
    if (!process || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (busy) { event.preventDefault(); return; }
    const form = webhookForm.current && new FormData(webhookForm.current);
    if (!modified && !stale && !secret && !form?.get("name") && !form?.get("defaultInput") && webhookKind === "start") return;
    event.preventDefault();
    const link = event.currentTarget;
    const target = link.hash;
    const decision = await requestAction({
      title: "Перейти к результату?",
      description: "Раздел триггеров закроется.",
      subject: process.name, subjectLabel: "Процесс",
      impact: "Несохранённые правки будут потеряны." + (secret ? " Показанный токен больше не будет доступен." : ""),
      recovery: "Останьтесь на странице, чтобы сохранить изменения." + (secret ? " Сохраните токен в защищённом месте." : ""),
      confirmLabel: "Перейти к результату", cancelLabel: "Остаться", tone: "warning",
    });
    // An overview refresh may remove or replace the link while the dialog is open.
    if (decision.confirmed && link.isConnected && link.hash === target) window.location.hash = target;
  }

  async function discardEdits() {
    if (!process || !stale || busy) return;
    const decision = await requestAction({
      title: "Отменить правки расписания?",
      description: "В форме останутся только текущие параметры с сервера.",
      subject: process.name, subjectLabel: "Процесс",
      impact: "Несохранённые изменения будут потеряны.",
      recovery: "Перед отменой можно скопировать текст задания из формы.",
      confirmLabel: "Отменить правки", tone: "danger",
    });
    if (decision.confirmed) displaySchedule(schedule);
  }

  async function refreshSchedule() {
    if (!process || busy) return;
    setBusy(true);
    setNotice(null);
    setSubmitted(false);
    setError(null);
    try {
      const latest = await readSchedule(process.id);
      displaySchedule(latest, modified || stale);
    } catch (error) {
      setScheduleUnavailable(scheduleFailure(error));
    } finally {
      setBusy(false);
    }
  }

  function scheduleActionFailed(error: unknown, message: string) {
    setNotice(null);
    setSubmitted(false);
    const reason = scheduleBlock(error);
    if (reason) setScheduleUnavailable(reason);
    else if (error instanceof ApiError && error.status === 409) {
      setScheduleUnavailable("Расписание изменилось. Обновите статус и сверьте изменения.");
    } else if (!(error instanceof ApiError) || error.status >= 500) {
      setScheduleUnavailable(message);
    } else {
      setError(error.message);
    }
  }

  async function saveSchedule(event: FormEvent) {
    event.preventDefault();
    if (local || !process || busy || stale || scheduleUnavailable || process.publishedVersion < 1) return;
    let calendar = scheduleDraft.calendar;
    setSubmitted(false);
    setNotice(null);
    setError(null);
    if (scheduleDraft.kind === "calendar") {
      try { calendar = JSON.parse(calendarText) as Record<string, unknown>; }
      catch { setError("Проверьте JSON календаря."); return; }
    }
    setBusy(true);
    try {
      const saved = await api.saveProcessSchedule(process.id, {
        ...scheduleDraft, calendar, expectedEditVersion: draftOrigin?.editVersion ?? null,
      });
      displaySchedule(saved);
      setNotice(saved.paused ? "Расписание сохранено на паузе." : "Расписание сохранено. Автоматический запуск включён.");
    } catch (requestError) {
      scheduleActionFailed(requestError, "Не удалось подтвердить сохранение. Обновите статус перед повтором.");
    } finally {
      setBusy(false);
    }
  }

  async function removeSchedule() {
    if (!process || !schedule || busy || scheduleUnavailable || stale || modified) return;
    const decision = await requestAction({
      title: "Удалить расписание?",
      description: local ? "Сохранённое правило будет удалено из Temporal." : "Процесс больше не будет запускаться автоматически по текущему правилу.",
      subject: process.name,
      subjectLabel: "Процесс",
      impact: "Будущие срабатывания расписания отменятся. Уже созданные и выполняющиеся запуски продолжат работу.",
      recovery: local ? "В текущем режиме создать расписание заново нельзя. Заранее сохраните его параметры."
        : "Расписание можно создать заново, но его параметры потребуется настроить повторно.",
      confirmLabel: "Удалить расписание",
      tone: "danger",
    });
    if (!decision.confirmed) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteProcessSchedule(process.id);
      displaySchedule(null);
      setSubmitted(false);
      setNotice("Расписание удалено.");
    } catch (requestError) {
      scheduleActionFailed(requestError, "Не удалось подтвердить удаление. Обновите статус перед повтором.");
    } finally {
      setBusy(false);
    }
  }

  async function triggerSchedule() {
    if (local || !process || busy || !schedule || scheduleUnavailable || stale || modified) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setSubmitted(false);
    try {
      displaySchedule(await api.triggerProcessSchedule(process.id));
      setSubmitted(true);
    } catch (requestError) {
      const rejected = requestError instanceof ApiError && requestError.status === 503 && requestError.code === "temporal_unavailable";
      scheduleActionFailed(requestError, rejected
        ? "Запрос на запуск не отправлен. Проверьте связь с Temporal вместе с администратором и обновите статус."
        : "Не удалось подтвердить запуск. Обновите статус и проверьте историю запусков перед повтором.");
    } finally {
      setBusy(false);
    }
  }

  async function createWebhook(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!process || webhookState !== "ready") return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const kind = data.get("kind") === "signal" ? "signal" : "start";
    setBusy(true);
    setError(null);
    try {
      const created = await api.createProcessWebhook(process.id, {
        name: String(data.get("name") ?? ""),
        kind,
        signalName: kind === "signal" ? String(data.get("signalName") ?? "") : undefined,
        defaultInput: String(data.get("defaultInput") ?? ""),
      });
      setSecret(created);
      setWebhooks((current) => [created, ...current]);
      form.reset();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось создать webhook");
    } finally {
      setBusy(false);
    }
  }

  async function rotateWebhook(webhook: ProcessWebhook) {
    const decision = await requestAction({
      title: "Ротировать token webhook?",
      description: local ? "Сохранённый токен будет заменён. Приём вебхуков останется отключён."
        : "Все отправители должны перейти на новый token без задержки.",
      subject: webhook.name,
      subjectLabel: "Webhook",
      impact: "Прежний токен станет недействительным. Новый секрет будет показан только один раз.",
      recovery: local ? "Старый токен вернуть нельзя. Сохраните новый в защищённом месте."
        : "Старый token вернуть нельзя. Скопируйте новый и обновите каждый вызывающий сервис.",
      confirmLabel: "Ротировать token",
      tone: "warning",
    });
    if (!decision.confirmed) return;
    setBusy(true);
    setError(null);
    try {
      const rotated = await api.rotateProcessWebhook(webhook.id);
      setSecret(rotated);
      setWebhooks((current) => current.map((item) => item.id === rotated.id ? rotated : item));
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось ротировать webhook");
    } finally {
      setBusy(false);
    }
  }

  async function removeWebhook(webhook: ProcessWebhook) {
    const decision = await requestAction({
      title: "Удалить webhook?",
      description: local ? "Сохранённые параметры вебхука будут удалены."
        : "Входящие вызовы на этот endpoint больше не будут запускать процесс или отправлять signal.",
      subject: webhook.name,
      subjectLabel: "Webhook",
      impact: "Адрес, токен и квитанции событий будут удалены. История запусков останется в Агате.",
      recovery: local ? "Новый вебхук можно подготовить заранее, но старые квитанции восстановить нельзя."
        : "Создайте новый webhook и обновите URL и token во всех вызывающих системах.",
      confirmLabel: "Удалить webhook",
      tone: "danger",
    });
    if (!decision.confirmed) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteProcessWebhook(webhook.id);
      setWebhooks((current) => current.filter((item) => item.id !== webhook.id));
      if (secret?.id === webhook.id) setSecret(null);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось удалить webhook");
    } finally {
      setBusy(false);
    }
  }

  async function exportBpmn(version: number | "draft") {
    if (!process) return;
    setBusy(true);
    setError(null);
    try {
      const blob = await api.exportProcessBpmn(process.id, version);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `agat-${process.name.replace(/[^\p{L}\p{N}_-]+/gu, "-")}-${version}.bpmn`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось экспортировать BPMN");
    } finally {
      setBusy(false);
    }
  }

  async function importBpmn(file: File) {
    setBusy(true);
    setError(null);
    try {
      await api.importProcessBpmn(await file.text());
      await onChanged();
      onClose();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось импортировать BPMN");
    } finally {
      setBusy(false);
    }
  }

  if (!process) return null;

  const versionOptions: Array<number | "draft"> = ["draft", ...process.versions.map((item) => item.version)];
  const content = (
      <section>
        <header className="process-release-dialog__head">
          <div><h2 id={embedded && initialTab === "triggers" ? "process-release-triggers-tab-triggers" : `process-release-${initialTab}-title`}>{initialTab === "triggers" ? "Триггеры запуска" : "Версии и экспорт"}</h2><p>{initialTab === "triggers" ? "Определите, когда процесс должен запускаться: по расписанию или по входящему событию." : "Сравните изменения и перенесите схему в формате BPMN."}</p></div>
          {!embedded ? <button className="icon-button" type="button" onClick={onClose} aria-label="Закрыть"><Icon name="close" /></button> : null}
        </header>
        {(!embedded || initialTab !== "triggers") ? <AccessibleTabList activeTab={tab} ariaLabel="Настройки выпуска процесса" className="process-release-dialog__tabs" idPrefix={`process-release-${initialTab}`} tabs={embedded ? releaseTabs.filter((item) => item.id !== "triggers") : releaseTabs} onChange={setTab} /> : null}
        {error ? <p className="process-release-dialog__error" role="alert">{error}</p> : null}
        {notice ? <p className="process-release-note" role="status">{notice}</p> : null}
        <div className="process-release-dialog__body">
          <TabPanel active={tab === "triggers"} idPrefix={`process-release-${initialTab}`} tabId="triggers">
            <>
            {process.publishedVersion < 1 ? <p className="process-trigger-prerequisite"><Icon name="publish" size={18} />Сначала опубликуйте процесс на вкладке «Схема», чтобы настроить триггеры.</p> : null}
            <div className="process-release-grid">
              {scheduleLoading ? <p role="status" className="process-release-dialog__loading">Загружаем расписание…</p> :
              <form className="process-release-card" onChange={() => { setSubmitted(false); setNotice(null); }}
                onSubmit={(event) => canDesign ? void saveSchedule(event) : event.preventDefault()}>
                <fieldset className="process-access" disabled={local || !canDesign || busy || !!scheduleUnavailable || stale}>
                <header><div className="trigger-card-heading"><span className="trigger-type-icon"><Icon name="clock" size={22} /></span><div><h3>По расписанию</h3>{!local && <p>Запускайте процесс с нужной периодичностью.</p>}</div></div><span className={`trigger-state${!local && !scheduleUnavailable && schedule && !schedule.paused ? " is-active" : ""}`}>{local ? "Запуск недоступен" : scheduleUnavailable ? "Нет данных" : schedule ? schedule.paused ? "На паузе" : "Включено" : "Не настроено"}</span></header>
                <label className="field"><span>Вход процесса</span><textarea required rows={4} maxLength={100_000} value={scheduleDraft.input} onChange={(event) => setScheduleDraft((current) => ({ ...current, input: event.target.value }))} /></label>
                <div className="process-field-grid">
                  <label className="field"><span>Периодичность</span><select value={scheduleDraft.kind} onChange={(event) => setScheduleDraft((current) => ({ ...current, kind: event.target.value as SaveProcessScheduleRequest["kind"] }))}><option value="interval">Через интервал</option><option value="cron">По правилу cron</option><option value="calendar">По календарю</option></select></label>
                  <label className="field"><span>Часовой пояс</span><input required list="process-timezones" value={scheduleDraft.timezone ?? "UTC"} onChange={(event) => setScheduleDraft((current) => ({ ...current, timezone: event.target.value }))} /><datalist id="process-timezones"><option value="Europe/Moscow" /><option value="UTC" /><option value="Asia/Yekaterinburg" /><option value="Asia/Novosibirsk" /></datalist></label>
                </div>
                {scheduleDraft.kind === "interval" ? <label className="field"><span>Каждые, секунд</span><input type="number" min={60} max={31_536_000} value={scheduleDraft.everySeconds ?? 3_600} onChange={(event) => setScheduleDraft((current) => ({ ...current, everySeconds: Number(event.target.value) }))} /></label> : null}
                {scheduleDraft.kind === "cron" ? <label className="field"><span>Правило cron</span><input required value={scheduleDraft.cronExpression ?? ""} placeholder="0 8 * * MON-FRI" onChange={(event) => setScheduleDraft((current) => ({ ...current, cronExpression: event.target.value }))} /><small>Например, 0 8 * * MON-FRI — по будням в 08:00 в выбранном часовом поясе.</small></label> : null}
                {scheduleDraft.kind === "calendar" ? <label className="field"><span>Правило календаря (JSON)</span><textarea rows={6} value={calendarText} onChange={(event) => setCalendarText(event.target.value)} /></label> : null}
                <label className="approval-toggle"><input type="checkbox" checked={scheduleDraft.paused} onChange={(event) => setScheduleDraft((current) => ({ ...current, paused: event.target.checked }))} /><span><strong>Сохранить на паузе</strong>{!local && <small>Автоматические запуски начнутся после снятия паузы.</small>}</span></label>
                {!local && <p className="process-release-note">Если предыдущее выполнение ещё идёт, очередное срабатывание будет пропущено.</p>}
                </fieldset>
                {local && <p className="process-release-note">С локальными учётными записями Агат не может запускать процессы по расписанию.
                  Для автоматического запуска нужна поддержка служебной учётной записи. На вкладке «Готовность» выберите «Вручную» и проверьте процесс.</p>}
                <ProcessScheduleStatus restricted={local} schedule={schedule} unavailable={scheduleUnavailable} modified={modified && !stale}
                  publishedVersion={process.publishedVersion} onOpenResult={openResult}
                  busy={busy} submitted={submitted} onRefresh={() => void refreshSchedule()} />
                {stale && !scheduleUnavailable ? <ScheduleConflict current={schedule} busy={busy}
                  onTransfer={transferEdits} onDiscard={() => void discardEdits()} /> : null}
                {process.publishedVersion > 0 && <footer><button className="button button--secondary" type="button" disabled={!canDesign || busy || !schedule || !!scheduleUnavailable || stale || modified} onClick={() => void removeSchedule()}>Удалить</button><button className="button button--secondary" type="button" disabled={local || !canRun || busy || !schedule || !!scheduleUnavailable || stale || modified} onClick={() => void triggerSchedule()}>Запустить сейчас</button><button className="button button--primary" disabled={local || !canDesign || busy || !!scheduleUnavailable || stale || process.publishedVersion < 1} type="submit">Сохранить расписание</button></footer>}
              </form>}

              <div className="process-release-card">
                <header><div className="trigger-card-heading"><span className="trigger-type-icon trigger-type-icon--event"><Icon name="network" size={22} /></span><div><h3>По входящему событию</h3><p>{local ? "Приём вебхуков отключён" : "Принимайте обращения из внешней системы через webhook."}</p></div></div><span className="trigger-state">{webhookState === "ready" ? `${webhooks.length} ${local ? "настроено" : "подключено"}`
                  : webhookState === "loading" ? "Загрузка…" : "Нет данных"}</span></header>
                {local && <p className="process-release-note">В режиме локальных учётных записей можно подготовить настройки и искать прежние события.
                  Новый запрос с токеном вебхука не запустит процесс и не доставит сигнал. Используйте авторизованный запрос к API процесса.</p>}
                {webhookState === "error" ? <>
                  <p role="alert">Не удалось загрузить вебхуки процесса.</p>
                  <button type="button" className="button button--secondary" onClick={() => setWebhookRefresh(v => v + 1)}>
                    Обновить вебхуки
                  </button>
                </> : null}
                {secret ? <div className="process-webhook-secret"><strong>Сохраните токен доступа — он показан один раз</strong><code>{secret.token}</code>{local ? <small>Приём событий останется отключён.</small> : <small>POST /api/v1/process-webhooks/{secret.id}</small>}</div> : null}
                <fieldset className="process-access" disabled={!canDesign || webhookState !== "ready"}>
                <form ref={webhookForm} className="process-webhook-form" onSubmit={(event) => void createWebhook(event)}>
                  <label className="field"><span>Название</span><input name="name" required maxLength={100} /></label>
                  <div className="process-field-grid"><label className="field"><span>Действие</span><select name="kind" value={webhookKind} onChange={(event) => setWebhookKind(event.target.value)}><option value="start">Запустить процесс</option><option value="signal" disabled={!signalNames.length}>Продолжить по событию</option></select></label>{webhookKind === "signal" ? <label className="field"><span>Ожидаемое событие</span><select name="signalName" defaultValue={signalNames[0] ?? ""}><option value="">Для продолжения процесса</option>{signalNames.map((name) => <option value={name} key={name}>{name}</option>)}</select></label> : null}</div>
                  <label className="field"><span>Входные данные по умолчанию</span><textarea name="defaultInput" rows={3} maxLength={100_000} /></label>
                  <button className="button button--secondary" type="submit" disabled={busy || process.publishedVersion < 1}><Icon name="plus" size={15} />Создать webhook</button>
                </form>
                </fieldset>
                {!local && <details className="process-trigger-help"><summary>Как подключить внешнюю систему</summary><p>После создания сохраните выданный токен. Отправляйте POST-запрос на адрес webhook с заголовком Authorization: Bearer. Для запуска передавайте уникальный Idempotency-Key, чтобы повторная доставка события не создала дубликат.</p></details>}
                <div className="process-webhook-list">{webhooks.map((webhook) => <article key={webhook.id}><span><strong>{webhook.name}</strong><small>{webhook.kind === "start" ? "Запуск процесса" : "Продолжение по событию"}{webhook.signalName ? ` · ${webhook.signalName}` : ""}</small></span><button type="button" disabled={!canDesign || busy} onClick={() => void rotateWebhook(webhook)} title="Обновить токен"><Icon name="repeat" size={14} /></button><button type="button" disabled={!canDesign || busy} onClick={() => void removeWebhook(webhook)} title="Удалить"><Icon name="trash" size={14} /></button></article>)}</div>
                {webhookState === "ready" ? <WebhookReceiptLookup key={process.id}
                  webhooks={webhooks.filter(hook => hook.processId === process.id)} onOpenResult={openResult}/> : null}
              </div>
            </div>
            </>
          </TabPanel>

          <TabPanel active={tab === "versions"} idPrefix={`process-release-${initialTab}`} tabId="versions">
            <div className="process-release-card process-release-card--wide">
              <header><div><h3>Изменения между версиями</h3><p>Сравните шаги, настройки и связи. Опубликованные версии сохраняются неизменными.</p></div></header>
              {process.versions.length ? <>
              <div className="process-version-selectors"><label className="field"><span>Откуда</span><select value={diffFrom} onChange={(event) => setDiffFrom(event.target.value === "draft" ? "draft" : Number(event.target.value))}>{versionOptions.map((version) => <option value={version} key={version}>{version === "draft" ? "Черновик" : `v${version}`}</option>)}</select></label><Icon name="chevron" /><label className="field"><span>Куда</span><select value={diffTo} onChange={(event) => setDiffTo(event.target.value === "draft" ? "draft" : Number(event.target.value))}>{versionOptions.map((version) => <option value={version} key={version}>{version === "draft" ? "Черновик" : `v${version}`}</option>)}</select></label></div>
              {diff ? <><div className="process-diff-summary"><span>+{diff.summary.addedNodes} шагов</span><span>−{diff.summary.removedNodes} шагов</span><span>~{diff.summary.changedNodes} шагов</span><span>+{diff.summary.addedEdges}/−{diff.summary.removedEdges} связей</span></div><div className="process-diff-list">{diff.entries.length ? diff.entries.map((entry) => <details key={`${entry.kind}:${entry.id}`}><summary><strong>{entry.kind.replaceAll("_", " ")}</strong><code>{entry.id}</code></summary><pre>{JSON.stringify({ before: entry.before, after: entry.after }, null, 2)}</pre></details>) : <p>Структурных изменений нет.</p>}</div></> : null}
              </> : <p>Пока есть только черновик. После первой публикации здесь можно сравнить версии процесса.</p>}
            </div>
          </TabPanel>

          <TabPanel active={tab === "bpmn"} idPrefix={`process-release-${initialTab}`} tabId="bpmn">
            <div className="process-release-grid">
              <div className="process-release-card"><header><div><h3>Экспорт BPMN 2.0</h3><p>Скачайте схему с настройками шагов и расположением элементов.</p></div></header><label className="field"><span>Версия</span><select value={bpmnVersion} onChange={(event) => setBpmnVersion(event.target.value === "draft" ? "draft" : Number(event.target.value))}>{versionOptions.map((version) => <option value={version} key={version}>{version === "draft" ? "Черновик" : `v${version}`}</option>)}</select></label><button className="button button--primary" type="button" disabled={busy} onClick={() => void exportBpmn(bpmnVersion)}><Icon name="publish" size={15} />Скачать .bpmn</button></div>
              <div className="process-release-card"><header><div><h3>Импорт BPMN 2.0</h3><p>Создайте новый черновик из файла. Перед публикацией проверьте импортированные шаги и связи.</p></div></header><label className="process-bpmn-drop"><Icon name="workflow" size={26} /><strong>Выберите .bpmn или .xml</strong><small>До 1 МБ</small><input type="file" accept=".bpmn,.xml,application/xml,text/xml" disabled={!canDesign || busy} onChange={(event) => { const file = event.target.files?.[0]; if (file) void importBpmn(file); }} /></label></div>
            </div>
          </TabPanel>
        </div>
      </section>
  );
  return embedded ? <div className="process-release-embedded">{content}</div> : <dialog className="process-release-dialog" ref={dialogRef} aria-labelledby={`process-release-${initialTab}-title`} onCancel={onClose} onClose={onClose}>{content}</dialog>;
}
