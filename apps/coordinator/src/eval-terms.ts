type TermCheck = {
  kind: "required_term" | "forbidden_term";
  term: string;
  pass: boolean;
};

function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ru").replace(/\s+/g, " ").trim();
}

function assessNormalized(output: string, required: readonly string[], forbidden: readonly string[]) {
  const deterministicDetails: TermCheck[] = [];
  required.forEach(term => {
    deterministicDetails.push({kind: "required_term", term, pass: output.includes(normalize(term))});
  });
  forbidden.forEach(term => {
    deterministicDetails.push({kind: "forbidden_term", term, pass: !output.includes(normalize(term))});
  });
  const passed = deterministicDetails.filter(check => check.pass).length;
  const deterministicScore = deterministicDetails.length
    ? Math.round(passed / deterministicDetails.length * 10_000) / 100
    : null;
  return {deterministicScore, deterministicDetails};
}

export function assessEvalTerms(output: string, required: readonly string[], forbidden: readonly string[]) {
  return assessNormalized(normalize(output), required, forbidden);
}

function validTerms(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(term => typeof term === "string" && normalize(term).length > 0);
}

// Release checks read persisted JSON independently of the score cache.
export function matchesEvalTermScore(output: string, required: unknown, forbidden: unknown, score: unknown): boolean {
  if (!validTerms(required) || !validTerms(forbidden) || typeof score !== "number") return false;
  const normalized = normalize(output);
  return normalized.length > 0 && assessNormalized(normalized, required, forbidden).deterministicScore === score;
}
