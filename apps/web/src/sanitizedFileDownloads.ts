import type { Artifact, AgatEvent } from "./types";

export interface SanitizedFileDownload { name: string; fileCount: number; artifact: Artifact | null }
export function sanitizationWarnings(events: AgatEvent[]): string[] {
  const warnings: string[] = [];
  for (const event of events) {
    const report = event.data?.sanitization;
    if (!report || typeof report !== "object" || Array.isArray(report)) continue;
    const values = (report as Record<string, unknown>).warnings;
    if (Array.isArray(values)) for (const value of values) if (typeof value === "string" && value.trim()) warnings.push(value.slice(0, 1000));
  }
  return [...new Set(warnings)].slice(0, 20);
}
export function sanitizedFileDownload(artifacts: Artifact[], events: AgatEvent[]): SanitizedFileDownload | null {
  const artifact = artifacts.find(item => item.kind === "sanitized_archive" || item.kind === "sanitized_file") ?? null;
  for (const event of events) {
    const report = event.data?.sanitization;
    if (!report || typeof report !== "object" || Array.isArray(report)) continue;
    const raw = report as Record<string, unknown>;
    if (typeof raw.fileCount === "number" && Number.isInteger(raw.fileCount) && raw.fileCount > 0 && raw.fileCount <= 20 && typeof raw.outputName === "string") {
      return { name: artifact?.name ?? raw.outputName, fileCount: raw.fileCount, artifact };
    }
  }
  return artifact ? { name: artifact.name, fileCount: artifact.kind === "sanitized_archive" ? 2 : 1, artifact } : null;
}
