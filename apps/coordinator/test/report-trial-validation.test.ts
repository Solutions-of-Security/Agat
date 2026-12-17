import assert from "node:assert/strict";
import test from "node:test";
import { validateBusinessReportOutput } from "../src/business-contracts.js";
import { trialValidation } from "./report-trial-validation.js";

const invalid = validateBusinessReportOutput("", {sourceMarkers: new Set(), artifactSha256: () => null});
const receipt = { type: "business.output.validated", stageId: "review", data: invalid };
const failed = { type: "stage.failed", stageId: "review", data: { contextLimit: "model_output" } };

test("no output or receipt cannot be counted as a validated refusal or invalid JSON", () => {
  assert.deepEqual(trialValidation([failed], "review", invalid),
    { matched: false, codes: [], noReceipt: true, contextLimit: "model_output" });
  for (const limit of [undefined, "not a limit", "a2a_input"]) {
    assert.deepEqual(trialValidation([{...failed, data: {contextLimit: limit}}], "review", invalid),
      { matched: false, codes: [], noReceipt: true });
  }
  assert.deepEqual(trialValidation([receipt, failed], "other", invalid), { matched: false, codes: [], noReceipt: true });
  assert.deepEqual(trialValidation([receipt, failed], undefined, invalid), { matched: false, codes: [], noReceipt: true });
});

test("a genuine receipt retains the invalid JSON result and must match exactly once", () => {
  const result = trialValidation([receipt], "review", invalid);
  assert.equal(result.matched, true);
  assert.deepEqual(result.codes, ["invalid_json"]);
  assert.ok(!("noReceipt" in result));
  assert.equal(trialValidation([receipt, receipt], "review", invalid).matched, false);
  for (const data of [
    {...invalid, outputSha256: "changed"}, {...invalid, schemaSha256: "changed"},
    {...invalid, contract: undefined}, {...invalid, factualClaims: undefined},
  ]) {
    assert.equal(trialValidation([{...receipt, data}], "review", invalid).matched, false);
  }
});
