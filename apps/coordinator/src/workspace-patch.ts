import { createHash } from "node:crypto";

import { workspaceLimits, workspacePathAllowed } from "./workspace-snapshot.js";

type Edit = { path: string; text: string; beforeSha256: string };

// The pinned runner uses unified_diff with three lines of context. Both
// sides are nonempty LF-terminated files. It never creates or removes files.
const range = /^@@ -([1-9][0-9]{0,5})(?:,([1-9][0-9]{0,5}))? \+([1-9][0-9]{0,5})(?:,([1-9][0-9]{0,5}))? @@$/;
const invalid = /[\0\r\uD800-\uDFFF]/u;

// Invert each hunk against the approved replacement. Consume lines by
// count, since removed or inserted text can itself look like a file header.
function originalText(lines: string[], cursor: { index: number }, text: string): string | null {
  const after = text.slice(0, -1).split("\n");
  const before: string[] = [];
  let next = 0;
  let hunks = 0;
  while (lines[cursor.index]?.startsWith("@@")) {
    const header = range.exec(lines[cursor.index++]!);
    if (!header || header[2] === "1" || header[4] === "1") return null;
    const oldStart = Number(header[1]) - 1, newStart = Number(header[3]) - 1;
    const oldEnd = oldStart + Number(header[2] ?? 1), newEnd = newStart + Number(header[4] ?? 1);
    const gap = newStart - next;
    if (gap < 0 || (hunks > 0 && !gap) || gap !== oldStart - before.length || newEnd > after.length
      || oldEnd > workspaceLimits.maxFileBytes) return null;
    while (next < newStart) before.push(after[next++]!);

    let changed = false, inserting = false, leading = 0, trailing = 0;
    while (next < newEnd || before.length < oldEnd) {
      const line = lines[cursor.index++];
      if (!line || ![" ", "+", "-"].includes(line[0]!)) return null;
      const content = line.slice(1);
      if (line[0] !== "-" && (next >= newEnd || after[next++] !== content)) return null;
      if (line[0] !== "+") {
        if (before.length >= oldEnd) return null;
        before.push(content);
      }
      if (line[0] === " ") {
        if (!changed) leading++;
        inserting = false;
        // With n=3, a longer unchanged run splits two groups of edits.
        if (++trailing > 6) return null;
      } else {
        // unified_diff emits removals before additions within a replacement.
        if (inserting && line[0] === "-") return null;
        inserting = line[0] === "+";
        changed = true;
        trailing = 0;
      }
    }
    if (!changed || leading > 3 || trailing > 3 || (newStart > 0 && leading !== 3)
      || (newEnd < after.length && trailing !== 3)) return null;
    hunks++;
  }
  if (!hunks) return null;
  while (next < after.length) before.push(after[next++]!);
  return before.join("\n") + "\n";
}

// The caller has checked the snapshot and both edit digests. Verify the
// patch bytes independently of the runner's own hash, without invoking Git.
export function matchesWorkspacePatch(data: Record<string, unknown>, edits: readonly Edit[]): boolean {
  const { patch } = data;
  if (typeof patch !== "string" || !patch.endsWith("\n") || invalid.test(patch)
    || Buffer.byteLength(patch) > workspaceLimits.maxPatchBytes) return false;
  const snapshot = data.snapshot as { fileBytes?: Record<string, number> } | undefined;
  const lines = patch.slice(0, -1).split("\n");
  const cursor = { index: 0 };
  // Default path ordering is ASCII, including numeric file names.
  const byPath = new Map(edits.map(edit => [edit.path, edit]));
  for (const path of [...byPath.keys()].sort()) {
    if (!workspacePathAllowed(path, data.changes as Record<string, unknown>)
      || lines[cursor.index++] !== "--- a/" + path || lines[cursor.index++] !== "+++ b/" + path) return false;
    const { text, beforeSha256 } = byPath.get(path)!;
    if (!text.endsWith("\n") || invalid.test(text) || Buffer.byteLength(text) > workspaceLimits.maxFileBytes) return false;
    const original = originalText(lines, cursor, text);
    if (original === null || original === text || Buffer.byteLength(original) > workspaceLimits.maxFileBytes
      || (snapshot?.fileBytes && snapshot.fileBytes[path] !== Buffer.byteLength(original))
      || createHash("sha256").update(original).digest("hex") !== beforeSha256) return false;
  }
  return cursor.index === lines.length;
}
