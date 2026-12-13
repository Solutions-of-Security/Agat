import type { ProcessInputFile } from "./types";

export const PROCESS_INPUT_FILE_ACCEPT = ".txt,.md,.csv,.tsv,.json,.pdf,.docx";

export async function readProcessInputFiles(files: File[]): Promise<ProcessInputFile[]> {
  if (files.length > 20) throw new Error("Выберите не более 20 файлов");
  if (files.reduce((sum, file) => sum + file.size, 0) > 5 * 1024 * 1024) throw new Error("Суммарный размер файлов превышает 5 МиБ");
  for (const file of files) {
    if (!/\.(txt|md|csv|tsv|json|pdf|docx)$/i.test(file.name)) throw new Error("Поддерживаются TXT, MD, CSV, TSV, JSON, PDF и DOCX");
    if (!file.size) throw new Error("Пустой файл нельзя добавить во вход процесса");
    if (file.name.length > 200 || /[\x00-\x1f]/.test(file.name)) throw new Error("Имя файла: максимум 200 символов без управляющих знаков");
  }
  return Promise.all(files.map(async file => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const parts: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 32_768) parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 32_768)));
    return { name: file.name, contentBase64: btoa(parts.join("")) };
  }));
}
