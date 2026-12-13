import { strToU8, zipSync } from "fflate";
import { extractKnowledgeFile } from "./knowledge-file-parser.js";
import { KNOWLEDGE_DOCX_MEDIA_TYPE } from "./knowledge-files.js";

export const SANITIZATION_MAX_BYTES = 5 * 1024 * 1024;
export const SANITIZATION_MAX_CHARACTERS = 1_000_000;
export const SANITIZATION_MAX_FILES = 20;
export const SANITIZATION_KINDS = ["person", "email", "phone", "address", "personal_id", "organization", "project", "domain", "commercial_id", "amount", "secret"] as const;
export type SanitizationKind = typeof SANITIZATION_KINDS[number];
type Counts = Partial<Record<SanitizationKind, number>>;
interface Entity { kind: SanitizationKind; token: string; aliases: Set<string> }
interface Leaf { text: string; kind?: SanitizationKind }
interface PreparedFile { name: string; outputName: string; mediaType: string; leaves: Leaf[]; render: (replace: (leaf: Leaf) => string) => string; warnings: string[] }
interface Options { personal: boolean; commercial: boolean }
interface Span { start: number; end: number; entity: Entity }
export interface SanitizationEdit { start: number; end: number; replacement: string }

export interface SanitizedFile {
  id: string; name: string; mediaType: string; content: string; replacements: number; counts: Counts; warnings: string[];
}
export interface SanitizationResult {
  version: 1; reviewRequired: true; files: SanitizedFile[]; archiveBase64: string;
  summary: { files: number; renamedFiles: number; replacements: number; entities: number; counts: Counts };
  warnings: string[];
}

export class SanitizationInputError extends Error {}
function fail(message: string): never { throw new SanitizationInputError(message); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("Ожидается объект параметров обработки");
  return value as Record<string, unknown>;
}
const canonical = (value: string) => value.normalize("NFC").toLowerCase().replace(/ё/g, "е").trim();
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const marker = /\b(?:PERSON|EMAIL|PHONE|ADDRESS|PERSONAL_ID|ORGANIZATION|PROJECT|DOMAIN|COMMERCIAL_ID|AMOUNT|SECRET)_\d{3,}\b/g;
const commercialKinds = new Set<SanitizationKind>(["organization", "project", "domain", "commercial_id", "amount"]);
function enabled(kind: SanitizationKind, options: Options): boolean {
  return kind === "secret" || (commercialKinds.has(kind) ? options.commercial : options.personal);
}

// Capture group 1, when present, is the value; labels and punctuation stay intact.
const detectors: Array<[SanitizationKind, RegExp]> = [
  ["secret", /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----/gu],
  ["secret", /\b(?:sk|ghp|github_pat)[_-][A-Za-z0-9_-]{12,}\b/gu],
  ["secret", /\bBearer[ \t]+([A-Za-z0-9._~+\/-]+=*)/giu],
  ["secret", /(?:password|passwd|api[_ -]?key|access[_ -]?token|secret|пароль|секрет|токен)["']?[ \t]*[:=][ \t]*"([^"\r\n]+)"/giu],
  ["secret", /(?:password|passwd|api[_ -]?key|access[_ -]?token|secret|пароль|секрет|токен)["']?[ \t]*[:=][ \t]*'([^'\r\n]+)'/giu],
  ["secret", /(?:password|passwd|api[_ -]?key|access[_ -]?token|secret|пароль|секрет|токен)["']?[ \t]*[:=][ \t]*["']?([^\s"';,}]+)/giu],
  ["secret", /https?:\/\/[^\s<>"']*(?:@|[?&](?:token|key|password|secret)=)[^\s<>"']*/giu],
  ["email", /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/giu],
  ["phone", /(?<![\p{L}\p{N}])(?:\+7|8)[ \t(.-]*\d{3}[ \t).\-]*\d{3}[ \t.\-]*\d{2}[ \t.\-]*\d{2}(?!\d)/gu],
  ["phone", /(?<![\p{L}\p{N}])\+\d{1,3}(?:[ \t().-]*\d){7,12}(?!\d)/gu],
  ["person", /(?<!\p{L})[А-ЯЁ][а-яё-]{1,40}[ _\t]+[А-ЯЁ][а-яё-]{1,30}[ _\t]+[А-ЯЁ][а-яё-]{1,30}(?:вич|вна|ична)(?!\p{L})/gu],
  ["person", /(?:ФИО|Ф\.И\.О\.|сотрудник|контактное лицо|full[ _]name|employee|contact person)[ \t]*[:=][ \t]*([^\r\n;<>]{2,120})/giu],
  ["address", /(?:адрес(?: регистрации| проживания)?|address)[ \t]*[:=][ \t]*([^\r\n;<>]{3,200})/giu],
  ["personal_id", /(?<!\d)\d{3}-\d{3}-\d{3}[ -]\d{2}(?!\d)/gu],
  ["personal_id", /(?:паспорт|СНИЛС|дата рождения|date of birth|passport|SSN)[ \t]*(?:№|[:=])?[ \t]*([\d][\d ./-]{3,35}\d)/giu],
  ["organization", /(?<!\p{L})(?:ООО|ПАО|ОАО|ЗАО|АО|ИП|LLC|Ltd)[ \t]+(?:[«"“][^»"”\r\n]{1,120}[»"”]|[\p{L}\p{N}][\p{L}\p{N}_.-]{1,80})/gu],
  ["organization", /(?:компания|организация|заказчик|поставщик|клиент|company|organization|customer|vendor)[ \t]*[:=][ \t]*([^\r\n;<>]{2,120})/giu],
  ["project", /(?:проект|бренд|продукт|project|brand|product)[ \t]*[:=][ \t]*([^\r\n;<>]{2,120})/giu],
  ["domain", /https?:\/\/[^\s<>"»')\]]+/giu],
  ["domain", /(?<![\p{L}\p{N}_@.-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+(?:ru|рф|com|org|net|io|ai|dev|internal|local|biz|co)(?![\p{L}\p{N}_])/giu],
  ["commercial_id", /(?:ИНН|КПП|ОГРН|ОГРНИП|БИК|р\/с|к\/с|расч[её]тный сч[её]т|iban)[ \t]*(?:№|[:=])?[ \t]*([A-Z\d][A-Z\d -]{5,34}[A-Z\d])/giu],
  ["commercial_id", /(?:договор|контракт|заказ|contract|order)[ \t]*(?:№|#|[:=])[ \t]*([\p{L}\p{N}][\p{L}\p{N}_.\/-]{1,80})/giu],
  ["amount", /(?<![\p{L}\p{N}])(?:[$€₽][ \t]*\d[\d., \t]*|\d[\d., \t]*(?:₽|\$|€|руб(?:\.|лей|ля)?|RUB|USD|EUR))(?!\p{L})/giu],
  ["amount", /(?:цена|стоимость|бюджет|выручка|скидка|маржа|себестоимость|аванс|предоплата|price|budget|revenue|discount|margin|advance|prepayment)[ \t]*[:=][ \t]*([\d][\d., \t]*%?)/giu],
];

function detected(text: string, options: Options, visit: (value: string, kind: SanitizationKind, start: number, end: number) => void) {
  for (const [kind, regex] of detectors) {
    if (!enabled(kind, options)) continue;
    regex.lastIndex = 0;
    for (const match of text.matchAll(regex)) {
      const value = (match[1] ?? match[0]).trim();
      if (!value) continue;
      const start = match.index! + match[0].indexOf(value);
      visit(value, kind, start, start + value.length);
    }
  }
}

function fieldKind(key: string, options: Options): SanitizationKind | undefined {
  const value = canonical(key).replace(/[ _-]/g, "");
  const kinds: Array<[SanitizationKind, RegExp]> = [
    ["secret", /^(?:password|passwd|apikey|accesstoken|token|secret|authorization|пароль|секрет|токен)$/],
    ["person", /^(?:name|fullname|firstname|lastname|middlename|employee|contactperson|фио|имя|фамилия|отчество|сотрудник)$/],
    ["email", /^(?:email|emailaddress|почта|электроннаяпочта)$/],
    ["phone", /^(?:phone|telephone|mobile|телефон)$/],
    ["address", /^(?:address|адрес|адреспроживания|адресрегистрации)$/],
    ["personal_id", /^(?:passport|ssn|snils|dateofbirth|dob|userid|employeeid|паспорт|снилс|датарождения)$/],
    ["organization", /^(?:company|organization|customer|vendor|компания|организация|заказчик|поставщик|клиент)$/],
    ["project", /^(?:project|brand|product|проект|бренд|продукт)$/],
    ["domain", /^(?:domain|url|website|endpoint|домен|сайт)$/],
    ["commercial_id", /^(?:inn|kpp|ogrn|bik|iban|account|contract|contractid|orderid|инн|кпп|огрн|бик|договор|счет)$/],
    ["amount", /^(?:price|cost|budget|revenue|discount|margin|amount|salary|advance|prepayment|цена|стоимость|бюджет|выручка|скидка|маржа|сумма|зарплата|аванс|предоплата)$/],
  ];
  return kinds.find(([kind, regex]) => enabled(kind, options) && regex.test(value))?.[0];
}

class Replacements {
  private byAlias = new Map<string, Entity>();
  private byIdentity = new Map<string, Entity>();
  private entities: Entity[] = [];
  private counters: Counts = {};
  private literals: Array<{ regex: RegExp; entity: Entity }> = [];
  readonly used = new Set<Entity>();
  constructor(readonly options: Options, private readonly checkBudget = () => {}, private readonly maxEntities = 10_000) {}

  add(value: string, kind: SanitizationKind, aliases: string[] = []): Entity {
    this.checkBudget();
    const values = [value, ...aliases].map(v => v.normalize("NFC").trim()).filter(Boolean);
    if (kind === "organization") {
      const core = value.replace(/^(?:ООО|ПАО|ОАО|ЗАО|АО|ИП|LLC|Ltd)\s+/iu, "").replace(/^[«"“]|[»"”]$/gu, "").trim();
      if (core.length >= 3) values.push(core);
    }
    const existing = values.map(v => this.byAlias.get(canonical(v))).filter((v): v is Entity => !!v);
    if (existing.some(entity => entity !== existing[0])) fail("В словаре пересекаются варианты разных сущностей. Объедините их в одну строку");
    let identity = canonical(value).replace(/[ \t_]+/g, " ");
    if (kind === "phone") {
      identity = value.replace(/\D/g, "");
      if (identity.length === 11 && identity.startsWith("8")) identity = "7" + identity.slice(1);
    } else if (kind === "personal_id" || kind === "commercial_id") identity = identity.replace(/[\s.-]/g, "");
    const identityKey = `${kind}:${identity}`;
    let entity = existing[0] ?? this.byIdentity.get(identityKey);
    if (!entity) {
      if (this.entities.length >= this.maxEntities) fail("Слишком много сущностей. Разделите набор на меньшие части");
      const ordinal = (this.counters[kind] ?? 0) + 1;
      this.counters[kind] = ordinal;
      entity = { kind, token: `${kind.toUpperCase()}_${String(ordinal).padStart(3, "0")}`, aliases: new Set() };
      this.entities.push(entity);
    }
    this.byIdentity.set(identityKey, entity);
    for (const alias of values) { entity.aliases.add(alias); this.byAlias.set(canonical(alias), entity); }
    return entity;
  }

  discover(leaf: Leaf) {
    this.checkBudget();
    if (leaf.kind && leaf.text.trim()) this.add(leaf.text, leaf.kind);
    detected(leaf.text, this.options, (value, kind) => this.add(value, kind));
  }

  seal(originals: string[]) {
    const reserved = new Set(originals.flatMap(text => text.match(marker) ?? []));
    for (const entity of this.entities) {
      this.checkBudget();
      while (reserved.has(entity.token)) {
        const ordinal = (this.counters[entity.kind] ?? 0) + 1;
        this.counters[entity.kind] = ordinal;
        entity.token = `${entity.kind.toUpperCase()}_${String(ordinal).padStart(3, "0")}`;
      }
    }
    // Bounded, escaped literal patterns. No user-supplied regular expressions.
    this.literals = this.entities.flatMap(entity => [...entity.aliases].map(alias => {
      const pattern = escapeRegex(alias).replace(/[еёЕЁ]/g, "[еёЕЁ]").replace(/[ \t_]+/g, "[ \\t_]+");
      const prefix = /^[\p{L}\p{N}_]/u.test(alias) ? "(?<![\\p{L}\\p{N}_])" : "";
      const suffix = /[\p{L}\p{N}_]$/u.test(alias) ? "(?![\\p{L}\\p{N}_])" : "";
      return { entity, regex: new RegExp(prefix + pattern + suffix, "giu") };
    }));
  }

  replace(leaf: Leaf, counts: Counts, references: Map<string, string>, edits?: SanitizationEdit[]): string {
    this.checkBudget();
    const spans: Span[] = [];
    const text = leaf.text;
    if (leaf.kind && text.trim()) {
      const entity = this.byAlias.get(canonical(text));
      if (entity) spans.push({ start: 0, end: text.length, entity });
    }
    detected(text, this.options, (value, _kind, start, end) => {
      const entity = this.byAlias.get(canonical(value));
      if (entity) spans.push({ start, end, entity });
    });
    for (const { entity, regex } of this.literals) {
      this.checkBudget();
      regex.lastIndex = 0;
      for (const match of text.matchAll(regex)) spans.push({ start: match.index!, end: match.index! + match[0].length, entity });
    }
    // File references take precedence over identifiers within their names.
    const fileSpans: Array<{ start: number; end: number; replacement: string }> = [];
    for (const [name, replacement] of references) {
      const regex = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(name)}(?![\\p{L}\\p{N}_])`, "giu");
      for (const match of text.matchAll(regex)) fileSpans.push({ start: match.index!, end: match.index! + match[0].length, replacement });
    }
    const merged: Span[] = [];
    for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
      const last = merged.at(-1);
      if (last && span.start < last.end) {
        last.end = Math.max(last.end, span.end);
        if (span.entity.kind === "secret") last.entity = span.entity;
      } else merged.push({ ...span });
    }
    const replacements = merged.map(span => {
      this.used.add(span.entity);
      counts[span.entity.kind] = (counts[span.entity.kind] ?? 0) + 1;
      const reference = fileSpans.find(file => file.start <= span.start && file.end >= span.end);
      return { start: reference?.start ?? span.start, end: reference?.end ?? span.end, replacement: reference?.replacement ?? span.entity.token };
    });
    replacements.push(...fileSpans.filter(file => !merged.some(span => span.start < file.end && span.end > file.start)));
    replacements.sort((a, b) => a.start - b.start || b.end - a.end);
    let output = ""; let cursor = 0;
    for (const item of replacements) {
      if (item.start < cursor) continue;
      edits?.push({ ...item });
      output += text.slice(cursor, item.start) + item.replacement;
      cursor = item.end;
    }
    return output + text.slice(cursor);
  }

  verify(text: string) {
    const withoutMarkers = text.replace(marker, "");
    for (const { regex } of this.literals) {
      this.checkBudget();
      regex.lastIndex = 0;
      if (regex.test(withoutMarkers)) fail("Повторная проверка обнаружила остаточные совпадения. Уточните словарь или разделите данные");
    }
  }
}

function csvRows(text: string, fixedDelimiter?: string): { rows: string[][]; delimiter: string } {
  const delimiters = new Map([[",", 0], [";", 0], ["\t", 0]]);
  let inQuotes = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"') {
      if (inQuotes && text[index + 1] === '"') index++;
      else inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (char === "\n" || char === "\r") break;
      if (delimiters.has(char)) delimiters.set(char, delimiters.get(char)! + 1);
    }
  }
  const delimiter = fixedDelimiter ?? [...delimiters].sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = []; let row: string[] = []; let cell = ""; let quoted = false; let closed = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { cell += '"'; index++; }
      else if (char === '"') { quoted = false; closed = true; }
      else cell += char;
    } else if (char === '"' && !cell && !closed) quoted = true;
    else if (char === delimiter) { row.push(cell); cell = ""; closed = false; }
    else if (char === "\r" || char === "\n") {
      row.push(cell); rows.push(row); row = []; cell = ""; closed = false;
      if (char === "\r" && text[index + 1] === "\n") index++;
    } else {
      if (closed || char === '"') fail("Некорректные кавычки в CSV");
      cell += char;
    }
  }
  if (quoted) fail("Незакрытые кавычки в CSV");
  if (row.length || cell || closed) { row.push(cell); rows.push(row); }
  if (rows.some(rowValue => rowValue.length !== rows[0]?.length)) fail("В CSV различается число столбцов");
  return { rows, delimiter };
}

// Node 22+ exposes the original numeric spelling to JSON.parse revivers.
// Only values produced by rawJSON qualify, never user objects with a "rawJSON" field.
const sourceJson = JSON as typeof JSON & {
  rawJSON(source: string): unknown;
  isRawJSON(value: unknown): value is { readonly rawJSON: string };
};

function parseDocumentJson(text: string): unknown {
  let parsed: unknown;
  let retainedKeys = 0;
  try {
    parsed = JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
      if (typeof value === "number") {
        if (!context?.source) throw new Error("Missing JSON number source");
        return sourceJson.rawJSON(context.source);
      }
      if (value && typeof value === "object" && !Array.isArray(value)) retainedKeys += Object.keys(value).length;
      return value;
    });
  } catch { fail("Некорректный JSON в файле"); }

  // In valid JSON every colon outside a quoted string introduces one field.
  // A mismatch means JSON.parse silently overwrote a key, including escaped aliases.
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|:/gu)) {
    if (token[0] === ":") retainedKeys--;
  }
  if (retainedKeys !== 0) fail("В файле есть повторяющиеся ключи JSON");
  return parsed;
}

function prepareText(name: string, outputName: string, text: string, extension: string, options: Options, warnings: string[]): PreparedFile {
  const leaves: Leaf[] = [];
  const leaf = (value: string, kind?: SanitizationKind) => { const item = { text: value.normalize("NFC"), kind }; leaves.push(item); return item; };
  let render: PreparedFile["render"];
  let mediaType = extension === "md" ? "text/markdown" : "text/plain";
  if (extension === "json") {
    mediaType = "application/json";
    const parsed = parseDocumentJson(text);
    type Render = (replace: (value: Leaf) => string) => unknown;
    function walk(value: unknown, kind?: SanitizationKind, depth = 0): Render {
      if (depth > 40) fail("JSON вложен глубже 40 уровней");
      if (Array.isArray(value)) { const children = value.map(v => walk(v, kind, depth + 1)); return replace => children.map(child => child(replace)); }
      const number = sourceJson.isRawJSON(value);
      if (!number && value && typeof value === "object") {
        const pairs = Object.entries(value).map(([key, child]) => {
          const childKind = fieldKind(key, options);
          return { key: leaf(key), child: walk(child, childKind === "person" && kind === "organization" ? kind : childKind ?? kind, depth + 1) };
        });
        return replace => {
          const entries = pairs.map(pair => [replace(pair.key), pair.child(replace)] as const);
          if (new Set(entries.map(([key]) => key)).size !== entries.length) fail("Замена создаёт одинаковые ключи JSON. Уточните словарь");
          return Object.fromEntries(entries);
        };
      }
      if (typeof value === "string" || (kind && value !== null && value !== undefined)) {
        if (typeof value !== "string") warnings.push("Чувствительные числовые или логические поля заменены строковыми маркерами.");
        const item = leaf(number ? value.rawJSON : String(value), kind); return replace => replace(item);
      }
      return () => value;
    }
    const tree = walk(parsed);
    render = replace => JSON.stringify(tree(replace), null, 2) + "\n";
  } else if (extension === "csv" || extension === "tsv") {
    mediaType = extension === "tsv" ? "text/tab-separated-values" : "text/csv";
    const { rows, delimiter } = csvRows(text, extension === "tsv" ? "\t" : undefined);
    const cells = rows.map((row, rowIndex) => row.map((value, columnIndex) => leaf(value, rowIndex ? fieldKind(rows[0]![columnIndex]!, options) : undefined)));
    render = replace => cells.map(row => row.map(item => {
      let value = replace(item);
      const candidate = value.trim();
      if (/^[=+@]/u.test(candidate) || (candidate.startsWith("-")
        && !/^-(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?$/u.test(candidate))) value = "'" + value;
      return /["\r\n]/.test(value) || value.includes(delimiter) ? `"${value.replace(/"/g, '""')}"` : value;
    }).join(delimiter)).join("\r\n") + "\r\n";
  } else {
    const item = leaf(text); render = replace => replace(item);
  }
  return { name, outputName, mediaType, leaves, render, warnings };
}

export function sanitizationSettings(input: unknown) {
  const request = record(input);
  const selected = request.options === undefined ? {} : record(request.options);
  for (const key of ["personal", "commercial"]) {
    if (selected[key] !== undefined && typeof selected[key] !== "boolean") fail("Режимы обработки должны быть логическими значениями");
  }
  const options: Options = { personal: selected.personal !== false, commercial: selected.commercial !== false };
  if (!options.personal && !options.commercial) fail("Выберите деперсонализацию или декоммерциализацию");
  const entities: Array<{ kind: "person" | "organization" | "project"; aliases: string[] }> = [];
  if (request.entities !== undefined) {
    if (!Array.isArray(request.entities) || request.entities.length > 100) fail("Словарь должен содержать не более 100 сущностей");
    for (const value of request.entities) {
      const entity = record(value);
      if (!["person", "organization", "project"].includes(String(entity.kind)) || !Array.isArray(entity.aliases)
        || !entity.aliases.length || entity.aliases.length > 10 || entity.aliases.some(alias => typeof alias !== "string" || alias.trim().length < 2 || alias.length > 200 || /[\r\n\x00-\x1f]/.test(alias))) {
        fail("У сущности нужны тип person, organization или project и от 1 до 10 вариантов длиной 2–200 символов");
      }
      entities.push({ kind: entity.kind as "person" | "organization" | "project", aliases: [...entity.aliases] as string[] });
    }
  }
  return { options, entities };
}

function replacementRegistry(settings: ReturnType<typeof sanitizationSettings>, checkBudget?: () => void, maxEntities?: number) {
  const replacements = new Replacements(settings.options, checkBudget, maxEntities);
  for (const entity of settings.entities) {
    if (enabled(entity.kind, settings.options)) replacements.add(entity.aliases[0]!, entity.kind, entity.aliases.slice(1));
  }
  return replacements;
}

/** Bounded synchronous text processing for transactional process activities. No document parsers or ZIP output. */
export function sanitizeProcessTexts(sources: Array<{ text: string; format: "text" | "json" | "csv" | "tsv" }>, settings: unknown) {
  if (!sources.length || sources.length > 2 || sources.some(source => typeof source.text !== "string" || source.text.length > 100_000)) {
    fail("Санитизация шага: максимум 100000 символов на вход или результат");
  }
  const { verify: _verify, ...result } = sanitizeDocumentSources(sources, settings, 500);
  return result;
}

/** Shared replacement registry across files, OOXML paragraphs and PDF pages. */
export function sanitizeDocumentSources(sources: Array<{ text: string; format: "text" | "json" | "csv" | "tsv"; occurrences?: number }>, settings: unknown, budgetMs = 1000) {
  if (!sources.length || sources.length > 10_000 || sources.reduce((sum, source) => sum + source.text.length, 0) > 200_000
    || sources.some(source => source.occurrences !== undefined && (!Number.isSafeInteger(source.occurrences) || source.occurrences < 1 || source.occurrences > 1_000_000))) {
    fail("Содержимое документов превышает лимит обработки");
  }
  const deadline = performance.now() + budgetMs;
  const checkBudget = () => { if (performance.now() > deadline) fail("Санитизация превысила лимит времени. Разделите данные на меньшие части"); };
  const parsed = sanitizationSettings(settings);
  const replacements = replacementRegistry(parsed, checkBudget, 500);
  const files = sources.map(source => prepareText("", "", source.text, source.format, parsed.options, []));
  for (const file of files) for (const leaf of file.leaves) replacements.discover(leaf);
  replacements.seal(files.flatMap(file => file.leaves.map(leaf => leaf.text)));
  const counts: Counts = {};
  const edits: SanitizationEdit[][] = [];
  const contents = files.map((file, index) => {
    const fileEdits: SanitizationEdit[] = [];
    const fileCounts: Counts = {};
    edits.push(fileEdits);
    const content = file.render(leaf => {
      const value = replacements.replace(leaf, fileCounts, new Map(), fileEdits);
      replacements.verify(value);
      return value;
    });
    for (const [kind, count] of Object.entries(fileCounts)) counts[kind as SanitizationKind] = (counts[kind as SanitizationKind] ?? 0) + count * (sources[index]!.occurrences ?? 1);
    return content;
  });
  checkBudget();
  return { contents, edits, verify: (text: string) => replacements.verify(text), report: { reviewRequired: true as const, counts,
    replacements: Object.values(counts).reduce((sum, count) => sum + count, 0), entities: replacements.used.size,
    warnings: [...new Set(files.flatMap(file => file.warnings))] } };
}

export async function sanitizeData(input: unknown): Promise<SanitizationResult> {
  const request = record(input);
  const settings = sanitizationSettings(input);
  const { options } = settings;
  if (!Array.isArray(request.files) || !request.files.length || request.files.length > SANITIZATION_MAX_FILES) fail("Передайте от 1 до 20 файлов");
  const replacements = replacementRegistry(settings);
  let totalBytes = 0; let totalCharacters = 0;
  const names = new Set<string>();
  const files: PreparedFile[] = [];
  // Validate the complete batch before running document parsers.
  const sources = request.files.map((source, index) => {
    const file = record(source);
    if (typeof file.name !== "string" || !file.name.trim() || file.name.length > 200 || /[\x00-\x1f]/.test(file.name)) fail(`Файл ${index + 1}: нужно имя длиной до 200 символов`);
    const name = file.name.normalize("NFC").trim();
    if (names.has(canonical(name))) fail("В наборе есть одинаковые имена файлов. Выберите файлы с разными именами");
    names.add(canonical(name));
    const extension = name.split(".").at(-1)?.toLowerCase() ?? "";
    if (!["txt", "md", "csv", "tsv", "json", "pdf", "docx"].includes(extension)) fail(`Файл ${index + 1}: поддерживаются TXT, MD, CSV, TSV, JSON, PDF и DOCX`);
    if ((typeof file.content === "string") === (typeof file.contentBase64 === "string")) fail(`Файл ${index + 1}: передайте content либо contentBase64`);
    let bytes: Buffer;
    if (typeof file.contentBase64 === "string") {
      if (file.contentBase64.length > Math.ceil(SANITIZATION_MAX_BYTES / 3) * 4) fail("Суммарный размер файлов превышает 5 МиБ");
      bytes = Buffer.from(file.contentBase64, "base64");
      if (bytes.toString("base64") !== file.contentBase64) fail(`Файл ${index + 1}: некорректный base64`);
    } else {
      if (["pdf", "docx"].includes(extension)) fail(`Файл ${index + 1}: PDF и DOCX принимаются только в base64`);
      bytes = Buffer.from(file.content as string, "utf8");
    }
    totalBytes += bytes.length;
    if (totalBytes > SANITIZATION_MAX_BYTES) fail("Суммарный размер файлов превышает 5 МиБ");
    return { name, extension, bytes };
  });
  for (const [index, source] of sources.entries()) {
    let text: string; const warnings: string[] = [];
    const binary = ["pdf", "docx"].includes(source.extension);
    if (binary) {
      try {
        const extracted = await extractKnowledgeFile(new Uint8Array(source.bytes), source.extension === "pdf" ? "application/pdf" : KNOWLEDGE_DOCX_MEDIA_TYPE);
        text = extracted.content;
        if (!extracted.complete) warnings.push("Часть исходного документа не извлечена. Изображения, вложения и дополнительные элементы не включены в результат.");
      } catch { fail(`Файл ${index + 1}: не удалось извлечь текст. Проверьте формат, защиту паролем и наличие текстового слоя`); }
      warnings.push("PDF/DOCX преобразован в TXT. Оформление и исходные метаданные не перенесены; оригинал не является очищенной копией.");
    } else {
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(source.bytes); }
      catch { fail(`Файл ${index + 1}: требуется текст в UTF-8`); }
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) fail(`Файл ${index + 1}: обнаружены бинарные данные`);
    }
    totalCharacters += text.length;
    if (totalCharacters > SANITIZATION_MAX_CHARACTERS) fail("Извлечённый текст превышает 1 000 000 символов. Разделите набор");
    const extension = binary ? "txt" : source.extension;
    files.push(prepareText(source.name, `document_${String(index + 1).padStart(3, "0")}.${extension}`, text, extension, options, warnings));
  }
  for (const file of files) {
    replacements.discover({ text: file.name });
    file.leaves.forEach(leaf => replacements.discover(leaf));
  }
  replacements.seal(files.flatMap(file => [file.name, ...file.leaves.map(leaf => leaf.text)]));
  const references = new Map(files.flatMap(file => [[file.name, file.outputName], [encodeURIComponent(file.name), file.outputName]] as Array<[string, string]>));
  const counts: Counts = {};
  const output = files.map((file, index): SanitizedFile => {
    const fileCounts: Counts = {};
    const content = file.render(leaf => replacements.replace(leaf, fileCounts, references));
    // Inspect decoded leaves, not JSON escaping or CSV quoting.
    for (const leaf of file.leaves) replacements.verify(replacements.replace(leaf, {}, references));
    for (const [kind, count] of Object.entries(fileCounts)) counts[kind as SanitizationKind] = (counts[kind as SanitizationKind] ?? 0) + count;
    if (fileCounts.amount) file.warnings.push("Суммы заменены маркерами. Расчёты и коммерческие выводы требуют пересмотра.");
    return { id: `file_${index + 1}`, name: file.outputName, mediaType: file.mediaType, content,
      replacements: Object.values(fileCounts).reduce((sum, count) => sum + count, 0), counts: fileCounts, warnings: [...new Set(file.warnings)] };
  });
  const summary = { files: output.length, renamedFiles: files.filter(file => file.name !== file.outputName).length,
    replacements: Object.values(counts).reduce((sum, count) => sum + count, 0), entities: replacements.used.size, counts };
  const warnings = ["Автоматические правила и словарь не гарантируют полную анонимность. Проверьте результат и косвенные признаки перед передачей."];
  if (!options.personal) warnings.push("Деперсонализация отключена: персональные данные могут остаться в содержимом.");
  if (!options.commercial) warnings.push("Декоммерциализация отключена: коммерческие данные могут остаться в содержимом.");
  const report = { version: 1, reviewRequired: true, summary, warnings,
    files: output.map(({ content: _content, ...file }) => file) };
  const archive = zipSync(Object.fromEntries([
    ...output.map(file => [file.name, strToU8(file.content)] as const),
    ["docs/sanitization-report.json", strToU8(JSON.stringify(report, null, 2))],
  ]), { level: 6 });
  return { version: 1, reviewRequired: true, files: output, summary, warnings, archiveBase64: Buffer.from(archive).toString("base64") };
}
