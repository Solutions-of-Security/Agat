import type { Artifact } from "./types";

export type ReportFormat = "md" | "docx" | "pdf";

const mediaTypes = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
} as const;

export function isArtifactAvailable(file: Artifact) {
  return (file.storageState === undefined || file.storageState === "ready") && file.deletedAt == null;
}

export function isReportSource(file: Artifact, runId: string) {
  return file.runId === runId && file.kind === "process_artifact" && Boolean(file.stageId)
    && !file.sourceArtifactId && file.mediaType?.split(";")[0]?.trim().toLowerCase() === "text/markdown"
    && file.rendering?.format === "business-report-markdown.v1"
    && file.rendering.contentSha256 === file.sha256 && /^[a-f0-9]{64}$/.test(file.sha256);
}

export function assertReportExport(source: Artifact, file: Artifact, format: Exclude<ReportFormat, "md">, origin: string) {
  const receipt = file.rendering;
  if (!file.id || file.id === source.id || !isArtifactAvailable(file) || file.mediaType !== mediaTypes[format]
    || file.kind !== "business_report_export" || file.runId !== source.runId || file.stageId !== source.stageId
    || file.sourceArtifactId !== source.id || receipt?.sourceArtifactId !== source.id
    || receipt.sourceSha256 !== source.sha256 || receipt.format !== format || receipt.origin !== origin) {
    throw new Error("Не удалось связать файл с выбранной версией отчёта. Обновите запуск.");
  }
}

export async function verifyReportBytes(file: Pick<Artifact, "sha256" | "sizeBytes">, bytes: Blob): Promise<Blob> {
  const mismatch = "Скачанный файл не совпадает с сохранённой версией. Повторите скачивание.";
  if (file.sizeBytes !== bytes.size || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error(mismatch);
  // The coordinator checks the stored bytes before serving them. On HTTPS
  // and localhost we can also check the body received by the browser.
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", await bytes.arrayBuffer());
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    if (hash !== file.sha256) throw new Error(mismatch);
  }
  return bytes;
}
