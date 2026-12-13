export interface SanitizationEntity {
  kind: "person" | "organization" | "project";
  aliases: string[];
}
export interface SanitizationSource { name: string; content?: string; contentBase64?: string }
export interface SanitizationRequest {
  files: SanitizationSource[]; options: { personal: boolean; commercial: boolean }; entities: SanitizationEntity[];
}
export interface SanitizedFile {
  id: string; name: string; mediaType: string; content: string; replacements: number; counts: Record<string, number>; warnings: string[];
}
export interface SanitizationResult {
  version: 1; reviewRequired: true; files: SanitizedFile[]; archiveBase64: string;
  summary: { files: number; renamedFiles: number; replacements: number; entities: number; counts: Record<string, number> };
  warnings: string[];
}

export function sanitizationEntities(personal: string, commercial: string): SanitizationEntity[] {
  return ([{ kind: "person", text: personal }, { kind: "organization", text: commercial }] as const).flatMap(({ kind, text }) =>
    text.split(/\r?\n/).filter(line => line.trim()).map(line => ({ kind, aliases: line.split("|").map(value => value.trim()).filter(Boolean) })));
}

export async function readSanitizationFiles(files: File[]): Promise<SanitizationSource[]> {
  if (files.length > 20) throw new Error("Выберите не более 20 файлов");
  if (files.reduce((sum, file) => sum + file.size, 0) > 5 * 1024 * 1024) throw new Error("Суммарный размер файлов превышает 5 МиБ");
  for (const file of files) {
    if (!/\.(txt|md|csv|tsv|json|pdf|docx)$/i.test(file.name)) throw new Error("Поддерживаются TXT, MD, CSV, TSV, JSON, PDF и DOCX");
  }
  return Promise.all(files.map(async file => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const parts: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 32_768) parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 32_768)));
    return { name: file.name, contentBase64: btoa(parts.join("")) };
  }));
}

export function sanitizedArchive(base64: string): Blob {
  return new Blob([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], { type: "application/zip" });
}

export function downloadSanitized(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url; link.download = filename; link.hidden = true;
  document.body.append(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
