import assert from "node:assert/strict";
import { parseStrictJsonText } from "../../apps/coordinator/src/strict-json.js";

export function eventRow(line: string | undefined, maxLength: number) {
  assert.ok(line && line.length <= maxLength, "Missing or oversized event");
  let value: unknown;
  try {
    value = parseStrictJsonText(line, "round-trip");
  } catch {
    throw new Error("Invalid recording JSON");
  }
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value) &&
    JSON.stringify(value) === line, "Noncanonical recording");
  return value as Record<string, unknown>;
}

export function expectRow(actual: object, expected: object) {
  // Compare the exact fields and field order produced by the writer. Never
  // attach the recorded text to a diagnostic.
  assert.ok(JSON.stringify(actual) === JSON.stringify(expected), "Unexpected event or content");
}

export function environment({ node, platform, arch }: Record<string, unknown>) {
  assert.ok(typeof node === "string" && /^v[1-9]\d{0,2}\.\d{1,4}\.\d{1,4}$/.test(node), "Invalid Node version");
  const [major, minor] = node.slice(1).split(".").map(Number);
  assert.ok(major! > 22 || major === 22 && minor! >= 13, "Unsupported Node version");
  assert.ok(typeof platform === "string" && /^[a-z0-9_]{1,24}$/.test(platform) &&
    typeof arch === "string" && /^[a-z0-9_]{1,24}$/.test(arch), "Invalid runtime labels");
  return { node, platform, arch };
}
