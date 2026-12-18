import type { ProcessFormFileFormat, ProcessFormField, ProcessInputFile } from "./types";

export const formFileFormats: readonly ProcessFormFileFormat[] = ["txt", "md", "csv", "tsv", "json", "pdf", "docx"];
export const PROCESS_INPUT_FILE_ACCEPT = formFileFormats.map(format => "." + format).join(",");

export class ProcessInputFileError extends Error {
  constructor(message: string, readonly field?: ProcessFormField) {
    super((field ? `Поле «${field.label}». ` : "") + message);
  }
}

export async function readProcessFormFiles(fields: ProcessFormField[], chosen: ReadonlyMap<string, File>): Promise<ProcessInputFile[]> {
  const selected = fields.filter(field => field.type === "file" && chosen.has(field.id));
  if (selected.length !== chosen.size) throw new Error("Проверьте поля файлов в форме");
  const files = selected.map(field => {
    const file = chosen.get(field.id)!;
    if (!field.format || !formFileFormats.includes(field.format)) throw new Error("Проверьте формат файла в форме");
    if (!file.name.toLowerCase().endsWith("." + field.format)) throw new ProcessInputFileError(`Выберите файл ${field.format.toUpperCase()}`, field);
    if (!file.size) throw new ProcessInputFileError("Выберите непустой файл", field);
    return file;
  });
  const prepared = await readProcessInputFiles(files, selected);
  return prepared.map((file, index) => ({...file, fieldId: selected[index]!.id}));
}

export async function readProcessInputFiles(files: File[], fields?: ProcessFormField[]): Promise<ProcessInputFile[]> {
  if (files.length > 20) throw new Error("Выберите не более 20 файлов");
  if (files.reduce((sum, file) => sum + file.size, 0) > 5 * 1024 * 1024) throw new Error("Суммарный размер файлов превышает 5 МиБ");
  for (const [index, file] of files.entries()) {
    if (!/\.(txt|md|csv|tsv|json|pdf|docx)$/i.test(file.name)) throw new Error("Поддерживаются TXT, MD, CSV, TSV, JSON, PDF и DOCX");
    if (!file.size) throw new Error("Пустой файл нельзя добавить во вход процесса");
    if (file.name.length > 200 || /[\x00-\x1f]/.test(file.name)) throw new ProcessInputFileError("Имя файла может содержать до 200 символов без управляющих знаков", fields?.[index]);
  }
  return Promise.all(files.map(async (file, index) => {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.length !== file.size) throw new Error("Incomplete file");
    } catch {
      throw new ProcessInputFileError("Не удалось прочитать файл. Выберите его заново или уберите из запуска.", fields?.[index]);
    }
    const parts: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 32_768) parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 32_768)));
    return { name: file.name, contentBase64: btoa(parts.join("")) };
  }));
}
