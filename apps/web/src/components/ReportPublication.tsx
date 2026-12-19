import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { subscribeLocalSession } from "../lib/auth";
import { healthLabel, readPublication, type Publication } from "../packRelease";
import "./ReportPublication.css";

type Result = {value:Publication;time:string};

// The server controls visibility. Loading the overview alone never
// retrieves a report or materializes its bytes in the coordinator cache.
export function ReportPublication({projectId,eventId}:{projectId:string;eventId:number}) {
  const [result,show] = useState<Result|null>(null);
  const [busy,setBusy] = useState(false);
  const [failed,setFailed] = useState(false);
  const pending = useRef<AbortController|null>(null);
  useEffect(()=>{
    const clear = () => {
      pending.current?.abort();
      pending.current=null;
      show(null);
      setFailed(false);
      setBusy(false);
    };
    const unsubscribe = subscribeLocalSession(clear);
    const hide = () => {if (document.hidden) clear();};
    document.addEventListener("visibilitychange",hide);
    window.addEventListener("pagehide",clear);
    return ()=>{
      unsubscribe();
      document.removeEventListener("visibilitychange",hide);
      window.removeEventListener("pagehide",clear);
      pending.current?.abort();
      pending.current=null;
    };
  },[projectId]);

  async function check() {
    if (pending.current) return;
    const controller=new AbortController();
    pending.current=controller;
    setBusy(true);
    setFailed(false);
    show(null);
    try {
      const session = api.packReleaseSession(projectId,controller.signal);
      const time=new Date().toLocaleString("ru-RU");
      const value = readPublication(await session.published());
      // A withdrawal can overtake the response before the next overview
      // arrives. Confirm the same decision without reading the file again.
      if (value.publication && !await session.confirmPublication(eventId)) {
        throw new Error("Сведения о публикации изменились");
      }
      session.checkContext();
      if (pending.current===controller) show({value,time});
    } catch {
      if (pending.current===controller) setFailed(true);
    } finally {
      if (pending.current===controller) {
        pending.current=null;
        setBusy(false);
      }
    }
  }
  const publication=result?.value.publication;
  return <section className="report-publication" aria-label="Публикация учебного отчёта">
    <div>
      <h2>Учебный пакет · Внутренний отчёт</h2>
      <div role="status" aria-atomic="true">
        {busy ? <p>Проверяем версию и файл…</p>
          : failed ? <p>Проверка недоступна. Убедитесь, что у вас есть доступ к проекту, и повторите попытку.</p>
          : !result ? <p>Проверьте, опубликован ли учебный пакет в этом проекте.</p>
          : <>
            <p>{healthLabel[result.value.status]}</p>
            {publication && <p>Опубликовано {new Date(publication.publishedAt).toLocaleString("ru-RU")} · v{publication.version}</p>}
            <small>Запрос отправлен {result.time}</small>
          </>}
      </div>
      {publication && <details><summary>Сверить версию</summary>
        <p>Контрольная сумма описания <code>{publication.manifestSha256}</code></p>
        <p>Ревизия публикации <code>{publication.revision}</code></p>
      </details>}
    </div>
    <button className="button button--secondary" type="button" aria-disabled={busy}
      onClick={()=>void check()}>{busy?"Проверка…":"Проверить публикацию"}</button>
  </section>;
}
