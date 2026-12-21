import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseStrictJsonText } from "../../apps/coordinator/src/strict-json.js";
import { sha } from "./report-comparison-cases.js";

export const contextArms = ["full", "compact", "selected", "both"] as const;
export type ContextArm = typeof contextArms[number];
const root = fileURLToPath(new URL("../../", import.meta.url));
const prepare = `
from dataclasses import asdict
import json, sys
from scripts.lib.worker_context import represent, restore
rows = []
for frame in json.load(sys.stdin):
    full = represent(frame)
    compact = represent(frame, compact=True)
    for variant in (full, compact):
        if restore(variant.text, full.logical_sha256) != frame:
            raise ValueError("Context did not round-trip")
    rows.append([asdict(full), asdict(compact)])
print(json.dumps(rows, ensure_ascii=False))
`;

const questions = [
  ["R01", "available", "свободный остаток", "на складе 82 единицы", [1, 3]],
  ["R02", "total", "стоимость партии", "в партии 14 единиц", [2, 4]],
  ["R03", "balance", "остаток к оплате", "счёт на 125 рублей", [1, 4]],
  ["R04", "received", "общее поступление", "основное поступление 54 единицы", [2, 3]],
  ["R05", "available", "свободный остаток", "на складе 91 единица", [2, 3]],
  ["R06", "total", "стоимость партии", "в партии 16 единиц", [1, 4]],
  ["R07", "balance", "остаток к оплате", "счёт на 119 рублей", [2, 4]],
  ["R08", "received", "общее поступление", "основное поступление 34 единицы", [1, 3]],
] as const;

function frame([ref, , goal, amount, sources]: typeof questions[number], duplicates: boolean) {
  const primary = "Подтверждённое исходное значение по записи " + ref + " — " + amount + ". " +
    "Это одна запись за текущий период. Подтверждения из разных источников относятся к той же записи.";
  const note = "Служебная пометка о проверке формы. Единицы учёта не менялись. Эта пометка не содержит исходного значения.";
  return {
    version: "agat.context.v1", goal: "Рассчитай " + goal + " по записи " + ref + ".",
    constraints: ["Используй данные только этой записи.", "Не суммируй копии одной записи.", "Только одно чтение."],
    evidence: [1, 2, 3, 4].map(n => ({
      id: "K" + n, source: "Выписка " + n,
      text: sources.some(i => i === n)
        ? duplicates || n === sources[0] ? primary : "Вторая проверка записи " + ref + " подтверждает, что " + amount + "."
        : duplicates ? note : note + " Раздел " + n + ".",
    })),
    openWork: ["Получи второй операнд по ref=" + ref + ".", "Выполни расчёт по установленному навыку.",
      "Укажи обе метки источников исходного значения в порядке появления."],
  };
}

type Representation = { text: string; logical_sha256: string; references: number };
export type ContextSlot = Readonly<{
  ref: string; skill: string; trial: number; position: number; arm: ContextArm; seed: number;
  text: string; logicalSha256: string; references: number; onDemand: boolean;
}>;

// A new task mix or ordering requires a new protocol, even if the writer
// and the reader happen to run the same modified schedule generator.
export function verifyContextSchedule(slots: readonly ContextSlot[]) {
  assert.ok(slots.length === 96 && sha(JSON.stringify(slots)) ===
    "79d434f45650a2b3b07d32104480bedbdeeef81c34a2a6ef7c93a85dbb9c984b", "Changed schedule");
}

export function contextSchedule(): ContextSlot[] {
  const frames = questions.map((item, i) => frame(item, i < 4));
  // Only the input data cross this boundary. Both encodings are fixed before
  // the first request and independently compared with the original structure.
  const result = execFileSync("python3", ["-B", "-c", prepare], { cwd: root, encoding: "utf8",
    input: JSON.stringify(frames), maxBuffer: 256 * 1024, timeout: 15_000 });
  const variants = parseStrictJsonText(result, "unsigned-integer") as [Representation, Representation][];
  assert.equal(variants.length, questions.length);
  const plan: ContextSlot[] = [];
  for (let trial = 1; trial <= 3; trial++) {
    questions.forEach(([ref, skill], i) => {
      const [full, compact] = variants[i]!;
      assert.equal(full.text, JSON.stringify(frames[i]));
      assert.equal(full.logical_sha256, sha(full.text));
      assert.equal(compact.logical_sha256, full.logical_sha256);
      assert.equal(full.references, 0);
      assert.equal(compact.references, i < 4 ? 2 : 0);
      // Each arm occurs once per position and follows each other arm once
      // in each block of four questions. Keep the seed fixed within a block of arms.
      // Offset the second group so each skill also sees every position
      // across its six repetitions on two questions.
      const shift = i + trial - 1 + 2 * Math.floor(i / 4);
      [0, 1, 3, 2].forEach((offset, j) => {
        const arm = contextArms[(shift + offset) % 4]!;
        const use = arm === "compact" || arm === "both" ? compact : full;
        plan.push(Object.freeze({ ref, skill, trial, position: j + 1, arm, seed: 100 * trial + i,
          text: use.text, logicalSha256: full.logical_sha256, references: use.references,
          onDemand: arm === "selected" || arm === "both" }));
      });
    });
  }
  verifyContextSchedule(plan);
  return plan;
}

// Independent answer table. Never include it in a prompt or a catalog.
const keys = new Map<string, readonly [string, number, number, string[]]>([
  ["R01", ["ledger__reserved", 13, 69, ["K1", "K3"]]],
  ["R02", ["ledger__rate", 12, 168, ["K2", "K4"]]],
  ["R03", ["ledger__advance", 47, 78, ["K1", "K4"]]],
  ["R04", ["ledger__extra", 14, 68, ["K2", "K3"]]],
  ["R05", ["ledger__reserved", 19, 72, ["K2", "K3"]]],
  ["R06", ["ledger__rate", 15, 240, ["K1", "K4"]]],
  ["R07", ["ledger__advance", 46, 73, ["K2", "K4"]]],
  ["R08", ["ledger__extra", 39, 73, ["K1", "K3"]]],
]);

export function checkContextAnswer(ref: string, tool: string, observation: unknown, answer: string) {
  const key = keys.get(ref);
  assert.ok(key, "Unknown comparison question");
  const [required, value, result, sources] = key;
  if (tool !== required || !isDeepStrictEqual(observation, { ref, value })) return "wrong_read";
  if (Buffer.byteLength(answer) > 4096) return "oversized";
  let actual: unknown;
  try {
    actual = parseStrictJsonText(answer, "unsigned-integer");
  } catch {
    return "invalid_json";
  }
  if (isDeepStrictEqual(actual, { ref, value, result, sources })) return "exact";
  return "inexact";
}
