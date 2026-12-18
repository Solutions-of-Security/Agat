import {expect} from "@playwright/test";
import {test} from "./isolated-coordinator.mjs";

test("an unanswered HTTP step stops safe replay and links back to the original without dispatch", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const nodes = [
    ["start", "start", {}],
    ["order", "http", {method: "POST", url: "https://example.test/orders", headers: {}, body: "{}", timeoutSeconds: 10}],
    ["end", "end", {}],
  ].map(([id, type, config], i) => ({id, name: id, type, config, position: {x: i * 200, y: 0}}));
  const edges = nodes.slice(1).map(({id}, i) => ({id: "e-" + id, source: nodes[i].id, target: id, branch: "default"}));
  const process = store.createProcess({name: "Выгрузка", graph: {nodes, edges}});
  store.publishProcess(process.id);
  const worker = store.registerNode({name: "fixture", platform: "test", models: []});
  const source = store.startProcess(process.id, {input: "Новый заказ"});
  const first = store.leaseNext(worker.id);
  store.db.prepare("UPDATE stages SET max_attempts = 1 WHERE lease_id = ?").run(first.leaseId);
  store.failLease(worker.id, first.leaseId, "Timeout: fixture-private-body");
  const url = base + "/#processes?processId=" + process.id + "&tab=executions";
  await page.goto(url);
  const table = page.locator(".process-instances__table");
  const response = page.waitForResponse(r => r.url().endsWith("/" + source.id + "/replay"));
  await table.getByRole("button", {name: "Безопасно повторить экземпляр"}).click();
  const receipt = await response;
  expect(receipt.status()).toBe(201);
  const replay = await receipt.json();
  expect(replay).toMatchObject({replayMode: "safe", status: "failed", replayOfInstanceId: source.id});
  const note = table.getByRole("note");
  await expect(note).toContainText("Повторный запрос не отправлен");
  await expect(note).not.toContainText("fixture-private-body");
  const stop = table.locator("tbody").filter({has: page.getByRole("note")});
  const open = stop.getByRole("button", {name: "Открыть запуск", exact: true});
  await expect(open).toHaveAccessibleDescription(/Проверьте результат в целевой системе/);
  const original = note.getByRole("button", {name: "Открыть исходный запуск"});
  const labels = table.locator("tbody > tr:first-child td:first-child > button");
  await expect(labels).toHaveCount(2);
  await expect(labels.first()).toContainText(replay.id.slice(0, 6));
  await expect(labels.last()).toContainText(source.id.slice(0, 6));
  await expect.poll(() => original.evaluate(button => {
    const r = button.getBoundingClientRect();
    return r.height >= 44 && [r.top + 4, r.bottom - 4].every(y =>
      [r.left + 4, r.right - 4].every(x => button.contains(document.elementFromPoint(x, y))));
  }), {timeout: 2000}).toBe(true);
  await page.screenshot({path: info.outputPath("http-stop.png"), scale: "css"});
  expect(await table.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await open.click();
  await expect(page).toHaveURL(base + "/#runs/" + replay.runId);
  await expect(page.locator("#active-run")).toContainText("Повторный запрос не отправлен");
  await page.goto(url);
  await original.click();
  await expect(page).toHaveURL(base + "/#runs/" + source.runId);
  expect(store.leaseNext(worker.id)).toBeNull();
  const audit = store.listEvents().filter(e => e.type === "process.instance.replayed");
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({runId: replay.runId, data: {sourceRunId: source.runId,
    sourceInstanceId: source.id, replayInstanceId: replay.id, mode: "safe"}});
});
