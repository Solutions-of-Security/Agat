import { defineConfig, devices } from "@playwright/test";

// Keep project state separate even when a local run overrides --workers.
const desktop = {
  server: Number(process.env.AGAT_SMOKE_PORT || 8796),
  local: Number(process.env.AGAT_LOCAL_SMOKE_PORT || 8797),
  chat: Number(process.env.AGAT_CHAT_SMOKE_PORT || 8804),
};
const used = new Set(Object.values(desktop));
if ([...used].some(port => !Number.isInteger(port) || port < 1024 || port > 65535) ||
    desktop.server === desktop.local || desktop.server === desktop.chat) {
  throw new Error("Invalid or conflicting browser smoke ports");
}

function nextPort(port) {
  do { port = port === 65535 ? 1024 : port + 1; } while (used.has(port));
  used.add(port);
  return port;
}

const mobile = {
  server: nextPort(desktop.server),
  local: nextPort(desktop.local),
  chat: nextPort(desktop.chat),
};
const origin = ports => `http://127.0.0.1:${ports.server}`;
function webServer(ports) {
  return {
    command: "node scripts/smoke-server.mjs",
    env: { AGAT_SMOKE_PORT: String(ports.server) },
    url: `${origin(ports)}/api/v1/health`,
    reuseExistingServer: false,
    timeout: 40_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
  };
}

function project(name, ports, device) {
  return {
    name, workers: 1, metadata: { fixturePorts: { local: ports.local, chat: ports.chat } },
    use: { ...device, baseURL: origin(ports) },
  };
}

export default defineConfig({
  testDir: "./tests/browser",
  timeout: 45_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: process.env.CI ? 2 : 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    trace: "retain-on-failure", screenshot: "only-on-failure", video: "retain-on-failure",
  },
  projects: [
    project("chromium", desktop, { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 1000 } }),
    project("mobile-chromium", mobile, devices["Pixel 7"]),
  ],
  webServer: [webServer(desktop), webServer(mobile)],
});
