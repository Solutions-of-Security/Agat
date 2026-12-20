import { createHash } from "node:crypto";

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

function matchesCommand(value: unknown, expected: string[]): boolean {
  return Array.isArray(value) && value.length === expected.length && value.every((part, index) => part === expected[index]);
}

export function validWorkspaceSnapshot(data: Fields): boolean {
  // Old receipts with neither field keep their old contract. A partial upgrade cannot fall back.
  if (!Object.hasOwn(data, "snapshot") && !Object.hasOwn(data, "snapshotSha256")) return true;
  const { snapshot, snapshotSha256 } = data;
  if (!digest(snapshotSha256) || !shape(snapshot, ["contract", "repository", "baseCommit", "editable", "files", "runner"])
    || snapshot.contract !== "agat.git-snapshot.v1" || snapshot.baseCommit !== data.baseCommit
    || typeof snapshot.repository !== "string" || !/^[a-z][a-z0-9_]{0,13}$/.test(snapshot.repository)
    || snapshot.repository !== data.repository) return false;
  const { files, editable, runner } = snapshot;
  if (!object(files) || !Array.isArray(editable)) return false;
  const paths = Object.keys(files);
  if (!editable.length || editable.length >= paths.length || paths.length > 128 ||
    paths.some(path => !pathAllowed(path, files) || !digest(files[path])) ||
    editable.some((path, index) => typeof path !== "string" || !Object.hasOwn(files, path)
      || (index > 0 && path <= editable[index - 1]))) return false;

  if (!shape(runner, ["version", "command", "cwd", "environment", "timeoutSeconds", "maxOutputBytes"])
    || runner.version !== "agat.python-test.v1" || runner.cwd !== "." || data.cwd !== runner.cwd
    || !shape(runner.environment, ["LANG"]) || runner.environment.LANG !== "C.UTF-8"
    || runner.timeoutSeconds !== 10 || runner.maxOutputBytes !== 8192 || !Array.isArray(runner.command)) return false;
  const test = runner.command[4];
  if (typeof test !== "string" || !test.endsWith(".py") || !Object.hasOwn(files, test) || editable.includes(test)) return false;
  const command = ["/usr/local/bin/python", "-B", "-s", "-S", test];
  if (!matchesCommand(runner.command, command) || !matchesCommand(data.command, command)) return false;

  if (!object(data.changes)) return false;
  const changes = Object.entries(data.changes);
  if (!changes.length || changes.length > 8 || changes.some(([path, item]) =>
    !editable.includes(path) || !shape(item, ["beforeSha256", "afterSha256"]) ||
    item.beforeSha256 !== files[path] || !digest(item.afterSha256) || item.afterSha256 === item.beforeSha256)) return false;
  return createHash("sha256").update(canonical(snapshot)).digest("hex") === snapshotSha256;
}
