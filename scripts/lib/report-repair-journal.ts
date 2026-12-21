import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync,
  realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha } from "./report-comparison-cases.js";
import { repairCases } from "./report-repair-case.js";
import { repairLimits } from "./report-repair-trial.js";
import { studyLogMaxBytes } from "./report-study-log.js";
import { digest } from "./report-trial-checks.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const journalLimit = 32 * 1024 * 1024;

export function privatePath(name: string) {
  assert.ok(typeof name === "string" && /^[a-z][a-z0-9_-]{0,79}\.jsonl$/.test(name), "Expected a local JSONL filename");
  const docs = join(root, "docs");
  assert.ok(realpathSync(docs) === docs, "Expected the project docs directory");
  const dir = join(docs, "private");
  mkdirSync(dir, { mode: 0o700, recursive: true });
  assert.ok(realpathSync(dir) === dir, "Expected a private directory in docs");
  return join(dir, name);
}

export function readRecording(name: string, expected: string, maxBytes: number) {
  assert.ok(digest(expected) && maxBytes > 0 && maxBytes <= journalLimit, "Invalid recording limits");
  const file = openSync(privatePath(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    assert.ok(info.isFile() && info.size > 0 && info.size <= maxBytes, "Missing or oversized recording");
    const bytes = Buffer.alloc(info.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(file, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    const raw = bytes.subarray(0, used);
    assert.ok(used === info.size && sha(raw) === expected, "Unexpected recording");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } finally {
    closeSync(file);
  }
}

export function sourceCases(name: string, sourceHash: string, codeHash: string) {
  assert.ok(digest(codeHash), "Supply an independent study code digest");
  return repairCases(readRecording(name, sourceHash, studyLogMaxBytes), codeHash, sourceHash);
}

export function newJournal(name: string) {
  const file = openSync(privatePath(name), "wx", 0o600);
  const hash = createHash("sha256");
  let bytes = 0;
  let closed = false;
  function append(value: object) {
    assert.ok(!closed, "Journal is closed");
    const line = Buffer.from(JSON.stringify(value) + "\n");
    // A JSON control byte can need six ASCII bytes. Reserve the entire reply
    // plus metadata, a position and a footer before contacting the model.
    const reserve = "event" in value && value.event === "dispatch" ? 6 * repairLimits.replyBytes + 4096 : 0;
    assert.ok(bytes + line.length + reserve <= journalLimit, "Journal size limit reached");
    writeFileSync(file, line);
    fsyncSync(file);
    hash.update(line);
    bytes += line.length;
  }
  return {
    append,
    verify() {
      const expected = hash.copy().digest("hex");
      readRecording(name, expected, journalLimit);
      return expected;
    },
    close() {
      if (!closed) {
        closed = true;
        closeSync(file);
      }
    },
  };
}
