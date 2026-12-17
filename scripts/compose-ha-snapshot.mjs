import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const image = "postgres:17.6-alpine";
const format = "agat-compose-postgresql.v1";
const volumeKey = "agat-postgres-data";
const data = "/var/lib/postgresql/data";
const id = /^sha256:[0-9a-f]{64}$/;
const projectName = /^[a-z0-9][a-z0-9_-]{0,90}$/;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function localEndpoint(run, env) {
  const host = env.DOCKER_CONTEXT || !env.DOCKER_HOST
    ? run(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]) : env.DOCKER_HOST;
  check(/^unix:\/\/\/[^\r\n]+$/.test(host), "Нужен локальный сокет Docker");
  return host;
}

function docker(args, { input = "ignore", output = "pipe", host } = {}) {
  const env = { ...process.env };
  if (host) {
    delete env.DOCKER_CONTEXT;
    delete env.DOCKER_HOST;
  }
  const result = spawnSync("docker", host ? ["--host", host, ...args] : args,
    { env, stdio: [input, output, "pipe"], encoding: "utf8" });
  // Diagnostics and inspect results can contain sensitive configuration.
  check(result.status === 0, "Ошибка Docker при операции " + args[0] + ". Проверьте состояние проекта.");
  return result.stdout?.trim();
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function archiveHash(fd) {
  const hash = createHash("sha256"), block = Buffer.alloc(1024 * 1024);
  // Positional reads leave the descriptor at the start for docker run -i.
  for (let pos = 0; ; ) {
    const size = readSync(fd, block, 0, block.length, pos);
    if (!size) return hash.digest("hex");
    hash.update(block.subarray(0, size));
    pos += size;
  }
}

function regularFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd);
  throw new Error("Нужен обычный файл копии");
}

function localImage(run) {
  const digest = run(["image", "inspect", "--format", "{{.Id}}", image]);
  check(id.test(digest), "Отсутствует локальный образ " + image);
  return digest;
}

function volumeInfo(run, name, project, marker) {
  const [info] = JSON.parse(run(["volume", "inspect", name]));
  check(info.Name === name && info.Driver === "local" && !Object.keys(info.Options ?? {}).length
    && info.Labels?.["com.docker.compose.project"] === project
    && info.Labels["com.docker.compose.volume"] === volumeKey
    && (!marker || info.Labels["agat.restore"] === marker), "Не подтверждён локальный том Compose");
  check(!run(["ps", "-q", "--filter", "volume=" + name]), "Том используется работающим контейнером");
}

function stopped(run, project, service) {
  const cid = run(["ps", "-aq", "--filter", "label=com.docker.compose.project=" + project,
    "--filter", "label=com.docker.compose.service=" + service]);
  check(/^[0-9a-f]{12,64}$/.test(cid), "Нужен один остановленный контейнер " + service);
  const [item] = JSON.parse(run(["container", "inspect", cid]));
  check(item.State.Status === "exited" && id.test(item.Image), "Остановите " + service);
  return item;
}

function sourceState(run, project) {
  check(projectName.test(project), "Укажите имя проекта Compose");
  check(!run(["ps", "-q", "--filter", "label=com.docker.compose.project=" + project]),
    "Сначала остановите все сервисы проекта");
  const pg = stopped(run, project, "postgres"), app = stopped(run, project, "coordinator");
  const env = Object.fromEntries(app.Config.Env.map(line => {
    const i = line.indexOf("=");
    return [line.slice(0, i), line.slice(i + 1)];
  }));
  check(env.AGAT_STATE_STORE_DRIVER === "postgresql"
    && (env.AGAT_ARTIFACT_STORE_DRIVER ?? "postgresql") === "postgresql",
    "Поддерживается только локальный PostgreSQL с артефактами в базе");
  for (const [key, user] of [["AGAT_POSTGRES_URL", "agat_system"], ["AGAT_POSTGRES_TENANT_URL", "agat_tenant"]]) {
    const url = URL.parse(env[key]);
    check(url && ["postgres:", "postgresql:"].includes(url.protocol) && url.username === user && url.hostname === "postgres"
      && (!url.port || url.port === "5432") && url.pathname === "/agat" && !url.search && !url.hash,
      "Требуется локальный профиль PostgreSQL из docker-compose.yml");
  }
  const name = project + "_" + volumeKey;
  check(pg.Image === localImage(run) && pg.Config.Env.includes("PGDATA=" + data + "/pgdata")
    && pg.Mounts.some(m => m.Type === "volume" && m.Name === name && m.Destination === data)
    && !pg.Mounts.some(m => m.Destination.startsWith(data + "/")),
    "Образ или том PostgreSQL не совпадает с Compose");
  volumeInfo(run, name, project);
  return { name, databaseImage: pg.Image, coordinatorImage: app.Image,
    stopped: [pg.Id, pg.State.FinishedAt, app.Id, app.State.FinishedAt] };
}

// The Compose profile has no external tablespaces or separate WAL mount.
// An offline primary is required. Recovery and standby data are out of scope.
const validData = `
  test -d pgdata && test ! -L pgdata
  test "$(cat pgdata/PG_VERSION)" = 17
  test ! -e pgdata/postmaster.pid
  test ! -e pgdata/standby.signal
  test ! -e pgdata/recovery.signal
  test -z "$(find pgdata ! -type d ! -type f -print -quit)"
  LC_ALL=C pg_controldata pgdata | grep -Eq '^Database cluster state:[[:space:]]+shut down$'
`;

function helper(imageId, name, readonly) {
  return ["run", "--rm", "--pull=never", "--network=none", "--read-only", "--security-opt=no-new-privileges",
    "--mount", "type=volume,src=" + name + ",dst=" + data + ",volume-nocopy" + (readonly ? ",readonly" : ""),
    ...(readonly ? [] : ["-i"]), "--entrypoint", "sh", imageId, "-ec"];
}

function save(run, project, dir) {
  const before = sourceState(run, project);
  mkdirSync(dir, { mode: 0o700 });
  const output = openSync(join(dir, "postgres.tar"), "wx+", 0o600);
  let manifest;
  try {
    run([...helper(before.databaseImage, before.name, true), `
      cd ${data}
      ${validData}
      tar -cf - pgdata
      ${validData}
    `], { output });
    fsyncSync(output);
    const size = fstatSync(output).size;
    check(size > 0 && size % 512 === 0, "Неполный архив PostgreSQL");
    const hash = archiveHash(output);
    const source = run([...helper(before.databaseImage, before.name, true), `
      set -o pipefail
      cd ${data}
      ${validData}
      tar -cf - pgdata | sha256sum
    `]);
    check(source.split(/\s+/)[0] === hash, "Архив не совпал с контрольным чтением исходного тома");
    check(JSON.stringify(before) === JSON.stringify(sourceState(run, project)),
      "Состояние контейнеров изменилось при резервировании");
    manifest = { format, project, databaseImage: before.databaseImage, coordinatorImage: before.coordinatorImage,
      created: new Date().toISOString(), size, sha256: hash };
  } finally {
    closeSync(output);
  }
  const bytes = JSON.stringify(manifest, null, 2) + "\n";
  writeFileSync(join(dir, "manifest.json"), bytes, { mode: 0o600, flag: "wx", flush: true });
  return { ...manifest, manifestSha256: sha256(bytes) };
}

function restore(run, dir, expected) {
  check(/^[0-9a-f]{64}$/.test(expected), "Нужен SHA-256 манифеста из независимого источника");
  const file = regularFile(join(dir, "manifest.json"));
  let bytes;
  try {
    check(fstatSync(file).size <= 4096, "Слишком большой манифест");
    bytes = readFileSync(file);
    check(sha256(bytes) === expected, "Не совпал хеш манифеста");
  } finally {
    closeSync(file);
  }
  const manifest = JSON.parse(bytes.toString("utf8"));
  check(manifest.format === format && typeof manifest.project === "string" && projectName.test(manifest.project) && id.test(manifest.coordinatorImage)
    && id.test(manifest.databaseImage) && /^[0-9a-f]{64}$/.test(manifest.sha256)
    && Number.isSafeInteger(manifest.size) && manifest.size > 0 && manifest.size % 512 === 0,
    "Неизвестная копия PostgreSQL");
  const input = regularFile(join(dir, "postgres.tar"));
  try {
    check(fstatSync(input).size === manifest.size && archiveHash(input) === manifest.sha256,
      "Архив PostgreSQL повреждён");
    check(localImage(run) === manifest.databaseImage, "Восстановите исходный образ " + image);
    // Never use a caller-supplied destination, even during a retry.
    const marker = randomBytes(16).toString("hex"), project = "agat-restore-" + marker.slice(0, 16);
    const name = project + "_" + volumeKey;
    const label = "com.docker.compose.project=" + project;
    check(!run(["ps", "-aq", "--filter", "label=" + label])
      && !run(["volume", "ls", "-q", "--filter", "name=" + project])
      && !run(["network", "ls", "-q", "--filter", "name=" + project]), "Нужен новый проект");
    try {
      run(["volume", "create", "--label", label, "--label", "com.docker.compose.volume=" + volumeKey,
        "--label", "agat.restore=" + marker, name]);
      volumeInfo(run, name, project, marker);
      // Recheck the exact bytes in the fresh volume before extracting. tar
      // must never see an unverified stream, even if the host file changed.
      run([...helper(manifest.databaseImage, name, false), `
        cd ${data}
        test -z "$(ls -A)"
        umask 077
        set -C
        cat > .restore
        printf '%s  .restore\\n' "$1" | sha256sum -c - >/dev/null
        tar -xpf .restore
        ${validData}
        rm .restore
      `, "restore", manifest.sha256], { input });
      volumeInfo(run, name, project, marker);
    } catch {
      throw new Error("Восстановление прервано. Не запускайте проект " + project + ". Проверьте том " + name);
    }
    return { project, volume: name, manifestSha256: expected, coordinatorImage: manifest.coordinatorImage };
  } finally {
    closeSync(input);
  }
}

export function snapshot(args, execute = docker, env = process.env) {
  const [mode, first, second] = args;
  check(args.length === 3 && first && second, "См. docs/compose-ha-recovery.md");
  const host = localEndpoint(execute, env);
  const run = (cmd, io) => execute(cmd, { ...io, host });
  if (mode === "backup") return save(run, first, resolve(second));
  if (mode === "restore") return restore(run, resolve(first), second);
  throw new Error("Используйте backup или restore");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "socket") console.log(localEndpoint(docker, process.env));
    else console.log(JSON.stringify(snapshot(args)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Ошибка копирования");
    process.exitCode = 1;
  }
}
