// Diagnostic entry point runs with built-in Node modules only, even when
// a runtime dependency is missing. Never send a document or a credential.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const kitDir = fileURLToPath(new URL("../", import.meta.url));
const loopback = "127.0.0.1";
const expected = [
  {name: "qwen3:8b", family: "qwen3", capabilities: ["completion", "tools"]},
  {name: "embeddinggemma:latest", family: "gemma3", capabilities: ["embedding"]},
];

export function localOptions(args) {
  let state = "state";
  if (args.at(-2) === "--state") {
    state = args.at(-1);
    args = args.slice(0, -2);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(state) || state.toLowerCase() === "vault") throw new Error("Недопустимое имя каталога состояния");
  }
  const [root, port = "8797", ollama = "11434"] = args;
  if (!root?.trim() || args.length > 3 || [port, ollama].some(x => !/^[1-9]\d{3,4}$/.test(x)
      || Number(x) < 1024 || Number(x) > 65535) || port === ollama) {
    throw new Error("Укажите каталог профиля и два разных порта от 1024 до 65535");
  }
  return {root: path.resolve(root), port: Number(port), ollama: Number(ollama), state};
}

function localJson(port, route, body) {
  const data = body ? JSON.stringify(body) : undefined;
  return new Promise((resolve, reject) => {
    const req = request({
      host: loopback, port, path: "/api/" + route, method: data ? "POST" : "GET", agent: false,
      signal: AbortSignal.timeout(5000),
      headers: data ? {"Content-Type": "application/json", "Content-Length": Buffer.byteLength(data)} : {},
    }, res => {
      res.on("error", reject);
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new Error("unexpected status"));
        return;
      }
      const chunks = [];
      let bytes = 0;
      res.on("data", part => {
        bytes += part.length;
        if (bytes > 2_000_000) return res.destroy(new Error("response limit"));
        chunks.push(part);
      });
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

export async function checkOllama(port, issue) {
  const info = {port, version: null, offline: false, models: []};
  try {
    const version = (await localJson(port, "version"))?.version;
    if (typeof version !== "string" || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version)) throw new Error();
    info.version = version;
  } catch {
    issue("ollama_unavailable", "Запустите локальную Ollama и проверьте её порт.");
    return info;
  }
  try { info.offline = (await localJson(port, "status"))?.cloud?.disabled === true; } catch { /* unavailable */ }
  if (!info.offline) {
    issue("cloud_unconfirmed", "Отключите облако в Ollama и перезапустите её. Нужен ответ /api/status с cloud.disabled=true.");
    return info;
  }
  let models;
  try { models = (await localJson(port, "tags"))?.models; } catch { /* unavailable */ }
  if (!Array.isArray(models)) {
    issue("inventory_unavailable", "Проверьте список локальных моделей в Ollama.");
    return info;
  }
  for (const {name, family, capabilities} of expected) {
    const found = models.filter(m => m?.name === name);
    const model = found[0];
    if (found.length !== 1 || typeof model.digest !== "string" || !/^[a-f0-9]{64}$/.test(model.digest)
        || model.remote_model || model.remote_host || (model.model && model.model !== name)) {
      issue("local_model_required", "Проверьте наличие одной локальной модели " + name + " и её контрольной суммы.");
      continue;
    }
    let details;
    try { details = await localJson(port, "show", {model: name}); } catch { /* unavailable */ }
    if (details?.remote_host || details?.remote_model || details?.details?.family !== family
        || !Array.isArray(details?.capabilities)
        || !capabilities.every(c => details.capabilities.includes(c))) {
      issue("capabilities_unconfirmed", "Проверьте локальный профиль " + name + " и поддержку " + capabilities.join(", ") + ".");
      continue;
    }
    info.models.push({name, digest: model.digest});
  }
  return info;
}

function plain(file, directory = false) {
  const stat = lstatSync(file);
  if (!(directory ? stat.isDirectory() : stat.isFile()) || (!directory && !stat.size)) throw new Error();
  return stat;
}

function privateItem(file, directory = false) {
  const stat = plain(file, directory);
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error();
  return stat;
}

function registrationMatches(file, db) {
  if (!lstatSync(file, {throwIfNoEntry: false})) {
    return !db.prepare("SELECT 1 FROM nodes WHERE name='report-pilot'").get();
  }
  try {
    if (privateItem(file).size > 8192) return false;
    const record = JSON.parse(readFileSync(file, "utf8"));
    if (!record || typeof record.id !== "string" || !record.id || typeof record.token !== "string"
        || !record.token || record.attestationExpiresAt != null) return false;
    const digest = createHash("sha256").update(record.token).digest("hex");
    return Boolean(db.prepare(`SELECT 1 FROM nodes WHERE id=? AND name='report-pilot'
      AND token_hash=? AND credential_state='active' AND revoked_at IS NULL`).get(record.id, digest));
  } catch { return false; }
}

export async function checkData(root, schema, issue, stateName = "state", reserved = false) {
  try {
    const parent = realpathSync(path.dirname(root));
    const target = path.join(parent, path.basename(root));
    const relative = path.relative(realpathSync(kitDir), target);
    if (!relative || !relative.startsWith(".." + path.sep) || relative === "..") throw new Error();
    const {DatabaseSync} = await import("node:sqlite");
    if (!lstatSync(root, {throwIfNoEntry: false})) {
      if (stateName !== "state") throw new Error();
      accessSync(parent, constants.W_OK | constants.X_OK);
      return {mode: "new"};
    }
    privateItem(root, true);
    const state = path.join(root, stateName), vault = path.join(root, "vault");
    for (const dir of [state, vault, path.join(state, "artifacts")]) {
      privateItem(dir, true);
      accessSync(dir, constants.W_OK | constants.X_OK);
    }
    for (const name of ["credentials.key", "participant.key", "enrollment.token"]) {
      const file = path.join(vault, name);
      if (privateItem(file).size > 128 || !/^[a-f0-9]{64}$/.test(readFileSync(file, "utf8").trim())) throw new Error();
    }
    const admin = path.join(vault, "admin.token");
    if (lstatSync(admin, {throwIfNoEntry: false})) privateItem(admin);
    if (lstatSync(path.join(state, "snapshot.json"), {throwIfNoEntry: false})) {
      issue("backup_selected", "Нужна восстановленная рабочая копия. Не запускайте координатор на резервном снимке.");
      return {mode: "unknown"};
    }
    const locks = [path.join(state, ".coordinator.lock"), path.join(vault, ".coordinator.lock"), path.join(vault, ".worker.lock")];
    for (const lock of reserved ? locks : locks.flatMap(file => [file, file + ".launch"])) {
      const status = lstatSync(lock, {throwIfNoEntry: false});
      if (!status) continue;
      if (!status.isFile() || status.nlink !== 1 || status.size !== 0) throw new Error();
      const reader = new DatabaseSync(lock, {readOnly: true});
      try { reader.prepare("PRAGMA schema_version").get(); }
      catch {
        issue("profile_busy", "Проверьте, что остановлены обе службы профиля. Смена порта не освобождает базу.");
        return {mode: "existing"};
      } finally { reader.close(); }
    }
    const file = path.join(state, "agat.db");
    privateItem(file);
    for (const suffix of ["-shm", "-wal", "-journal"]) {
      const sidecar = lstatSync(file + suffix, {throwIfNoEntry: false});
      if (sidecar && !sidecar.isFile()) throw new Error();
    }
    accessSync(file, constants.R_OK | constants.W_OK);
    const db = new DatabaseSync(file, {readOnly: true});
    try {
      const actual = db.prepare("PRAGMA user_version").get().user_version;
      if (actual !== schema) {
        issue("schema_mismatch", "Остановите службы. Проверьте версию базы и обновите отдельную копию по инструкции.");
      } else if (db.prepare("SELECT version FROM local_identity_schema WHERE id=1").get()?.version !== 1) {
        issue("identity_schema", "Версия локальных учётных записей несовместима с этим комплектом.");
      } else {
        if (!db.prepare("SELECT 1 FROM local_principals WHERE disabled=0 AND kind='user' LIMIT 1").get()) {
          issue("no_local_user", "Проверьте локальные учётные записи владельца.");
        }
        if (!registrationMatches(path.join(vault, "worker.json"), db)) {
          issue("worker_registration", "Проверьте регистрацию воркера и соответствие vault восстановленной базе.");
        }
      }
      return {mode: "existing", schema: actual};
    } finally { db.close(); }
  } catch {
    issue("data_unavailable", "Нужен новый каталог вне комплекта или доступный владельцу профиль с state и vault. Проверьте права и файлы.");
    return {mode: "unknown"};
  }
}

export async function checkPort(port) {
  return new Promise(resolve => {
    const socket = createServer(s => s.destroy());
    socket.once("error", () => resolve(false));
    socket.listen(port, loopback, () => socket.close(() => resolve(true)));
  });
}

// Hash the runnable tree in a stable order without following links. The
// transfer checksum of the entire archive must still be verified separately.
export function runtimeDigest(dir) {
  const hash = createHash("sha256");
  function visit(file) {
    const full = path.join(dir, file);
    const info = lstatSync(full);
    if (info.isDirectory()) {
      for (const name of readdirSync(full).sort()) {
        if (name !== ".DS_Store" && name !== "__pycache__") visit(path.join(file, name));
      }
      return;
    }
    if (info.isSymbolicLink()) {
      hash.update(JSON.stringify([file, "link", readlinkSync(full)]) + "\n");
    } else if (info.isFile()) {
      hash.update(JSON.stringify([file, "file", createHash("sha256").update(readFileSync(full)).digest("hex")]) + "\n");
    } else throw new Error();
  }
  for (const name of ["apps", "node_modules", "scripts", "workers", "package.json"]) visit(name);
  return hash.digest("hex");
}

export function checkKit(dir) {
  plain(path.join(dir, "kit.json"));
  plain(path.join(dir, "package-lock.json"));
  const meta = JSON.parse(readFileSync(path.join(dir, "kit.json"), "utf8"));
  if (meta.profile !== "lite" || meta.backend !== "sqlite" || meta.arch !== process.arch || meta.platform !== process.platform
      || meta.runtimeSha256 !== runtimeDigest(dir)
      || !Number.isSafeInteger(meta.schema) || meta.schema < 1 || !/^[a-f0-9]{40}$/.test(meta.revision)
      || !/^\d+\.\d+\.\d+$/.test(meta.version)
      || createHash("sha256").update(readFileSync(path.join(dir, "package-lock.json"))).digest("hex") !== meta.lockSha256) {
    throw new Error();
  }
  for (const file of ["apps/web/dist/index.html", "apps/coordinator/src/server.js", "scripts/report-pilot.js",
    "apps/coordinator/src/business-report-office-renderer.js",
    "workers/agat_worker.py", "node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node"]) plain(path.join(dir, file));
  const html = readFileSync(path.join(dir, "apps/web/dist/index.html"), "utf8");
  const main = html.match(/src="\/(assets\/[A-Za-z0-9_.-]+\.js)"/)?.[1];
  if (!main) throw new Error();
  plain(path.join(dir, "apps/web/dist", main));
  return {version: meta.version, revision: meta.revision, schema: meta.schema};
}

export async function diagnose({root, port, ollama, state}) {
  const blockers = [];
  const issue = (code, action) => blockers.push({code, action});
  if (process.platform !== "darwin" || process.arch !== "arm64" || process.versions.node.split(".")[0] !== "24") {
    issue("unsupported_runtime", "Для этого комплекта нужны macOS arm64 и Node.js 24.");
  }
  let kit;
  try { kit = checkKit(kitDir); } catch {
    issue("kit_incomplete", "Проверьте SHA-256 архива и распакуйте подходящий комплект заново в новый каталог.");
  }
  const py = spawnSync("python3", ["-IBS", "-c", "import sys,ssl,sqlite3;print('.'.join(map(str,sys.version_info[:3])))"],
    {encoding: "utf8", timeout: 5000, env: {PATH: process.env.PATH}});
  const python = py.status === 0 && /^3\.\d+\.\d+$/.test(py.stdout.trim()) ? py.stdout.trim() : null;
  if (!python || Number(python.split(".")[1]) < 10) issue("python_missing", "Установите Python 3.10+ с поддержкой SSL и SQLite и проверьте python3.");
  const data = kit ? await checkData(root, kit.schema, issue, state) : {mode: "unknown"};
  if (!await checkPort(port)) issue("port_unavailable", "Порт Агата занят или недоступен. Выберите другой.");
  const models = await checkOllama(ollama, issue);
  return {kit, node: process.version, python, platform: process.platform, arch: process.arch,
    port, data, ollama: models, canInitialize: !blockers.length && data.mode === "new",
    canStart: !blockers.length && data.mode === "existing", blockers};
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.umask(0o077);
  const [command, ...args] = process.argv.slice(2);
  const publish = item => console.log(JSON.stringify(item));
  const owner = command === "new" ? args.splice(1, 1)[0] : undefined;
  let options;
  try {
    if (!["check", "start", "new"].includes(command) || (command === "new" && !owner?.trim())) throw new Error();
    options = localOptions(args);
  } catch {
    console.error("node scripts/report-local.mjs check|start DIR [PORT [OLLAMA_PORT]] [--state NAME]");
    console.error("node scripts/report-local.mjs new DIR USER [PORT [OLLAMA_PORT]]");
    process.exitCode = 1;
  }
  if (options) {
    try {
      const result = await diagnose(options);
      if (command === "check" || result.blockers.length) {
        console.log(JSON.stringify(result, null, 2));
        if (result.blockers.length) process.exitCode = 2;
      } else if (owner ? !result.canInitialize : !result.canStart) {
        publish({event: "blocked", code: "profile_mode",
          message: owner ? "Профиль существует. Используйте start." : "Профиль отсутствует. Для создания используйте new."});
        process.exitCode = 2;
      } else {
        const {runLocal} = await import("./lib/report-control.mjs");
        const code = await runLocal(options, owner, publish, result.kit.schema, checkData);
        if (code === "stopped") publish({event: "stopped", message: "Службы остановлены."});
        else {
          publish({event: "failed", code, message: code === "profile_busy" ? "Профиль занят. Проверьте запущенные службы."
            : code === "init_failed" ? "Проверьте имя владельца и права на каталог."
              : "Проверьте локальные службы и выполните check перед повторным запуском."});
          process.exitCode = 3;
        }
      }
    } catch {
      publish({event: "failed", code: "local_launch", message: "Проверьте комплект, права и состояние служб."});
      process.exitCode = 3;
    }
  }
}
