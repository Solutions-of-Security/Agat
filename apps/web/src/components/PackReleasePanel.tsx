import { useEffect, useId, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import { subscribeLocalSession } from "../lib/auth";
import {
  actions, actionLabel, nextStage, blockerText, canDraft, completeReview, eligible, evidence, healthLabel,
  readLedger, readPublication, readResult, matchesPublication, releaseAccess, sameCandidate, stageLabel,
  type Action, type Candidate, type Evaluation, type Ledger, type Preview, type Publication,
} from "../packRelease";
import type { GoldenEvalExperiment } from "../types";
import type { ProcessPackManifest, ProcessPackInstallation } from "../processPacks";
import { useActionDialog } from "./ActionDialog";
import "./PackReleasePanel.css";

type Props = {projectId:string};
type Session = ReturnType<typeof api.packReleaseSession>;
type Example = {pack:ProcessPackManifest; installation:ProcessPackInstallation; preview:Preview};
type View = {access:ReturnType<typeof releaseAccess>; ledger:Ledger|null; published:Publication|null;
  example:Example|null; experiments:GoldenEvalExperiment[]; checkedAt:string; notice?:string};
const time = (value:string) => new Date(value).toLocaleString("ru-RU");
const allowedDraft = (ledger:Ledger) => ["empty","rejected","rolled_back"].includes(ledger.state.status);
const className = "button button--secondary";
const primary = "button button--primary";
const past = {current:"версия и файл прошли проверку",changed:"основания изменились",
  file_unavailable:"файл был недоступен или изменён"};

async function load(projectId:string, session:Session, signal:AbortSignal):Promise<View> {
  const user = await session.user();
  session.checkContext();
  if (user.activeProjectId!==projectId) throw new Error("Проект изменился");
  const access = releaseAccess(user);
  const ledger = access.read ? readLedger(await session.decisions()) : null;
  const view:View = {access,ledger,published:null,example:null,experiments:[],checkedAt:""};
  if (!ledger || ledger.state.status==="published") {
    try {
      const published = readPublication(await session.published());
      if (!ledger || matchesPublication(ledger,published)) view.published=published;
    } catch {
      // A failed status read must not take away the withdrawal action.
      if (!ledger) throw new Error("Публикация недоступна");
    }
    view.checkedAt = new Date().toISOString();
  }
  if (ledger && access.design && (allowedDraft(ledger) || ledger.state.status==="draft")) {
    try {
      const catalog = await api.processPacks(signal);
      session.checkContext();
      const pack = catalog.releases.find(p=>p.id==="internal-report" && p.version===1);
      const installation = pack?.installation;
      if (!pack || !installation || installation.version!==1 || installation.manifestSha256!==pack.manifestSha256
        || installation.processId!==catalog.activeInstallation?.processId || catalog.activeInstallation?.version!==1) {
        view.notice="Установите учебный пакет v1 или сделайте его активным.";
      } else {
        const preview = await session.preview({version:1,manifestSha256:pack.manifestSha256});
        if (preview.version!==1 || preview.manifestSha256!==pack.manifestSha256 || !Array.isArray(preview.blockers)
          || pack.roles.length!==3 || !pack.roles.every(r=>installation.agentIds[r.id])) throw new Error();
        if (ledger.state.status==="draft" && ledger.review && sameCandidate(ledger.state.candidate,preview)) {
          const snapshot = await api.evals(signal);
          if (!Array.isArray(snapshot.experiments)) throw new Error("Эксперименты недоступны");
          view.experiments = snapshot.experiments;
        }
        view.example={pack,installation,preview};
      }
    } catch { view.notice="Не удалось проверить учебную версию. Обновите данные или проверьте установку."; }
  }
  session.checkContext();
  return view;
}

const tips:Record<Action,string> = {
  draft:"В черновике сохранится текущая версия учебного пакета и условия её запуска.",
  verify:"Зафиксировать результаты трёх экспериментов и последнего учебного запуска.",
  review:"Перед подтверждением сверьте запуск и файл учебного отчёта.",
  approve:"Разрешить администратору опубликовать эту проверенную версию в проекте.",
  reject:"Текущее согласование завершится. Все принятые решения останутся в истории.",
  publish:"Участники этого проекта увидят подтверждение версии. Права на файл не изменятся.",
  observe:"Координатор проверит версию и файл заново и запишет результат в историю.",
  rollback:"Участники перестанут видеть публикацию. Процесс, запуски и файлы сохранятся.",
};

function message(cause:unknown, write:boolean) {
  if (cause instanceof ApiError) {
    if (cause.status===403 || cause.status===401) return "Не удалось подтвердить права. Проверьте вход и обновите данные.";
    if (cause.status===409) return "Согласование или основания изменились. Обновите данные и проверьте историю.";
    if (cause.code==="pack_file") return "Файл отчёта недоступен или изменился. Проверьте хранилище.";
  }
  return write ? "Нет подтверждения записи. Обновите историю, прежде чем повторять действие."
    : "Не удалось проверить выпуск. Обновите данные.";
}

export function PackReleasePanel(props:Props) {
  const id = useId();
  const [open,setOpen] = useState(()=>new URLSearchParams(window.location.hash.split("?")[1]).get("release")==="internal-report");
  const [attempt,retry] = useState(0);
  const anchor = useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if (open) {
      anchor.current?.focus({preventScroll:true});
      anchor.current?.scrollIntoView({block:"nearest"});
    }
  },[open]);
  return <section className="pack-release" aria-label="Выпуск учебного пакета">
    <button type="button" ref={anchor} className="pack-release__toggle" aria-expanded={open} aria-controls={id}
      onClick={()=>setOpen(v=>!v)}>
      <span>Выпуск учебного пакета</span><span>Внутренний отчёт · v1</span><b aria-hidden="true">{open?"−":"+"}</b>
    </button>
    <div id={id} hidden={!open}>
      {open && <Release key={attempt} {...props} restore={attempt>0} reload={()=>retry(n=>n+1)} />}
    </div>
  </section>;
}

function Release({projectId,reload,restore}:Props & {reload:()=>void;restore:boolean}) {
  const status = useRef<HTMLElement>(null);
  const id = useId();
  const [view,setView] = useState<View|null>(null);
  const [problem,setProblem] = useState("");
  const [busy,setBusy] = useState(false);
  const [choice,choose] = useState<Record<string,string>>({});
  const [checked,setChecked] = useState<Evaluation|null>(null);
  const current = useRef<{session:Session; signal:AbortSignal}|null>(null);
  const sending = useRef(false);
  const requestAction = useActionDialog();
  useEffect(()=>{
    const controller = new AbortController();
    const {signal} = controller;
    const session = api.packReleaseSession(projectId,signal);
    current.current={session,signal};
    const stop = subscribeLocalSession(()=>{
      controller.abort();
      current.current=null;
      setView(null);
      setProblem("Сеанс изменился. Обновите данные.");
      setBusy(false);
    });
    void load(projectId,session,signal).then(data=>{
      if (!signal.aborted) setView(data);
    }).catch((error:unknown)=>{ if (!signal.aborted) setProblem(message(error,false)); });
    return ()=>{stop();controller.abort();current.current=null;};
  },[projectId]);

  useEffect(()=>{
    if ((restore || problem) && document.activeElement===document.body) status.current?.focus();
  },[view,problem,restore]);

  if (problem) return <div className="pack-release__body">
    <strong role="alert" tabIndex={-1} ref={status}>{problem}</strong><button type="button" className={className} onClick={reload}>Обновить историю выпуска</button>
  </div>;
  if (!view) return <p role="status" className="pack-release__body">Проверяем выпуск…</p>;
  const {access,ledger,example,experiments,published,notice} = view;
  const state = ledger?.state, review = ledger?.review;
  const {preview,pack,installation} = example ?? {};
  const target = pack ? {version:1 as const,manifestSha256:pack.manifestSha256}:null;
  const draft:Candidate|null = preview?.candidateSha256 && target && canDraft(preview,target)
    ? {...target,candidateSha256:preview.candidateSha256} : null;
  const same = !!state && sameCandidate(state.candidate,preview??null);
  const can = (action:Action)=>!!state && access.permits(state.status,action);
  const selection = !!pack && !!installation && pack.roles.every(role=>
    eligible(experiments,installation,role.id).some(item=>item.id===choice[role.id]));
  const saved = checked && selection && state?.candidate ? evidence(checked,state.candidate,choice) : null;
  const ready = !!review && completeReview(review);

  async function run(action:Action|"evaluate") {
    const active = current.current;
    if (!active || sending.current || !state || !can(action==="evaluate"?"verify":action)) return;
    const {session,signal} = active;
    sending.current=true;
    setBusy(true);
    let write=false;
    try {
      session.checkContext();
      if (action==="evaluate") {
        if (!state.candidate || !same || !selection) return;
        const result = await session.evaluate({...state.candidate,experiments:choice});
        evidence(result,state.candidate,choice);
        if (!signal.aborted) setChecked(result);
        return;
      }
      if (action==="draft" && !draft || action==="verify" && (!saved || !same)
        || ["review","approve","publish"].includes(action) && !ready) return;
      if (["approve","reject","publish","rollback"].includes(action)) {
        const ending = action==="reject" || action==="rollback";
        const opener = document.activeElement;
        const result = await requestAction({
          signal,title:actionLabel[action]+"?",description:tips[action],confirmLabel:actionLabel[action],
          subject:"Внутренний отчёт · v1",subjectLabel:"Учебный пакет",tone:ending?"warning":"accent",
          impact:"Решение будет записано в журнал этого проекта.",
          recovery:ending?"Для повторной публикации потребуется новое согласование.":
            action==="approve"?"До публикации можно отклонить выпуск.":"Администратор может отозвать публикацию.",
        });
        if (!result.confirmed || signal.aborted) {
          if (opener instanceof HTMLElement) requestAnimationFrame(()=>{
            if (!signal.aborted && document.activeElement===document.body) opener.focus();
          });
          return;
        }
      }
      const payload = action==="draft" ? {candidate:draft} : action==="verify" ? {evidence:saved}
        : action==="review" ? {policySha256:review?.policySha256} : {};
      session.checkContext();
      write=true;
      readResult(await session.decide(action,{...payload,requestId:crypto.randomUUID(),expectedRevision:state.revision}),action);
      if (!signal.aborted) reload();
    } catch (error) {
      if (!signal.aborted) setProblem(message(error,write));
    } finally {
      sending.current=false;
      if (!signal.aborted) setBusy(false);
    }
  }

  const button = (action:Action,disabled=false) => can(action) &&
    <button type="button" className={["reject","rollback","observe"].includes(action)?className:primary}
      disabled={busy||disabled} onClick={()=>void run(action)}>{actionLabel[action]}</button>;
  const messages = checked?.preview.blockers ?? preview?.blockers ?? [];
  const observation = state?.publication;
  const archived = state?.status==="rejected" || state?.status==="rolled_back";
  const condition = state && ["verified","reviewed","approved","published"].includes(state.status);
  const publishInfo = published?.status==="current" ? published.publication : null;
  return <div className="pack-release__body" aria-busy={busy}>
    <div className="pack-release__row">
      <strong role="status" ref={status} tabIndex={-1}>{observation && published?.status!=="current" ? "Видимость выпуска ограничена" : state ? stageLabel[state.status] : "Публикация в проекте"}</strong>
      <button type="button" className={className} onClick={reload} disabled={busy}>Проверить выпуск</button>
    </div>
    <p>Только для учебных документов. Публикация не запускает процесс и не меняет доступ к файлам.</p>
    {(observation || !ledger) && <div className="pack-release__card">
      <strong>{published ? healthLabel[published.status] : "Не удалось подтвердить публикацию. Обновите историю."}</strong>
      {published && <small>Проверено {time(view.checkedAt)}</small>}
      {publishInfo && <p>Опубликовано {time(publishInfo.publishedAt)} · v1 · <code>{publishInfo.manifestSha256.slice(0,12)}</code></p>}
      {observation && <p>Наблюдений в журнале — {observation.observations}. Последняя запись от {time(observation.lastCheckedAt)}.
        {observation.health!==published?.status && " Тогда "+past[observation.health]+"."}</p>}
    </div>}
    {state && <>
      {state.status!=="empty" && !archived && !review &&
        <p role="alert">Основания выпуска изменились. Проверьте последнюю версию, контрольные запуски и настройки. {observation?
          "Администратор может отозвать публикацию.":"Оператор может отклонить согласование."}</p>}
      {notice && <p role="status">{notice}</p>}
      {access.design && (notice || preview) && <p><a href="#processes?packId=internal-report">Открыть установщик пакетов</a></p>}
      {messages.map(code=><p key={code}>{blockerText[code] ?? "Проверьте версию пакета и её условия."}</p>)}
      {can("draft") && draft && <div className="pack-release__card">
        <strong>{pack?.name} · v1 · {installation?.model}</strong>
        <p>{tips.draft}</p>
        {button("draft")}
      </div>}
      {can("verify") && same && pack && installation && review && <div className="pack-release__card">
        <strong>Эксперименты для трёх ролей</strong>
        <p>Выберите по одному завершённому эксперименту для каждого агента. Используйте учебный вопрос, эталонный ответ,
          оба источника и первую версию инструкции. Создать эксперимент можно в разделе ниже.</p>
        <details><summary>Учебный вопрос и эталон</summary><p>{pack.sample.input}</p><p>{pack.sample.expected}</p></details>
        <div className="pack-release__roles">
          {pack.roles.map(role=>{
            const matches=eligible(experiments,installation,role.id);
            const gate=checked?.roles.find(item=>item.role===role.id);
            return <label className="field" key={role.id}><span>{role.name}</span>
              <select aria-label={role.name} aria-describedby={gate ? id+role.id : undefined} disabled={busy||!matches.length} value={choice[role.id]??""}
                onChange={event=>{choose({...choice,[role.id]:event.target.value});setChecked(null);}}>
                <option value="">{matches.length?"Выберите эксперимент":"Нет завершённых"}</option>
                {matches.map(item=><option key={item.id} value={item.id}>{item.name} · {time(item.createdAt)} · {item.id.slice(0,8)}</option>)}
              </select>
              {gate && <small id={id+role.id}>{gate.status==="passed" ? "Пройдено" : gate.status==="pending" ? "Нет итоговой оценки"
                : gate.status==="failed" ? "Ниже порога" : gate.status==="coverage" ? "Проверьте эталон и источники"
                  : "Эксперимент недоступен"} · примеров {gate.examples}</small>}
            </label>;
          })}
        </div>
        <div className="pack-release__actions">
          <button type="button" disabled={!selection||busy} className={className} onClick={()=>void run("evaluate")}>Проверить эксперименты</button>
          {saved && button("verify")}
        </div>
        <p role="status">{checked && (saved ? "Проверка пройдена. Сохраните результат для согласования."
          : "Проверка не пройдена. Сверьте результаты трёх ролей и последний учебный запуск.")}</p>
      </div>}
      {condition && ready && review && <div className="pack-release__card">
        <strong>Условия выпуска</strong>
        <ul>
          <li>Проверены три роли и исходная коллекция учебных документов.</li>
          <li>Выполнение на рабочем узле. Внешние инструменты и частичный запуск запрещены.</li>
          <li>Согласование отчёта обязательно. При публикации координатор проверяет файл.</li>
        </ul>
        <a href={"#runs/"+encodeURIComponent(review.runId!)}>Открыть запуск и проверить отчёт</a>
        {can("review") && <p>{tips.review}</p>}
        {can("approve") && <p>{tips.approve}</p>}
      </div>}
      {state.status!=="empty" && !archived && <div className="pack-release__actions">
        {button("review",!ready)}{button("approve",!ready)}{button("publish",!ready)}
        {button("observe")}{button("reject")}{button("rollback")}
      </div>}
      {state.total>0 && <details>
        <summary>История решений · {state.total}</summary>
        <ol>{state.recent.map(entry=><li key={entry.revision}>
          <strong>{entry.action==="observe" ? "Наблюдение" : stageLabel[nextStage[entry.action]]}</strong>
          {entry.health && " · "+past[entry.health]} · {time(entry.createdAt)}
        </li>)}</ol>
        {state.total>20 && <small>Показаны последние 20 решений.</small>}
        <details><summary>Контрольные суммы</summary>
        <small>Ревизия <code>{state.revision}</code></small>
        {state.policySha256 && <small>Условия <code>{state.policySha256}</code></small>}
        {state.goldenSha256 && <small>Эксперименты <code>{state.goldenSha256}</code></small>}
        {state.outcomeSha256 && <small>Отчёт <code>{state.outcomeSha256}</code></small>}
        </details>
      </details>}
      {!actions.some(can)
        && <p>На этом этапе доступен только просмотр. {state.status==="published" || state.status==="approved"
          ? "Публиковать и отзывать выпуск может администратор проекта." : state.status==="verified" || state.status==="reviewed"
            ? "Для согласования нужен оператор." : "Черновик и проверку готовит проектировщик."}</p>}
    </>}
  </div>;
}
