import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TableEvidence } from "../src/business-report-table.js";

const hash = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
// A retried stage keeps numbering its sources across attempts.
const markerPattern = /^K[1-9][0-9]{0,7}$/;
const originalPlanSha256 = "5e68966867e0514d6b2e0341e9c3b66cbdcb050ec21290b57e8536bed617dc63";
export type Arm = "control" | "guided";

export function citationPlan(suite: string, base: string, comparisonSha: string, mode: "guided" | "brief" = "guided") {
  const file = mode === "guided" ? "citation-plan.json" : "citation-brief-plan.json";
  const citationPlanSha256 = mode === "guided" ? originalPlanSha256 : "c6897751d6e89a5a01be55491a2152d45026897f74d2a09e0bc85b1847189a58";
  const bytes = readFileSync(new URL("../../../docs/examples/report-pilot-2026-12-17/" + file, import.meta.url));
  assert.equal(hash(bytes), citationPlanSha256);
  const plan = JSON.parse(bytes.toString("utf8"));
  assert.equal(plan.comparisonPlanSha256, comparisonSha);
  if (mode === "brief") assert.equal(plan.priorPlanSha256, originalPlanSha256);
  const input = plan.inputs.find((e: {suite: string}) => e.suite === suite);
  assert.equal(input?.control, hash(base));
  const guided = JSON.parse(base);
  guided.requirements.push(plan.appendRequirement);
  const requests = { control: base, guided: JSON.stringify(guided) };
  assert.equal(input.guided, hash(requests.guided));
  const order: Arm[] = input.order;
  assert.equal(order.length, 6);
  for (let i = 0; i < order.length; i += 2) {
    assert.deepEqual(order.slice(i, i + 2).sort(), ["control", "guided"]);
  }
  return { citationPlanSha256, attempts: order.map((arm, i) => ({
    trial: 1 + Math.trunc(i / 2), arm, position: i + 1, request: requests[arm],
  })) };
}

// Keep only marker diagnostics from the synthetic report. This evaluates the
// extra criterion and cannot override a coordinator rejection or a missing receipt.
export function trialCitations(output: string | undefined, evidence?: TableEvidence) {
  const refs = (list: unknown) => {
    if (!Array.isArray(list) || list.length !== 1) return null;
    const values = list[0]?.sourceRefs;
    return Array.isArray(values) && values.length <= 3
      && values.every(v => typeof v === "string" && markerPattern.test(v)) ? values as string[] : null;
  };
  let report;
  try { report = JSON.parse(output ?? ""); } catch { return { coversValues: false }; }
  const claimRefs = refs(report?.claims), calculationRefs = refs(report?.calculations);
  const coversValues = Boolean(claimRefs && evidence && "values" in evidence
    && new Set(claimRefs).size === claimRefs.length
    && evidence.values.every(cell => claimRefs.some(m => cell.markers.has(m)))
    && claimRefs.every(m => evidence.values.some(cell => cell.markers.has(m))));
  return { claimRefs, calculationRefs, coversValues };
}

export function usage(metrics?: Record<string, unknown>) {
  const count = (key: string) => {
    const value = metrics?.[key];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  return { modelCalls: count("modelCalls"), modelDurationMs: count("modelDurationMs"),
    inputTokens: count("inputTokens"), outputTokens: count("outputTokens"), toolCalls: count("toolCalls") };
}

export interface CitationTrial {
  trial: number;
  position: number;
  arm: Arm;
  inputSha256: string;
  passed: boolean;
  status: string;
  readyBeforeExtraChecks?: boolean;
  citations?: { coversValues: boolean };
  usage?: ReturnType<typeof usage>;
  rules?: { passed: boolean };
  matched?: boolean;
  trajectory?: boolean;
  stop?: string;
  stageAttempt?: number | null;
  profile?: string;
  verifiedSources?: boolean;
  fullEvidence?: boolean;
  windowVerified?: boolean;
  sourceChunks?: Array<{ marker: string; sha256: string }>;
}

export function citationSummary(plan: ReturnType<typeof citationPlan>, trials: CitationTrial[]) {
  assert.equal(trials.length, plan.attempts.length);
  const profiles = new Set<string>();
  const signatures = trials.map((t, i) => {
    const next = plan.attempts[i]!;
    assert.deepEqual([t.position, t.trial, t.arm, t.inputSha256], [next.position, next.trial, next.arm, hash(next.request)]);
    assert.equal(typeof t.passed, "boolean");
    if (t.passed) {
      assert.ok(t.status === "waiting_approval" && t.readyBeforeExtraChecks === true && t.matched === true
        && t.trajectory === true && !t.stop && t.rules?.passed === true && t.citations?.coversValues === true
        && t.usage?.toolCalls === 0, "Incomplete evidence for a successful trial");
    }
    if (t.stageAttempt != null) assert.ok(Number.isSafeInteger(t.stageAttempt) && t.stageAttempt >= 0);
    if (t.profile) profiles.add(t.profile);
    if (t.verifiedSources !== true || t.fullEvidence !== true || t.windowVerified !== true) {
      assert.equal(t.passed, false);
      return undefined;
    }
    assert.match(t.profile ?? "", /^[a-f0-9]{64}$/);
    assert.equal(t.sourceChunks?.length, 3);
    const markers = new Set<string>();
    const keys = t.sourceChunks!.map(chunk => {
      assert.match(chunk.marker, markerPattern);
      markers.add(chunk.marker);
      assert.match(chunk.sha256, /^[a-f0-9]{64}$/);
      return chunk.marker + "=" + chunk.sha256;
    });
    assert.equal(markers.size, 3);
    return keys.join(",");
  });
  assert.ok(profiles.size <= 1, "Different role versions within one series");
  const group = (arm: Arm) => {
    const attempts = trials.filter(t => t.arm === arm);
    const passed = attempts.filter(t => t.passed).length;
    return { passed, total: attempts.length, any: passed > 0, all: passed === attempts.length };
  };
  const pairs = [0, 2, 4].map(i => {
    const a = trials[i]!, b = trials[i+1]!;
    const control = a.arm === "control" ? a : b, guided = b.arm === "guided" ? b : a;
    return { trial: a.trial, sameEvidence: Boolean(signatures[i]) && signatures[i] === signatures[i+1],
      control: control.passed, guided: guided.passed };
  });
  return { control: group("control"), guided: group("guided"), pairs };
}
