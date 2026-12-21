import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { withCatalog } from "./mcp-fixture.mjs";

const sha = text => createHash("sha256").update(text).digest("hex");
const baseCommit = "d".repeat(40);
const before = "def add(a, b):\n    return a - b\n";
const example = "from calc import add\nassert add(3, 2) == 5\n";
const command = ["/usr/local/bin/python", "-B", "-s", "-S", "test.py"];
const snapshot = {
  baseCommit, contract: "agat.git-snapshot.v2", editable: ["calc.py"],
  fileBytes: { "calc.py": before.length, "test.py": example.length },
  files: { "calc.py": sha(before), "test.py": sha(example) },
  limits: { maxEditCharacters: 65536, maxEdits: 8, maxFileBytes: 131072, maxFiles: 128, maxPatchBytes: 131072, maxSnapshotBytes: 4194304 },
  repository: "demo",
  runner: { command, cwd: ".", encoding: "utf-8", environment: { LANG: "C.UTF-8" }, maxOutputBytes: 8192,
    timeoutSeconds: 10, version: "agat.python-test.v2" },
};
const snapshotSha256 = sha(JSON.stringify(snapshot));

async function withReview(page, passed, check, local = false) {
  const text = before.replace(" - ", passed ? " + " : " * ");
  const patch = "--- a/calc.py\n+++ b/calc.py\n@@ -1,2 +1,2 @@\n def add(a, b):\n-    return a - b\n+" + text.split("\n")[1] + "\n";
  const receipt = {
    contract: "agat.git-workspace.v1", operation: "verify", baseCommit, repository: "demo", snapshot, snapshotSha256,
    command, cwd: ".", python: "3.13", changes: { "calc.py": { beforeSha256: sha(before), afterSha256: sha(text) } },
    workspaceBytes: text.length + example.length, patch, patchSha256: sha(patch), passed, exitCode: passed ? 0 : 1,
    stdout: passed ? "Сумма верна\n" : "", stderr: passed ? "" : "AssertionError: ожидалось 5\n",
    timedOut: false, truncated: false, invalidUtf8: false,
  };
  const sandbox = {
    snapshot: () => ({ enabled: true, available: true, networkPolicyEnforced: true, namespace: "fixture", runtimeClass: null }),
    execute: async request => request.arguments.mode === "catalog"
      ? { protocolVersion: "2025-11-25", verified: true, profile: request.profile.profileSha256, directCall: true, serverSha256: "1".repeat(64) }
      : { serverSha256: "1".repeat(64), isError: !passed, content: [{ type: "text", text: JSON.stringify(receipt) }] },
  };
  await withCatalog(async ({ store, origin, gateway, owner }) => {
    await gateway.createServer({ name: "Git", namespace: "developer", transport: "container", defaultPolicy: "approval",
      sandbox: { image: "registry.example/fixture@sha256:" + "a".repeat(64),
        command: ["/opt/agat/stdio-bridge", "2025-11-25", "/usr/local/bin/python", "-I", "-B", "/opt/agat/workspace.py"],
        tool: { name: "verify", inputSchema: { type: "object" } } } }, "default");
    const nodeId = store.registerNode({ name: "test", enrollmentToken: "", platform: "test", models: ["test-model"] }).id;
    const response = await page.request.post(origin + "/api/v1/runs", {
      headers: local ? { authorization: "Bearer " + owner.token, "x-agat-project-id": "default" } : {},
      data: { name: "Расчёт суммы", input: "Проверить сложение", agentIds: ["collector"], approvalRequired: false },
    });
    expect(response.status(), await response.text()).toBe(201);
    const run = await response.json();
    const { leaseId } = store.leaseNext(nodeId, "test", true);
    const pending = await gateway.callLeaseTool({ nodeId, leaseId, clientCallId: "preview-1", publicName: "developer__verify",
      arguments: { baseCommit, snapshotSha256, edits: [{ path: "calc.py", text, beforeSha256: sha(before) }] } });
    const { callId } = pending;
    const result = await gateway.decideCall(callId, "approve", "default", "operator");
    expect(result.status, result.error).toBe("completed");
    store.completeLease(nodeId, leaseId, "Расчёт завершён.");
    const expected = store.developerWorkspaceEvidence(callId, "default");
    expect(expected.evidence).toEqual(receipt);
    const url = origin + "/api/v1/mcp/tool-calls/" + callId + "/workspace-evidence";
    const requests = [];
    page.on("request", request => { if (request.url() === url) requests.push(request); });
    const login = async tab => {
      await tab.getByLabel("Персональный ключ", { exact: true }).fill(owner.token);
      await tab.getByRole("button", { name: "Войти", exact: true }).click();
      await expect(tab.getByLabel("Активный проект")).toBeVisible();
    };
    if (local) {
      await page.goto(origin);
      await login(page);
    }
    await page.goto(origin + "/#runs/" + run.id);
    await page.getByText("Технические детали", { exact: true }).click();
    const entry = page.locator(".trace-entry").filter({ hasText: "Патч и тесты" });
    await expect(entry).toHaveCount(1);
    await page.locator(".trace-filters").getByRole("button", { name: "Tools", exact: true }).click();
    await entry.locator("summary").click();
    const open = entry.getByRole("button", { name: "Патч и тесты" });
    await expect(open).toBeVisible();
    await expect(entry).not.toContainText("calc.py");
    expect(requests).toHaveLength(0);
    const dialog = page.getByRole("dialog", { name: "Проверка Git" });
    await check({ dialog, open, url, expected, requests, origin, login });
  }, { sandbox, local });
}

for (const passed of [true, false]) {
  test("Git workspace review " + (passed ? "success" : "test failure"), async ({ page }, testInfo) => {
    await withReview(page, passed, async ({ dialog, open, requests, expected }) => {
      await open.click();
      await expect(dialog.getByText(passed ? "Тест пройден" : "Тест не пройден", { exact: true })).toBeVisible();
      await expect(dialog).toContainText(passed ? "Код выхода 0" : "Код выхода 1");
      await expect(dialog).toContainText(passed ? "Сумма верна" : "AssertionError");
      expect(await dialog.locator(".git-review__patch").textContent()).toBe(expected.evidence.patch);
      expect(requests).toHaveLength(1);
      expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(passed ? "workspace-ok.png" : "workspace-failure.png") });
      await dialog.getByText("Происхождение и ограничения").click();
      await expect(dialog).toContainText(expected.trace.id);
      await expect(dialog).toContainText("8192 байт");
      for (const [label, ext] of [["Скачать патч", "patch"], ["Скачать JSON", "json"]]) {
        const [download] = await Promise.all([page.waitForEvent("download"), dialog.getByRole("button", { name: label }).click()]);
        expect(download.suggestedFilename()).toMatch(new RegExp("\\." + ext + "$"));
        const data = await readFile(await download.path(), "utf8");
        if (ext === "patch") expect(data).toBe(expected.evidence.patch);
        else expect(JSON.parse(data)).toEqual(expected);
      }
      expect(requests).toHaveLength(3);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(open).toBeFocused();
    });
  });
}

test("Git workspace review rejects mismatches before rendering and retries only on request", async ({ page }) => {
  await withReview(page, true, async ({ dialog, open, url, expected, requests }) => {
    const different = expected.evidence.patch.replace("a + b", "a * b");
    const cases = [{ runId: "different" }, { stageId: "other" }, { projectId: "other" },
      { resultSha256: "c".repeat(64) }, { trace: { ...expected.trace, binding: "legacy" } },
      { trace: { ...expected.trace, id: "another" } }, { evidence: { ...expected.evidence, patch: different } },
      { evidence: { ...expected.evidence, patch: different, patchSha256: sha(different) } },
      { evidence: { ...expected.evidence, exitCode: 1, passed: false } }];
    let next = 0;
    await page.route(url, route => route.fulfill({ json: { ...expected, ...cases[next++] } }));
    await open.click();
    for (let index = 0; index < cases.length; index++) {
      await expect(dialog.getByRole("alert")).toBeVisible();
      await expect(dialog).not.toContainText("calc.py");
      await expect(dialog.getByRole("button", { name: "Скачать патч" })).toHaveCount(0);
      expect(requests).toHaveLength(index + 1);
      await dialog.getByText("Повторить запрос").click();
    }
    await expect(dialog.getByText("Тест пройден", { exact: true })).toBeVisible();
    await page.route(url, route => route.fulfill({ json: {
      ...expected, passed: false, trace: { ...expected.trace, extra: "other" },
    } }));
    const [download] = await Promise.all([page.waitForEvent("download"), dialog.getByText("Скачать JSON").click()]);
    expect(JSON.parse(await readFile(await download.path(), "utf8"))).toEqual(expected);
    await dialog.getByLabel("Закрыть проверку Git").click();
    await expect(dialog).toHaveCount(0);
  });
});

test("Git workspace review closes on navigation while a receipt is pending", async ({ page }) => {
  await withReview(page, true, async ({ dialog, open, url, expected }) => {
    const started = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const finished = Promise.withResolvers();
    await page.route(url, async route => {
      started.resolve();
      await proceed.promise;
      await route.fulfill({ json: expected }).catch(() => {});
      finished.resolve();
    });
    try {
      await open.click();
      await started.promise;
      await expect(dialog.getByRole("status")).toBeVisible();
      await page.evaluate(() => { location.hash = "#agents"; });
      await expect(dialog).toHaveCount(0);
    } finally {
      proceed.resolve();
    }
    await finished.promise;
    await expect(page.getByText("Сумма верна", { exact: true })).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
  });
});

test("Git workspace review requires SHA-256 support before requesting the receipt", async ({ page }) => {
  await withReview(page, true, async ({ dialog, open, requests }) => {
    await page.evaluate(() => Object.defineProperty(globalThis.crypto, "subtle", { value: undefined }));
    await open.click();
    await expect(dialog.getByRole("alert")).toContainText("HTTPS");
    await expect(dialog.getByText("Скачать JSON")).toHaveCount(0);
    expect(requests).toHaveLength(0);
  });
});

for (const phase of ["open", "download", "pending"]) {
  test("Git workspace review rejects a replaced local session at " + phase, async ({ page, context }) => {
    await withReview(page, true, async ({ dialog, open, url, origin, login }) => {
      const paused = Promise.withResolvers();
      const release = Promise.withResolvers();
      const ready = Promise.withResolvers();
      const downloaded = [];
      page.on("download", event => downloaded.push(event));
      await page.route("**/api/v1/overview*", async route => { await paused.promise; await route.abort().catch(() => {}); });
      const other = await context.newPage();
      try {
        if (phase === "pending") {
          await page.route(url, async route => {
            const response = await route.fetch();
            ready.resolve(response.status());
            await release.promise;
            await route.fulfill({ response }).catch(() => {});
          });
        }
        if (phase !== "open") {
          await open.click();
          if (phase === "pending") expect(await ready.promise).toBe(200);
          else await expect(dialog.getByText("Тест пройден", { exact: true })).toBeVisible();
        }
        await other.goto(origin);
        await expect(other.getByLabel("Активный проект")).toBeVisible();
        const logout = other.getByRole("button", { name: "Выйти", exact: true });
        if (!await logout.isVisible()) await other.getByLabel("Открыть меню профиля").click();
        await logout.click();
        await login(other);
        if (phase === "pending") release.resolve();
        else {
          const check = page.waitForResponse(response => response.url() === url);
          if (phase === "open") await open.click();
          else await dialog.getByText("Скачать патч").click();
          expect((await check).status()).toBe(403);
        }
        await expect(dialog.getByRole("alert")).toBeVisible();
        await expect(dialog).not.toContainText("calc.py");
        await expect(dialog.getByText("Скачать JSON")).toHaveCount(0);
        expect(downloaded).toHaveLength(0);
      } finally {
        release.resolve();
        paused.resolve();
        await other.close();
      }
    }, true);
  });
}

test("Git workspace review accepts only reads bound to the active local session", async ({ page }) => {
  await withReview(page, true, async ({ dialog, open, url, expected, origin, requests }) => {
    const missing = await page.request.get(url, { headers: { origin, "x-agat-project-id": "default" } });
    expect(missing.status()).toBe(403);
    expect(await missing.text()).not.toContain("calc.py");
    await open.click();
    await expect(dialog.getByText("Тест пройден", { exact: true })).toBeVisible();
    const [file] = await Promise.all([page.waitForEvent("download"), dialog.getByText("Скачать патч").click()]);
    expect(await readFile(await file.path(), "utf8")).toBe(expected.evidence.patch);
    expect(requests).toHaveLength(2);
  }, true);
});
