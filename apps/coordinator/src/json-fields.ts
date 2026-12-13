/** Call after JSON.parse. In valid JSON each unquoted colon introduces one field.
 * A mismatch means a key was overwritten, including equivalent escaped spellings. */
export function retainedAllJsonFields(source: string, retained: number): boolean {
  for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"|:/gu)) {
    if (token[0] === ":" && --retained < 0) return false;
  }
  return retained === 0;
}
