import assert from "node:assert/strict";

// Store responses are generic JSON records. Check the fields read by these
// tests before looking up an approval or opening the result on disk.
function checkRecord(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
}

export function checkedRun(value: unknown) {
  checkRecord(value);
  const { input, status, stages } = value;
  assert.ok(typeof input === "string" && typeof status === "string" && Array.isArray(stages));
  return { input, status, stages: stages.map((stage: unknown) => {
    checkRecord(stage);
    const { id, kind, output, input, processNodeId, status } = stage;
    assert.ok(typeof id === "string" && typeof kind === "string" && typeof status === "string");
    assert.ok(output === null || typeof output === "string");
    assert.ok(input === null || typeof input === "string");
    assert.ok(processNodeId === null || typeof processNodeId === "string");
    return { id, kind, output, input, processNodeId, status };
  }) };
}

export function traceArtifacts(value: unknown) {
  checkRecord(value);
  assert.ok(Array.isArray(value.artifacts));
  return value.artifacts.map((artifact: unknown) => {
    checkRecord(artifact);
    const { kind, name, relativePath } = artifact;
    assert.ok(typeof kind === "string" && typeof name === "string" && typeof relativePath === "string");
    return { kind, name, relativePath };
  });
}
