// Reject text that would be changed on the way through SQLite or PostgreSQL.
export function checkStoredText(value: string, field: string): void {
  if (/[\u0000\uD800-\uDFFF]/u.test(value)) throw new Error(`Некорректный текст в поле «${field}»`);
}
