import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

type Fields = Record<string, unknown>;

function object(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function shape(value: unknown, keys: string[]): value is Fields {
  return object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

// Match the pinned Python runner's sort_keys=True even for file names like "2" and "10".
// All strings in this manifest are restricted to ASCII before serialization.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (!object(value)) return JSON.stringify(value);
  return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
}

function pathAllowed(path: string, files: Fields): boolean {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,239}$/.test(path)) return false;
  let parent = "";
  for (const segment of path.split("/")) {
    if (!segment || segment.startsWith(".") || (parent && Object.hasOwn(files, parent))) return false;
    parent = parent ? parent + "/" + segment : segment;
  }
  return true;
}

function matchesStrings(value: unknown, expected: string[]): boolean {
  return Array.isArray(value) && value.length === expected.length && value.every((part, index) => part === expected[index]);
}

const limits = {
  maxSnapshotBytes: 4 * 1024 * 1024, maxFileBytes: 128 * 1024, maxPatchBytes: 128 * 1024,
  maxFiles: 128, maxEdits: 8, maxEditCharacters: 65536,
};

export { limits as workspaceLimits, pathAllowed as workspacePathAllowed };

const pathSchema = { type: "string", pattern: "^[A-Za-z0-9_][a-zA-Z0-9_./-]{0,239}$" };
const editsSchema = {
  type: "array", minItems: 1, maxItems: limits.maxEdits, items: {
    type: "object", additionalProperties: false,
    properties: { path: pathSchema, beforeSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
      text: { type: "string", minLength: 1, maxLength: limits.maxEditCharacters } },
    required: ["path", "beforeSha256", "text"],
  },
};

// Deployment readiness is a property of one pinned checkout. The legacy
// runner has no snapshot field and must never complete a versioned trio.
export function workspaceProfileKey(image: string, name: string, schema: Fields) {
  const read = name === "inspect";
  if (!read && name !== "diff" && name !== "verify") return null;
  const { properties, required } = schema;
  if (!shape(schema, ["type", "additionalProperties", "properties", "required"]) || schema.type !== "object"
    || schema.additionalProperties !== false || !object(properties) || !Array.isArray(required)) return null;
  const { baseCommit, snapshotSha256, path, edits } = properties;
  const pinned = Object.hasOwn(properties, "snapshotSha256");
  if (!shape(baseCommit, ["type", "const"]) || baseCommit.type !== "string" || typeof baseCommit.const !== "string"
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit.const)) return null;
  if (pinned && (!shape(snapshotSha256, ["type", "const"]) || snapshotSha256.type !== "string" || !digest(snapshotSha256.const))) return null;
  const expected = ["baseCommit", ...(read ? [] : ["edits", ...(pinned ? ["snapshotSha256"] : [])])];
  if (required.some(key => typeof key !== "string") || !matchesStrings([...required].sort(), expected)
    || !shape(properties, ["baseCommit", read ? "path" : "edits", ...(pinned ? ["snapshotSha256"] : [])])) return null;
  if (read ? !isDeepStrictEqual(path, pathSchema) : !isDeepStrictEqual(edits, editsSchema)) return null;
  return canonical([image, baseCommit.const, snapshotSha256 ?? null]);
}

function validSizes(snapshot: Fields, paths: string[], data: Fields): boolean {
  const { fileBytes, limits: declared } = snapshot;
  if (!shape(declared, Object.keys(limits)) || Object.entries(limits).some(([key, value]) => declared[key] !== value)
    || !shape(fileBytes, paths)) return false;
  let total = 0;
  for (const path of paths) {
    const size = fileBytes[path];
    if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > limits.maxFileBytes) return false;
    total += size;
  }
  return total <= limits.maxSnapshotBytes && typeof data.workspaceBytes === "number" && Number.isInteger(data.workspaceBytes)
    && data.workspaceBytes > 0 && data.workspaceBytes <= limits.maxSnapshotBytes
    && typeof data.patch === "string" && Buffer.byteLength(data.patch) <= limits.maxPatchBytes
    && typeof data.stdout === "string" && Buffer.byteLength(data.stdout) <= 8192
    && typeof data.stderr === "string" && Buffer.byteLength(data.stderr) <= 8192
    && typeof data.invalidUtf8 === "boolean" && (!data.invalidUtf8 || data.stdout === "" || data.stderr === "");
}

// Call after the manifest and each edit's hashes have been checked against the request.
export function matchesEditedSize(data: Fields, edits: ReadonlyArray<{ path: string; text: string }>): boolean {
  const snapshot = data.snapshot;
  if (!object(snapshot) || snapshot.contract !== "agat.git-snapshot.v2") return true;
  const sizes = snapshot.fileBytes as Record<string, number>;
  let total = Object.values(sizes).reduce((sum, size) => sum + size, 0);
  for (const { path, text } of edits) {
    const size = Buffer.byteLength(text);
    if (!Object.hasOwn(sizes, path) || size > limits.maxFileBytes || !text.endsWith("\n") || /[\0\r\uD800-\uDFFF]/u.test(text)
      || Array.from(text).length > limits.maxEditCharacters) return false;
    total += size - sizes[path]!;
  }
  return data.workspaceBytes === total;
}

export function validWorkspaceSnapshot(data: Fields): boolean {
  // Old receipts with neither field keep their old contract. A partial upgrade cannot fall back.
  if (!Object.hasOwn(data, "snapshot") && !Object.hasOwn(data, "snapshotSha256")) return true;
  const { snapshot, snapshotSha256 } = data;
  const sized = object(snapshot) && snapshot.contract === "agat.git-snapshot.v2";
  const keys = ["contract", "repository", "baseCommit", "editable", "files", "runner"];
  if (sized) keys.push("limits", "fileBytes");
  if (!digest(snapshotSha256) || !shape(snapshot, keys)
    || (!sized && snapshot.contract !== "agat.git-snapshot.v1") || snapshot.baseCommit !== data.baseCommit
    || typeof snapshot.repository !== "string" || !/^[a-z][a-z0-9_]{0,13}$/.test(snapshot.repository)
    || snapshot.repository !== data.repository) return false;
  const { files, editable, runner } = snapshot;
  if (!object(files) || !Array.isArray(editable)) return false;
  const paths = Object.keys(files);
  if (!editable.length || editable.length >= paths.length || paths.length > limits.maxFiles ||
    paths.some(path => !pathAllowed(path, files) || !digest(files[path])) ||
    editable.some((path, index) => typeof path !== "string" || !Object.hasOwn(files, path)
      || (index > 0 && path <= editable[index - 1]))) return false;

  const runnerKeys = ["version", "command", "cwd", "environment", "timeoutSeconds", "maxOutputBytes"];
  if (sized) {
    if (!validSizes(snapshot, paths, data)) return false;
    runnerKeys.push("encoding");
  }
  if (!shape(runner, runnerKeys) || (sized && runner.encoding !== "utf-8")
    || runner.version !== (sized ? "agat.python-test.v2" : "agat.python-test.v1") || runner.cwd !== "." || data.cwd !== runner.cwd
    || !shape(runner.environment, ["LANG"]) || runner.environment.LANG !== "C.UTF-8"
    || runner.timeoutSeconds !== 10 || runner.maxOutputBytes !== 8192 || !Array.isArray(runner.command)) return false;
  const test = runner.command[4];
  if (typeof test !== "string" || !test.endsWith(".py") || !Object.hasOwn(files, test) || editable.includes(test)) return false;
  const command = ["/usr/local/bin/python", "-B", "-s", "-S", test];
  if (!matchesStrings(runner.command, command) || !matchesStrings(data.command, command)) return false;

  if (!object(data.changes)) return false;
  const changes = Object.entries(data.changes);
  if (!changes.length || changes.length > limits.maxEdits || changes.some(([path, item]) =>
    !editable.includes(path) || !shape(item, ["beforeSha256", "afterSha256"]) ||
    item.beforeSha256 !== files[path] || !digest(item.afterSha256) || item.afterSha256 === item.beforeSha256)) return false;
  return createHash("sha256").update(canonical(snapshot)).digest("hex") === snapshotSha256;
}
