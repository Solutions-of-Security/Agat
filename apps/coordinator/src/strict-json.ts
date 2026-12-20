// Upstream receipts can include large arrays unrelated to accounting.
// Inspect only selected accounting objects in the existing key pass,
// without a recursive JSON.parse reviver.
type NumberMode = "unsigned-integer" | {
  child: string;
  details?: ReadonlySet<string>;
  record: (parent:Record<string,unknown>, key:string, value:number, source:string)=>void;
};
const isRecord = (x:unknown): x is Record<string,unknown> => !!x && typeof x==="object" && !Array.isArray(x);

// Parse bounded upstream responses without accepting last-key-wins ambiguity.
// JSON.parse validates the syntax before we inspect the original string tokens.
export function parseStrictJson(body: Uint8Array, numbers?: NumberMode): unknown {
  return parseStrictJsonText(new TextDecoder("utf-8", { fatal: true }).decode(body), numbers);
}

// Already-decoded contract strings may contain lone UTF-16 surrogates.
// Do not re-encode them, which would silently substitute the replacement character.
export function parseStrictJsonText(source: string, numbers?: NumberMode): unknown {
  if (/[\uD800-\uDFFF]/u.test(source)) throw new SyntaxError("Unpaired surrogate in JSON");
  // The native number may have rounded a decimal to an integer or silently
  // underflowed to zero. Financial inputs must use the original integer spelling.
  const value: unknown = numbers === "unsigned-integer" ? JSON.parse(source,
    (_key, number: unknown, context?: {source?: string}) => {
      if (typeof number === "number" && (!Number.isSafeInteger(number) || number < 0 || context?.source !== String(number))) {
        throw new SyntaxError("Expected an unsigned integer");
      }
      return number;
    }) : JSON.parse(source);
  const root = typeof numbers==="object" && isRecord(value) ? value : undefined;
  let nested: Record<string,unknown> | undefined;
  let details: Record<string,unknown> | undefined;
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
      if (!root || typeof numbers!=="object" || objects.length>3) continue;
      if (objects.length===1) {
        const child=root[key];
        nested=key===numbers.child && isRecord(child) ? child : undefined;
        details=undefined;
      } else if (objects.length===2) {
        const child=nested?.[key];
        details=numbers.details?.has(key) && isRecord(child) ? child : undefined;
      }
      const parent=objects.length===1 ? root : objects.length===2 ? nested : details;
      if (!parent) continue;
      const number=parent[key];
      if (typeof number!=="number") continue;
      let from=next+1;
      while (" \r\n\t".includes(source[from] ?? "\0")) from++;
      let end=from;
      while ("-+0123456789.eE".includes(source[end] ?? "\0")) end++;
      numbers.record(parent,key,number,source.slice(from,end));
    }
  }
  return value;
}
