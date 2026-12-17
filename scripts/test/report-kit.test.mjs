import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkLinks, kitInputs, selectFiles, validateContents } from "../build-report-kit.mjs";

const blob = (file, mode = "100644") => mode + " blob " + "3".repeat(40) + "\t" + file + "\0";
const tree = kitInputs.map(file => blob(file)).join("");

test("only committed runtime inputs and licensed assets belong in the local report kit", () => {
  const sources = ["apps/web/src/Name 2.tsx", "apps/coordinator/src/server.ts", "apps/web/src/main.css"];
  const ignored = [".env", "apps/coordinator/src/admin.token", "workers/test_agent.py", "workers/settings.py",
    "apps/web/.env.production", "apps/web/dist/old.js", "apps/web/public/private.csv", "state/agat.db",
    "vault/worker.json", "node_modules/extra/index.js", "docs/example.md", "apps/coordinator/assets/secret.key"];
  assert.deepEqual(selectFiles(tree + [...sources, ...ignored].map(f => blob(f)).join("")).map(e => e.file),
    [...kitInputs, ...sources]);
  assert.throws(() => selectFiles(tree.replace(blob("package-lock.json"), "")), /отсутствует/);
  for (const invalid of [blob("apps/web/src/app.ts", "120000"), blob("apps/web/src/../outside.ts"),
    blob("workers/agat_worker.py"), blob("apps/web/src/.cache/x.ts"), blob("apps/web/src/a\tb.ts")]) {
    assert.throws(() => selectFiles(tree + invalid), /Недопустимый/);
  }
});

test("runtime links must work after moving the extracted directory", t => {
  const parent = mkdtempSync(path.join(tmpdir(), "agat-kit-links-"));
  t.after(() => rmSync(parent, {recursive: true, force: true}));
  const dir = path.join(parent, "kit");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "app"), "");
  symlinkSync("app", path.join(dir, "internal"));
  checkLinks(dir);
  for (const link of ["../", "missing", path.join(dir, "app")]) {
    symlinkSync(link, path.join(dir, "bad"));
    assert.throws(() => checkLinks(dir));
    rmSync(path.join(dir, "bad"));
  }
});

test("invoking the builder through a symlink still runs argument and platform checks", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "agat-kit-entry-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const alias = path.join(dir, "current.mjs");
  symlinkSync(fileURLToPath(new URL("../build-report-kit.mjs", import.meta.url)), alias);
  const run = spawnSync(process.execPath, [alias], {encoding: "utf8"});
  assert.equal(run.status, 1);
  assert.match(run.stderr, /macOS arm64|\.tar\.gz/);
});

test("the built runtime must include code loaded by path and native dependencies", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "agat-kit-contents-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const file of ["apps/web/dist/index.html", "apps/coordinator/src/server.js", "scripts/report-pilot.js",
    "apps/coordinator/src/business-report-office-renderer.js",
    "node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node", ...kitInputs.filter(f => f.startsWith("workers/"))]) {
    const target = path.join(dir, file);
    mkdirSync(path.dirname(target), {recursive: true});
    writeFileSync(target, "");
    assert.throws(() => validateContents(dir), error => error.message.endsWith(file));
    writeFileSync(target, "runtime");
  }
  validateContents(dir);
});
