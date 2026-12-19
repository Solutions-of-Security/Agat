import { citationMarkers } from "./knowledge-attempts.js";

// A deliberately bounded acceptance rubric for the two synthetic documents.
// It does not claim to prove arbitrary natural-language conclusions.
// A diagnostic for the four fixed synthetic calculations, not a general
// expression evaluator. A match here cannot by itself pass the format gate.
const formulaCases = {
  julyAverage: [400, 100, "4"],
  augustAverage: [360, 120, "3"],
  julyReopened: [8, 100, "8", "0.08"],
  augustReopened: [6, 120, "5", "0.05"],
} as const;

function canonicalDecimal(raw: string) {
  const decimal = raw.replace(/[ \t]/g, "").replace(",", ".").replace(/^\+/, "");
  return decimal.includes(".") ? decimal.replace(/0+$/, "").replace(/\.$/, "") : decimal;
}

function formulaStatus(text: string, [numerator, denominator, expected, ratio]: readonly [number, number, string, string?], acceptedFormat: boolean) {
  // Interpolate only the fixed operands above. Match bounded local forms, so
  // digits elsewhere in the report cannot fill in a missing equality.
  const division = new RegExp(String.raw`(?<![\p{L}\d+\-])(?<!\d[.,])${numerator}\s*(?:\/|÷|∕|⁄|:)\s*${denominator}(?!\d|[.,]\d)`, "gu");
  const equation = /^\s*\)?\s*(?:([×*]\s*100)\s*%?\s*)?=\s*/u;
  const answer = /^([+-]?[ \t]*\d+(?:[.,]\d+)?)/u;
  let found = false, correct = false, wrongUnit = false, wrongValue = false, compound = false;
  for (const part of text.matchAll(division)) {
    found = true;
    const tail = text.slice(part.index + part[0].length);
    const result = equation.exec(tail);
    if (!result) continue;
    let rest = tail.slice(result[0].length);
    // Check every explicitly stated alternative. The same equality and
    // conversion apply to all of them, including decimal equivalents.
    for (let number; (number = answer.exec(rest));) {
      const value = canonicalDecimal(number[1]!);
      rest = rest.slice(number[0].length);
      const token = /^\s*([%‰])/.exec(rest) ?? /^[ \t]*([\p{L}]+)/u.exec(rest);
      const unit = token?.[1] && !/^(или|и|а|за|при|для|на|в|что|то|по|из|против)$/.test(token[1]) ? token[1] : undefined;
      if (unit && token) rest = rest.slice(token[0].length);
      // Keep arithmetic distinct from "ч/заявку" and list markers on
      // subsequent lines. Chained equalities are outside the fixed rubric.
      if (/^(?:\s*[=÷∕⁄:×/]|[ \t]*[*+\-])\s*[+\-]?\s*[\d(]/u.test(rest)) {
        compound = true;
        break;
      }
      if (value !== expected && value !== ratio) {
        wrongValue = true;
      } else if (!ratio) {
        if (result[1] || (unit && !/^(ч|час|часа|часов|h|hours?)$/.test(unit))) wrongUnit = true;
        else correct = true;
      } else if (value === expected ? unit === "%" : !result[1] && !unit) {
        correct = true;
      } else {
        wrongUnit = true;
      }
      const next = /^(?:[ \t]*\/[ \t]*заявку)?\s*или\s+/u.exec(rest);
      if (!next) break;
      rest = rest.slice(next[0].length);
    }
  }
  if (correct && (wrongUnit || wrongValue)) return "conflict";
  if (wrongValue) return "wrong_value";
  if (wrongUnit) return "wrong_unit";
  if (compound) return "unsupported_expression";
  if (correct) return acceptedFormat ? "verified" : "other_notation";
  return found ? "no_result" : "not_found";
}

export function reportRubric(text: string) {
  const lines = text.toLowerCase().replace(/[−–—]/g, "-")
    .replace(/\\frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g, "$1/$2")
    .replace(/\\(?:times|cdot)/g, "*").replace(/\\(?:text|mathrm)\{([^{}]+)\}/g, "$1")
    .replace(/[\\$`{}]/g, "").replace(/\*\*/g, "").replace(/[\r\u2028\u2029]/g, "\n").replace(/[^\S\n]+/g, " ");
  const normalized = lines.replace(/\s+/g, " ");
  // The denominators also contain 100 and 120. Do not count them as
  // evidence of a reported request total. Check signs independently so
  // a trailing word like "рост" cannot reverse an explicit minus.
  const totals = normalized.replace(/(?:\/|÷|×|\*)\s*(?:100|120)(?!\d)/gu, " ");
  const counts = /(?<![\d.,])100(?!\d|[.,]\d|\s*%)/.test(totals) && /(?<![\d.,])120(?!\d|[.,]\d|\s*%)/.test(totals);
  const growth = !/-\s*20(?:[.,]0+)?\s*%/.test(normalized) &&
    /(?:\+\s*20\s*%|(?:рост|увелич)[^.!?]{0,45}(?<![\d.,])20\s*%|(?<![\d.,])20\s*%[^.!?]{0,25}(?:рост|увелич))/.test(normalized);
  const decrease = !/\+\s*25(?:[.,]0+)?\s*%/.test(normalized) &&
    /(?:-\s*25\s*%|(?:сни[жз]|уменьш|сокра)[^.!?]{0,65}(?<![\d.,])25\s*%)/.test(normalized);
  const points = !/\+\s*3\s*(?:п\.?\s*п|процентн)/.test(normalized) &&
    /(?:-\s*|(?:сни[жз]|уменьш|сокра)[^.!?]{0,45}(?<![\d.,]))3\s*(?:п\.?\s*п\.?|процентн(?:ых|ого)\s+пункт(?:а|ов))(?!\p{L})/u.test(normalized);
  const criteria = {
    periods: /2026/.test(normalized) && /июл|2026-07/.test(normalized) && /август|2026-08/.test(normalized),
    requests: counts && growth,
    julyAverage: /(?<![\d.,])400\s*\/\s*100\s*=\s*4(?:[.,]0+)?(?![\d.,])/.test(normalized),
    augustAverage: /(?<![\d.,])360\s*\/\s*120\s*=\s*3(?:[.,]0+)?(?![\d.,])/.test(normalized),
    averageChange: decrease,
    julyReopened: /(?<![\d.,])8\s*\/\s*100\s*(?:[×*]\s*100\s*%?\s*)?=\s*(?:8\s*%|0[.,]08(?![\d.,]))/.test(normalized),
    augustReopened: /(?<![\d.,])6\s*\/\s*120\s*(?:[×*]\s*100\s*%?\s*)?=\s*(?:5\s*%|0[.,]05(?![\d.,]))/.test(normalized),
    percentagePoints: points,
    synthetic: /синтетич|учебн/.test(normalized),
    noCausalClaim: /причин[^.!?]{0,100}(?:неизвест|нельзя|невозмож|не\s+(?:установ|определ|доказ|содерж|позвол))|(?:нельзя|невозмож|не\s+(?:позвол|доказ))[^.!?]{0,100}причин/.test(normalized),
    citations: citationMarkers(text).length > 0,
  };
  const formulas: Record<string, ReturnType<typeof formulaStatus>> = {};
  for (const field of Object.keys(formulaCases) as (keyof typeof formulaCases)[]) {
    const operands = formulaCases[field];
    formulas[field] = formulaStatus(lines, operands, criteria[field]);
    if (formulas[field] !== "verified") criteria[field] = false;
  }
  const percentages = [...new Set([...normalized.matchAll(/[+-]?\s*\d{1,4}(?:[.,]\d{1,4})?\s*%/g)]
    .map((match) => match[0].replace(/\s/g, "")))].slice(0, 40);
  return { passed: Object.values(criteria).every(Boolean), criteria, formulas, numericObservations: { percentages } };
}
