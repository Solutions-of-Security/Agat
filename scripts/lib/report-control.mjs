import { spawn } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// The parent waits on private channels, never on an unrelated responder
// at the requested port. Service stdout and stderr may contain project data.
function service(spec, coordinator, port) {
  const {command, argv, env, cwd} = spec;
  const child = spawn(command, argv, {cwd, env: {...env, AGAT_REPORT_CONTROL: "pipe-v1"},
    detached: true, stdio: coordinator ? ["ignore", "ignore", "ignore", "ipc"] : ["pipe", "ignore", "ignore", "pipe"]});
  let exited = false;
  const done = new Promise(resolve => {
    const finish = () => { exited = true; resolve(coordinator ? "coordinator_stopped" : "worker_stopped"); };
    child.on("error", () => { if (!child.pid) finish(); });
    child.once("exit", finish);
  });
  const ready = new Promise(resolve => {
    if (coordinator) {
      child.once("message", msg => resolve(msg?.type === "report.listening" && msg.host === "127.0.0.1"
        && msg.port === port ? "ready" : "coordinator_handshake"));
    } else {
      const channel = child.stdio[3];
      if (!channel) return resolve("worker_stopped");
      let message = "";
      channel.on("data", chunk => {
        message += chunk.toString("utf8");
        if (message.length > 6) {
          resolve("worker_handshake");
          channel.destroy();
        }
      });
      channel.once("error", () => resolve("worker_handshake"));
      channel.once("end", () => resolve(message === "ready\n" ? "ready" : "worker_handshake"));
    }
  });
  return {
    done, ready,
    failed: () => exited,
    force: () => { if (!exited) child.kill("SIGKILL"); },
    async stop(waitForActive) {
      if (exited) return;
      child.kill("SIGTERM");
      // A worker stops accepting leases on SIGTERM and drains active work.
      // Allow the 30s registration request to save its credentials even
      // if a signal arrived immediately after registration began.
      const timer = waitForActive ? null : setTimeout(() => {
        if (!exited) child.kill("SIGKILL");
      }, coordinator ? 15000 : 40000);
      try { await done; } finally { if (timer) clearTimeout(timer); }
    },
  };
}

export async function supervise({coordinator, worker, port}, publish, timeout = 30000) {
  const children = [];
  let running = false, stopping = false, forced = false;
  let signal;
  const stopped = new Promise(resolve => {
    signal = () => {
      if (running && stopping) {
        forced = true;
        for (const child of children) child.force();
      }
      stopping = true;
      resolve("stopped");
    };
  });
  process.on("SIGINT", signal);
  process.on("SIGTERM", signal);
  const deadline = new AbortController();
  async function start() {
    const startup = delay(timeout, "startup_timeout", {signal: deadline.signal}).catch(() => "stopped");
    for (const spec of [coordinator, worker]) {
      const item = service(spec, children.length === 0, port);
      children.push(item);
      const result = await Promise.race([item.ready, stopped, startup, ...children.map(child => child.done)]);
      if (result !== "ready") return result;
      const failed = children.find(child => child.failed());
      if (failed) return await failed.done;
    }
    deadline.abort();
    running = true;
    publish({event: "running", url: "http://127.0.0.1:" + port,
      message: "Координатор и воркер подключены. Для остановки нажмите Ctrl+C."});
    return Promise.race([stopped, ...children.map(child => child.done)]);
  }
  let result;
  try {
    result = await start();
  } finally {
    deadline.abort();
    stopping = true;
    try {
      for (const child of children.reverse()) await child.stop(running);
    } finally {
      process.off("SIGINT", signal);
      process.off("SIGTERM", signal);
    }
  }
  return forced ? "forced_shutdown" : result;
}

export async function runLocal({root, state, port, ollama}, owner, publish, schema, checkData) {
  const {pilotService} = await import("../report-pilot.js");
  const {initPilot, lockPilotServices} = await import("./report-pilot-profile.js");
  const data = path.join(root, state), vault = path.join(root, "vault");
  if (owner) {
    try { await initPilot(root, owner); } catch { return "init_failed"; }
    publish({event: "initialized", message: "Профиль создан. Файл начального ключа владельца находится в vault/admin.token."});
  }
  let release;
  try { release = lockPilotServices([data], vault, "both"); }
  catch { return "profile_busy"; }
  try {
    let issue;
    const current = await checkData(root, schema, code => { issue = code; }, state, true);
    if (issue || current.mode !== "existing") return issue ?? "data_unavailable";
    const inherited = Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"].flatMap(
      key => process.env[key] ? [[key, process.env[key]]] : []));
    const coordinator = pilotService("serve", [data, vault, String(port)], inherited);
    const worker = pilotService("worker", [vault, String(port), "qwen3:8b", "embeddinggemma",
      "http://127.0.0.1:" + ollama + "/v1"], inherited);
    Object.assign(worker.env, {
      PYTHONNOUSERSITE: "1", AGAT_MODEL_DISCOVERY: "off", AGAT_WEB_ENABLED: "false",
      AGAT_MODEL_PROFILES_JSON: JSON.stringify({"qwen3:8b": {contextWindow: 16384, maxOutputTokens: 4096}}),
      AGAT_EMBEDDING_PROFILES_JSON: JSON.stringify({embeddinggemma: {contextWindow: 2048, api: "ollama"}}),
    });
    return await supervise({coordinator, worker, port}, publish);
  } finally { release(); }
}
