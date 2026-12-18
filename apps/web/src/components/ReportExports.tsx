import { useLayoutEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { activeProjectId } from "../lib/auth";
import { assertReportExport, verifyReportBytes, type ReportFormat } from "../reportDownloads";
import type { Artifact } from "../types";

const formats = { md: "Markdown", docx: "DOCX", pdf: "PDF" } as const;

export function ReportExports({ source, projectId, onExport, save }: {
  source: Artifact;
  projectId: string;
  onExport: () => void;
  save: (bytes: Blob, name: string) => void;
}) {
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<ReportFormat | null>(null);
  const [error, setError] = useState<string | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  async function download(format: ReportFormat) {
    if (pending.current || activeProjectId() !== projectId) return;
    const request = new AbortController();
    pending.current = request;
    const stale = () => request.signal.aborted || activeProjectId() !== projectId;
    setBusy(format);
    setError(null);
    try {
      let file = source;
      if (format !== "md") {
        const origin = window.location.origin;
        const result = await api.exportArtifact(source.id, { format, expectedSha256: source.sha256, origin }, request.signal);
        if (stale()) return;
        assertReportExport(source, result.artifact, format, origin);
        file = result.artifact;
      }
      const bytes = await verifyReportBytes(file, await api.downloadArtifact(file.id, request.signal));
      if (stale()) return;
      save(bytes, file.name);
      if (format !== "md") onExport();
    } catch (cause) {
      if (!stale()) setError(cause instanceof Error ? cause.message : "Не удалось скачать отчёт");
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setBusy(null);
    }
  }

  return <div className="report-export" role="group" aria-label="Экспорт сохранённого отчёта">
    <p><strong>{source.name}</strong>
      <span>Решение относится к этому файлу Markdown. Из него Агат создаёт DOCX и PDF.</span>
      <span>SHA-256 <code>{source.sha256}</code></span>
    </p>
    <div>{(["md", "docx", "pdf"] as const).map(format => (
      <button key={format} className="button button--secondary" type="button" disabled={busy !== null}
        onClick={() => void download(format)}>{busy === format ? "Готовим файл…" : `Скачать ${formats[format]}`}</button>
    ))}</div>
    {error ? <p role="alert">{error}</p> : null}
  </div>;
}
