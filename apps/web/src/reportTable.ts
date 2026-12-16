export const tableOperations = {
  percent_change: "Изменение в процентах",
  percentage_points: "Разница в п. п.",
  sum: "Сумма",
  difference: "Разность",
  ratio: "Отношение",
} as const;

export const tableFields = {
  sheet: ["Лист", "CSV"],
  periodColumn: ["Столбец периода", "Месяц"],
  groupColumn: ["Столбец группы", "Отдел"],
  group: ["Группа", "Бухгалтерия"],
  firstPeriod: ["Первый период", "Январь"],
  secondPeriod: ["Второй период", "Февраль"],
  valueColumn: ["Столбец показателя", "Заявки"],
} as const;

export type ReportTable = Record<keyof typeof tableFields, string> & { operation: keyof typeof tableOperations };

const normalizeLabel = (s: string) => s.normalize("NFC").trim().toLowerCase().replace(/\s+/gu, " ");

// Form values and untrusted run data must describe the same complete comparison.
export function readReportTable(raw: unknown): { table: ReportTable; error: null } | { table: null; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { table: null, error: "Заполните параметры сравнения." };
  const table = raw as ReportTable;
  if (Object.keys(table).length !== Object.keys(tableFields).length + 1
    || typeof table.operation !== "string" || !Object.hasOwn(tableOperations, table.operation)) {
    return { table: null, error: "Проверьте параметры таблицы и операцию." };
  }
  for (const field of Object.keys(tableFields) as (keyof typeof tableFields)[]) {
    const limit = field === "sheet" ? 31 : 120;
    const value = table[field];
    if (typeof value !== "string" || !value.trim()) return { table: null, error: "Заполните поле «" + tableFields[field][0] + "»." };
    if (Array.from(value).length > limit || !/[\p{L}\p{N}]/u.test(value) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) {
      return { table: null, error: "В поле «" + tableFields[field][0] + "» нужна строка до " + limit + " символов с буквой или цифрой." };
    }
  }
  if (new Set([table.groupColumn, table.periodColumn, table.valueColumn].map(normalizeLabel)).size !== 3) {
    return { table: null, error: "Выберите разные столбцы для группы, периода и показателя." };
  }
  if (normalizeLabel(table.firstPeriod) === normalizeLabel(table.secondPeriod)) {
    return { table: null, error: "Для сравнения нужны два разных периода." };
  }
  return { table, error: null };
}
