// Build the local SQLite kit from one committed tree. No state, vault,
// working-tree dependencies or model files are copied from the host.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { runtimeDigest } from "./report-local.mjs";
import { constants, copyFileSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const localScripts = ["scripts/report-local.mjs", "scripts/lib/report-control.mjs"];
const notices = ["LICENSE", "NOTICE", "docs/report-kit.md", "docs/licenses/DejaVuSans-LICENSE.txt",
  "docs/licenses/DejaVuSans.txt", "docs/licenses/Tesseract-OCR-models.txt"];
const packages = ["package.json", "package-lock.json", "apps/coordinator/package.json",
  "apps/web/package.json", "apps/temporal-worker/package.json"];
const workerFiles = ["agat_worker", "data_policy", "embedding_http", "embedding_transport",
  "local_decisions", "model_budget", "telemetry", "web_tools"].map(name => "workers/" + name + ".py");
const required = new Set([...notices, ...packages, ...localScripts, ...workerFiles,
  "apps/coordinator/tsconfig.json", "apps/web/tsconfig.json", "apps/web/tsconfig.node.json",
  "apps/web/tsconfig.app.json", "apps/web/vite.config.ts", "apps/web/index.html",
  "apps/web/public/brand/agat-mark.png", "apps/web/public/favicon.svg", "apps/web/public/manifest.webmanifest",
  "apps/web/public/sw.js", "scripts/report-pilot.ts", "scripts/lib/report-pilot-profile.ts",
  "scripts/lib/report-pilot-eval.ts", "apps/coordinator/assets/DejaVuSans.ttf",
  "apps/coordinator/assets/fonts/DejaVuSans-Bold.ttf", "apps/coordinator/assets/fonts/DejaVuSans.ttf",
  "apps/coordinator/assets/ocr/eng.traineddata", "apps/coordinator/assets/ocr/manifest.json",
  "apps/coordinator/assets/ocr/rus.traineddata"]);

export const kitInputs = Object.freeze([...required]);

export function selectFiles(tree) {
  const entries = [];
  const missing = new Set(required);
  for (const entry of tree.split("\0").filter(Boolean)) {
    const separator = entry.indexOf("\t");
    const metadata = entry.slice(0, separator), file = entry.slice(separator + 1);
    if (!file || (!required.has(file) && !/^apps\/(?:coordinator\/src\/.+\.ts|web\/src\/.+\.(?:ts|tsx|css))$/.test(file))) continue;
    const [mode, kind, sha] = metadata.split(" ");
    if (kind !== "blob" || !["100644", "100755"].includes(mode) || !/^[a-f0-9]{40,64}$/.test(sha)
      || !/^[\w./ -]+$/.test(file) || file.split("/").some(s => !s || s.startsWith(".")) || entries.some(e => e.file === file)) {
      throw new Error("Недопустимый файл сборки");
    }
    missing.delete(file);
    entries.push({ file, sha });
  }
  if (missing.size) throw new Error("В коммите отсутствует " + [...missing][0]);
  return entries;
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, maxBuffer: 32 * 1024 * 1024 });
}
const writeJson = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
const readJson = file => JSON.parse(readFileSync(file, "utf8"));

export function checkLinks(dir) {
  const base = realpathSync(dir);
  for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      const link = path.join(entry.parentPath, entry.name);
      if (path.isAbsolute(readlinkSync(link)) || !realpathSync(link).startsWith(base + path.sep)) throw new Error("Внешняя ссылка в комплекте");
    } else if (!entry.isFile() && !entry.isDirectory()) {
      throw new Error("Необычный тип файла в комплекте");
    }
  }
}

export function validateContents(dir) {
  for (const name of ["apps/web/dist/index.html", "apps/coordinator/src/server.js", "scripts/report-pilot.js",
    "apps/coordinator/src/business-report-office-renderer.js",
    "node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node", ...workerFiles]) {
    const item = lstatSync(path.join(dir, name), { throwIfNoEntry: false });
    if (!item?.isFile() || !item.size) throw new Error("Неполный комплект, проверьте " + name);
  }
}

export async function buildKit(file, offline = false) {
  if (process.versions.node.split(".")[0] !== "24" || process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Для сборки требуется macOS arm64 и Node.js 24");
  }
  if (!file?.endsWith(".tar.gz") || existsSync(file)) throw new Error("Укажите новый путь .tar.gz");
  const revision = git("rev-parse", "--verify", "HEAD^{commit}").toString().trim();
  const inputs = selectFiles(git("ls-tree", "-r", "-z", revision).toString());
  const stage = mkdtempSync(path.join(tmpdir(), "agat-build-"));
  const kit = path.join(stage, "agat-report");
  const env = { PATH: process.env.PATH, HOME: stage, COPYFILE_DISABLE: "1",
    npm_config_cache: path.resolve(process.env.npm_config_cache || path.join(homedir(), ".npm")) };
  const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
  const ci = ["ci", "--ignore-scripts", "--no-fund", "--no-audit", ...(offline ? ["--offline"] : [])];
  try {
    for (const {file: name, sha} of inputs) {
      const target = path.join(stage, name);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, git("cat-file", "blob", sha), {flag: "wx"});
    }
    const { name, version, license } = readJson(path.join(stage, "package.json"));
    run(stage, "npm", [...ci, "--include=dev"]);
    run(stage, "npm", ["run", "build", "--workspace", "@agat/web"]);
    const config = readJson(path.join(stage, "apps/coordinator/tsconfig.json"));
    writeJson(path.join(stage, "kit.json"), { compilerOptions: { ...config.compilerOptions,
      rootDir: ".", outDir: "agat-report", sourceMap: false }, include: ["apps/coordinator/src/**/*.ts", "scripts/**/*.ts"] });
    run(stage, process.execPath, ["node_modules/typescript/bin/tsc", "--project", "kit.json"]);

    for (const source of [...packages, ...localScripts, ...workerFiles, ...notices, "apps/coordinator/assets", "apps/web/dist"]) {
      cpSync(path.join(stage, source), path.join(kit, source), {recursive: true});
    }
    // Install using the original workspace manifests. Do not ship the build toolchain.
    run(kit, "npm", [...ci, "--omit=dev", "--workspace", "@agat/coordinator"]);
    writeJson(path.join(kit, "package.json"), { name, version, license, private: true, type: "module",
      scripts: {"report:pilot": "node scripts/report-pilot.js"} });
    const schema = Number(execFileSync(process.execPath, ["--input-type=module", "-e",
      'import {POSTGRES_SCHEMA_VERSION} from "./apps/coordinator/src/database.js"; console.log(POSTGRES_SCHEMA_VERSION)'],
      {cwd: kit, env, encoding: "utf8"}).trim());
    if (!Number.isSafeInteger(schema) || schema < 1) throw new Error("Не удалось определить схему SQLite");
    const info = { profile: "lite", backend: "sqlite", version, revision, schema, runtimeSha256: runtimeDigest(kit), node: process.version,
      platform: process.platform, arch: process.arch,
      lockSha256: createHash("sha256").update(readFileSync(path.join(kit, "package-lock.json"))).digest("hex") };
    writeJson(path.join(kit, "kit.json"), info);
    validateContents(kit);
    checkLinks(kit);
    const archive = path.join(stage, "report.tar.gz");
    run(stage, "tar", ["-czf", archive, "agat-report"]);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    copyFileSync(archive, file, constants.COPYFILE_EXCL);
    return { ...info, sha256: hash.digest("hex") };
  } finally {
    rmSync(stage, {recursive: true, force: true});
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [file, option, ...extra] = process.argv.slice(2);
  try {
    if (extra.length || (option && option !== "--offline")) throw new Error("Ожидается NEW.tar.gz [--offline]");
    console.log(JSON.stringify(await buildKit(file, option === "--offline")));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
