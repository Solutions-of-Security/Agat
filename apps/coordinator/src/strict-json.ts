// Parse bounded upstream responses without accepting last-key-wins ambiguity.
// JSON.parse validates the syntax before we inspect the original string tokens.
export function parseStrictJson(body: Uint8Array): unknown {
  return parseStrictJsonText(new TextDecoder("utf-8", { fatal: true }).decode(body));
}

// Already-decoded contract strings may contain lone UTF-16 surrogates.
// Do not re-encode them, which would silently substitute the replacement character.
export function parseStrictJsonText(source: string): unknown {
  if (/[\uD800-\uDFFF]/u.test(source)) throw new SyntaxError("Unpaired surrogate in JSON");
  const value: unknown = JSON.parse(source);
  const objects: Set<string>[] = [];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "{") objects.push(new Set());
    else if (source[i] === "}") objects.pop();
    else if (source[i] === '"') {
      const start = i;
      while (source[++i] !== '"') {
        if (source[i] === "\\") i++;
      }
      let next = i + 1;
      while (" \r\n\t".includes(source[next] ?? "\0")) next++;
      const isKey = source[next] === ":";
      const literal = source.slice(start, i + 1);
      if (!isKey && !literal.includes("\\u")) continue;
      const key: string = JSON.parse(literal);
      if (/[\uD800-\uDFFF]/u.test(key)) throw new SyntaxError("Unpaired surrogate in JSON");
      if (!isKey) continue;
      const keys = objects.at(-1)!;
      if (keys.has(key)) throw new SyntaxError("Duplicate JSON key");
      keys.add(key);
    }
  }
  return value;
}
