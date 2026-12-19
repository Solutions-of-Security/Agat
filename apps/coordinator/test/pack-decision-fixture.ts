import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAdminContext } from "../src/auth.js";
import type { AgatStore } from "../src/database.js";
import { decidePackRelease, packDecisions, type ReleaseActor } from "../src/process-pack-decisions.js";
import type { ReleaseAction } from "../src/process-pack-journal.js";
import type { ScenarioPreflightContext } from "../src/scenario-preflight.js";
import { goldenFixture, sampleRun, target } from "./pack-golden-fixture.js";

export function decisionFixture(store: AgatStore, options:NonNullable<Parameters<typeof goldenFixture>[1]> = {},
  context?: ScenarioPreflightContext) {
  const projectId = options.project ?? "default";
  const actor: ReleaseActor = {...localAdminContext(), projectId, projectIds:new Set([projectId])};
  const golden = goldenFixture(store, options);
  const runId = sampleRun(store, golden, {project:projectId,context});
  const candidate = {...target, candidateSha256:store.previewPackRelease(target, projectId, context).candidateSha256!};
  const command = {...golden.command, ...candidate};
  const {preview,goldenSha256} = store.evaluatePackRelease(command, projectId, context);
  assert.ok(preview.outcome?.status === "recorded" && goldenSha256 && preview.policySha256);
  const evidence = {...command, goldenSha256, outcomeSha256:preview.outcome.outcomeSha256};
  const decide = (raw:unknown, user = actor) => decidePackRelease(store, user, raw, context);
  const view = () => packDecisions(store, actor, context);
  const action = (action: ReleaseAction) => ({action, expectedRevision:view().state.revision, requestId:randomUUID(),
    ...(action === "draft" ? {candidate} : action === "verify" ? {evidence} : action === "review" ? {policySha256:preview.policySha256} : {})});
  const advance = (...steps:ReleaseAction[]) => {
    for (const step of steps) decide(action(step));
    return view();
  };
  return {actor, view, golden, runId, candidate, command, preview, evidence, action, decide, advance};
}
