export function normalizeSearch(value: string) {
  return value.trim().toLocaleLowerCase("ru").replaceAll("ё", "е").replace(/\s+/gu, " ");
}

// Split the query once per list so names and metadata can match in any order.
export function searchTerms(query: string) {
  const normalized = normalizeSearch(query);
  return normalized ? normalized.split(" ") : [];
}

export function matchesSearch(text: string, terms: readonly string[]) {
  if (!terms.length) return true;
  const source = normalizeSearch(text);
  return terms.every((word) => source.includes(word));
}
