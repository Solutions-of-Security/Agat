import { test, expect } from "@playwright/test";

test.use({ actionTimeout: 10_000 });

const node = (id, type, x, config = {}) => ({ id, type, name: id, position: { x, y: 160 }, config });

test("insert sanitizer, configure input and output, preview, publish and produce a clean final artifact", async ({ page, request }, testInfo) => {
  test.setTimeout(60_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (["error", "warning"].includes(message.type())) errors.push(message.text()); });
  const created = await request.post("/api/v1/processes", { data: {
    name: `Санитизация процесса ${testInfo.project.name}`,
    graph: { nodes: [node("start", "start", 0), node("source", "transform", 260, { template: "{{ input }}" }), node("end", "end", 520)],
      edges: [{ id: "first", source: "start", target: "source", branch: "default" }, { id: "second", source: "source", target: "end", branch: "default" }] },
  } });
  expect(created.ok(), await created.text()).toBe(true);
  const process = await created.json();
  const read = async () => (await (await request.get(`/api/v1/processes/${process.id}`)).json());
  const readNode = async () => (await read()).draftGraph.nodes.find(node => node.type === "data_sanitization");
  await page.goto(`/#processes?processId=${process.id}`);
  // Phones open the list first. This scenario verifies insertion on the graph itself.
  await page.getByRole("button", { name: "Граф", exact: true }).click();
  await expect(page.getByRole("button", { name: "Вставить шаг в соединение", exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: "Вставить шаг в соединение", exact: true }).nth(1).click();
  const picker = page.getByRole("dialog", { name: "Добавление шага" });
  await picker.getByLabel("Поиск шага").fill("санитизация");
  await picker.getByRole("button", { name: /Санитизация данных/ }).click();
  const inspector = page.locator(".process-inspector");
  await expect(inspector.getByRole("heading", { name: "Санитизация данных", exact: true })).toBeVisible();
  await inspector.getByRole("combobox", { name: "Формат данных", exact: true }).selectOption("json");
  await inspector.getByLabel("Имена людей и варианты написания").fill("Анна Петрова | Анне Петровой");
  await inspector.getByLabel("Компании, бренды и проекты").fill("ООО «Пример» | Пример");
  await inspector.getByLabel("Деперсонализация", { exact: true }).uncheck();
  await inspector.getByLabel("Декоммерциализация", { exact: true }).uncheck();
  await expect(inspector.getByRole("alert")).toContainText("Выберите хотя бы один режим");
  await inspector.getByLabel("Деперсонализация", { exact: true }).check();
  await inspector.getByLabel("Декоммерциализация", { exact: true }).check();
  await expect.poll(async () => (await readNode())?.config.sanitization.commercialDictionary).toBe("ООО «Пример» | Пример");
  await expect.poll(async () => (await readNode())?.config.sanitization.personal).toBe(true);
  const inserted = await readNode();
  for (const step of process.draftGraph.nodes) {
    expect(Math.abs(step.position.x - inserted.position.x) >= 208
      || Math.abs(step.position.y - inserted.position.y) >= 124).toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("process-sanitization-settings.png"), fullPage: false });
  await inspector.getByRole("tab", { name: "Тест", exact: true }).click();
  const input = JSON.stringify({ name: "Анне Петровой", email: "user@example.org", company: "Пример", count: 7 });
  await inspector.getByLabel("Входные данные для проверки").fill(input);
  await inspector.getByRole("button", { name: "Тестировать шаг", exact: true }).click();
  const preview = inspector.locator(".process-inspector__test-result pre");
  await expect(preview).toContainText("PERSON_001");
  expect(JSON.parse(await preview.textContent())).toEqual({ name: "PERSON_001", email: "EMAIL_001", company: "ORGANIZATION_001", count: 7 });
  await expect(inspector.getByRole("button", { name: "Открыть тестовый запуск" })).toHaveCount(0);
  await inspector.getByRole("tab", { name: "Настройка", exact: true }).click();
  await inspector.getByRole("combobox", { name: "Источник санитизации", exact: true }).selectOption("last_output");
  await expect.poll(async () => (await readNode())?.config.sanitization.source).toBe("last_output");
  await inspector.getByRole("button", { name: "Тестировать шаг", exact: true }).click();
  await expect(preview).toContainText("EMAIL_001");
  await expect(preview).not.toContainText("user@example.org");
  await page.screenshot({ path: testInfo.outputPath("process-sanitization-preview.png"), fullPage: false });
  const clean = await readNode();
  await inspector.getByRole("button", { name: "Закрыть настройки", exact: true }).click();
  await page.getByRole("button", { name: "Опубликовать", exact: true }).click();
  await expect.poll(async () => (await read()).publishedVersion).toBe(1);
  const started = await request.post(`/api/v1/processes/${process.id}/start`, { data: { input, version: 1, resultDestination: "artifacts", startMode: "now" } });
  expect(started.ok(), await started.text()).toBe(true);
  const instance = await started.json();
  const run = await (await request.get(`/api/v1/runs/${instance.runId}`)).json();
  expect(run.status).toBe("completed"); expect(run.stages.map(stage => stage.kind)).toEqual(["transform", "data_sanitization"]);
  expect(run.stages[1].output).not.toMatch(/Петров|Пример|user@/);
  const trace = await (await request.get(`/api/v1/runs/${instance.runId}/trace`)).json();
  const final = trace.artifacts.find(artifact => artifact.kind === "result"); expect(final).toBeTruthy();
  const download = await request.get(`/api/v1/artifacts/${final.id}/download`);
  expect(download.ok(), await download.text()).toBe(true);
  expect(JSON.parse(await download.text())).toEqual(JSON.parse(run.stages[1].output));
  await page.goto(`/#processes?processId=${process.id}&nodeId=${clean.id}`);
  await expect(inspector.getByRole("combobox", { name: "Источник санитизации", exact: true })).toHaveValue("last_output");
  await expect(inspector.getByLabel("Имена людей и варианты написания")).toHaveValue("Анна Петрова | Анне Петровой");
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
  expect(errors).toEqual([]);
});
