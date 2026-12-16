import { useEffect, useId, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import { reportFactBasis, verifiedReportFacts, type ReportFactPreview } from "../reportFacts";
import type { ReportDecisionRecord } from "../types";

export function ReportFactPicker({ decision, projectId, disabled }: {
  decision: ReportDecisionRecord; projectId: string; disabled: boolean;
}) {
  const region = useId();
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const [preview, setPreview] = useState<ReportFactPreview | null>(null);
  const [claimId, setClaimId] = useState("");
  const [ttl, setTtl] = useState(86400);
  const [saving, setSaving] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  useEffect(() => {
    if (!open || projectId !== activeProjectId() || uncertain) return;
    const controller = new AbortController();
    const basis = reportFactBasis(decision);
    setPreview(null); setClaimId(""); setError(null);
    void api.previewReportFacts(basis, controller.signal).then(data => {
      if (!controller.signal.aborted && projectId === activeProjectId()) setPreview(verifiedReportFacts(data, basis, projectId));
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Не удалось загрузить утверждения");
    });
    return () => controller.abort();
  }, [open, retry, projectId, decision, uncertain]);

  const selected = preview?.claims.find(c => c.id === claimId);
  const frozen = disabled || saving || uncertain;
  async function save() {
    if (!selected || !preview || disabled || pending.current || activeProjectId() !== projectId) return;
    pending.current = true;
    setSaving(true); setError(null); setNotice(null);
    try {
      const result = await api.saveReportFact({ ...reportFactBasis(decision), claimId: selected.id, ttlSeconds: ttl });
      if (result?.agentId !== preview.agentId || !/^rf-[a-f0-9]{64}$/.test(result.id)
        || typeof result.created !== "boolean" || !Number.isFinite(Date.parse(result.expiresAt))) throw new Error("Неверная квитанция");
      setNotice(`Факт сохранён до ${new Date(result.expiresAt).toLocaleString("ru-RU")}. Удалить его можно в разделе «Знания».`);
      setPreview({ ...preview, claims: preview.claims.filter(c => c.id !== selected.id) });
      setClaimId(""); setUncertain(false);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status < 500 && cause.status !== 408) {
        setPreview(null); setUncertain(false); setError(cause.message);
      } else {
        setUncertain(true); setError("Подтверждение не получено. Повторите сохранение с тем же сроком.");
      }
    } finally { setSaving(false); pending.current = false; }
  }

  return <div className="report-facts">
    <button className="button button--secondary" type="button" aria-expanded={open} aria-controls={region}
      disabled={saving || (!open && disabled)} onClick={() => { setNotice(null); setOpen(!open); }}>
      {open ? "Скрыть выбор факта" : "Выбрать факт для памяти"}
    </button>
    <section id={region} aria-label="Память из отчёта" hidden={!open}>
      {notice ? <p role="status">{notice}</p> : null}
      {error ? <p role="alert" className="form-error">{error}</p> : null}
      {!preview ? error ? <button type="button" className="button button--secondary" onClick={() => setRetry(n => n + 1)}>Обновить список фактов</button>
        : <p role="status">Проверяем источники и решение…</p> : !preview.claims.length ? <p>Нет новых утверждений, доступных для сохранения.</p> : <>
        <p>В следующих запусках {preview.version === 2 ? "исследователь" : "автор отчёта"} сможет использовать этот факт. Сверьте период, группу и единицы измерения с источниками перед сохранением.</p>
        <label className="field"><span>Утверждение из отчёта</span>
          <select aria-label="Утверждение из отчёта" value={claimId} disabled={frozen} onChange={event => { setClaimId(event.target.value); setNotice(null); }}>
            <option value="">Выберите утверждение</option>
            {preview.claims.map(c => <option key={c.id} value={c.id}>{c.text.length > 90 ? c.text.slice(0, 89) + "…" : c.text}</option>)}
          </select>
        </label>
        {selected ? <div className="report-facts__text"><p>{selected.text}</p><small>Источники в отчёте · {selected.sourceRefs.join(", ")}</small></div> : null}
        <label className="field"><span>Срок хранения факта</span>
          <select aria-label="Срок хранения факта" value={ttl} disabled={frozen} onChange={event => setTtl(Number(event.target.value))}>
            <option value="3600">Час</option><option value="86400">Сутки</option><option value="604800">Неделя</option><option value="2592000">30 дней</option>
          </select>
        </label>
        <button className="button button--primary" type="button" disabled={disabled || !selected || saving} onClick={() => void save()}>
          {saving ? "Сохраняем…" : uncertain ? "Повторить сохранение факта" : "Сохранить факт"}</button>
      </>}
    </section>
  </div>;
}
