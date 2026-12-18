import { expect } from "@playwright/test";
import { routedTest, test } from "./isolated-coordinator.mjs";

function start(store) {
  const node = (id, type, x, name, config = {}) => ({id, type, name, position: {x, y: 20}, config});
  const graph = {nodes: [
    node("start", "start", 0, "Начало", {inputForm: {title: "Заявка", fields: [
      {id: "caseId", label: "Код", type: "text", required: true}]}}),
    node("check", "approval", 240, "Проверка заявки", {approvalMode: "input", approvalForm: {
      title: "Данные от отдела", fields: [{id: "note", label: "Уточнение", type: "text", required: true}]}}),
    node("answer", "transform", 480, "Сводка", {template: "Уточнение получено — {{ json.form.note }}"}),
    node("end", "end", 720, "Конец"),
  ], edges: ["start", "check", "answer"].map((source, i) =>
    ({id: String(i), source, target: ["check", "answer", "end"][i], branch: "default"}))};
  const {id} = store.createProcess({name: "Запрос сведений", graph});
  store.publishProcess(id);
  return store.startProcess(id, {input: JSON.stringify({caseId: "Ф-505"}), version: 1});
}

test("process detail announces progress and focuses the pending request without deciding it", async ({page, recovery}, info) => {
  const {store, base} = recovery;
  const {runId} = start(store);
  await page.goto(base + "/#runs/" + runId);
  const detail = page.locator("#active-run");
  await expect(detail).toContainText("Версия процесса 1");
  const summary = detail.getByRole("region", {name: "Текущее состояние запуска"});
  const status = summary.getByRole("status");
  await expect(status).toHaveAttribute("aria-atomic", "true");
  await expect(status).toContainText("Требует решения");
  await expect(status).toContainText("Проверка заявки");
  await expect(status).toContainText("Нужны данные от человека");
  await expect(status).not.toContainText(/Длительность|Ф-505/);
  await summary.screenshot({path: info.outputPath("process-status.png"), scale: "css"});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  const jump = summary.getByRole("button", {name: "К запросу"});
  await jump.focus();
  await page.keyboard.press("Enter");
  const human = detail.getByRole("region", {name: "Запрос на решение"});
  await expect(human).toBeFocused();
  await expect(human).toBeInViewport();
  expect(store.getRun(runId).status).toBe("waiting_approval");
  await human.getByLabel("Уточнение").fill("Готово");
  await human.getByRole("button", {name: "Передать данные и продолжить"}).click();
  await expect(status).toContainText("Завершён");
  await expect(status).toContainText("Завершено 2 из 2 созданных этапов");
  await expect(human).toHaveCount(0);
  await expect(jump).toHaveCount(0);
  await summary.getByRole("button", {name: "Открыть результат"}).click();
  await expect(detail.locator("#run-result")).toBeFocused();
  await expect(detail.locator("#run-result")).toContainText("Уточнение получено — Готово");
});

routedTest("the status and keyboard jump follow the same pending branch even in reversed inbox order", async ({page, recovery}) => {
  const {store, base} = recovery;
  const nodes = [
    ["start", "start", {}], ["fork", "parallel_fork", {}],
    ["left", "approval", {approvalMessage: "Откройте первую заявку"}],
    ["right", "approval", {approvalMessage: "Откройте вторую заявку"}],
    ["join", "parallel_join", {forkId: "fork"}], ["end", "end", {}],
  ].map(([id, type, config], index) => ({id, type, config, name: id === "right" ? "Б".repeat(80) : id, position: {x: index * 200, y: 0}}));
  const edges = [["start", "fork"], ["fork", "left"], ["fork", "right"], ["left", "join"], ["right", "join"], ["join", "end"]]
    .map(([source, target], index) => ({id: String(index), source, target, branch: "default"}));
  const process = store.createProcess({name: "Параллельная проверка", graph: {nodes, edges}});
  store.publishProcess(process.id);
  const {runId} = store.startProcess(process.id, {input: "Проверка"});
  const requests = store.getOverview().approvals;
  expect(requests.map(item => item.summary)).toEqual(["Откройте первую заявку", "Откройте вторую заявку"]);
  await page.route("**/overview", async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.approvals.reverse();
    await route.fulfill({response, json});
  });
  await page.goto(base + "/#runs/" + runId);
  const summary = page.getByRole("region", {name: "Текущее состояние запуска"});
  await expect(summary.getByRole("status")).toContainText("Б".repeat(80));
  await expect(summary.locator("dd").first()).toHaveText("Б".repeat(80));
  expect(await summary.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await summary.getByRole("button", {name: "К запросу"}).click();
  const panel = page.getByRole("region", {name: "Запрос на решение"});
  await expect(panel).toContainText("Откройте вторую заявку");
  await expect(panel).not.toContainText("Откройте первую заявку");
  expect(store.getOverview().approvals).toHaveLength(2);
});
