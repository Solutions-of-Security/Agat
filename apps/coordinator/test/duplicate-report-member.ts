import assert from "node:assert/strict";

// Put the conflicting member first so a permissive last-value-wins parser
// would still see the original, valid report. Keep escape spelling intact.
export function duplicateReportMember(document: string, member: string): string {
  const source = document.trimStart();
  assert.ok(source.startsWith("{"));
  const original = JSON.parse(source);
  const added = JSON.parse(`{${member}}`);
  const keys = Object.keys(added);
  assert.equal(keys.length, 1);
  const key = keys[0]!;
  assert.ok(Object.hasOwn(original, key));
  assert.notDeepEqual(original[key], added[key]);
  const ambiguous = `{${member},${source.slice(1)}`;
  assert.deepEqual(JSON.parse(ambiguous), original);
  return ambiguous;
}
