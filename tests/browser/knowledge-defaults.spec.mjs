import { expect } from "@playwright/test";
import { test } from "./isolated-coordinator.mjs";

test("knowledge form uses model defaults and preserves explicit chunk sizes", async ({ page }, testInfo) => {
  await page.goto("/#knowledge");
  const form = page.locator("form.knowledge-form").filter({ hasText: "Новая коллекция" });
  const open = page.getByRole("button", { name: "Коллекция", exact: true });
  const examples = [
    ["embeddinggemma:latest", "", 1200],
    ["other-model", "", 1200],
    ["team/EmbeddingGemma", "1100", 1100],
  ];
  for (const [model, override, expected] of examples) {
    await open.click();
    const name = `Граница ${model} ${testInfo.project.name}`;
    await form.getByLabel("Название", { exact: true }).fill(name);
    const settings = form.locator("summary", { hasText: "Настройки поиска" });
    const size = form.getByLabel("Размер фрагмента", { exact: true });
    await expect(size).toBeHidden();
    await settings.click();
    await expect(size).toBeVisible();
    await expect(size).toHaveValue("1200");
    await expect(size).toHaveAccessibleDescription(/EmbeddingGemma.*2 040.*UTF-8/);
    await size.fill(override);
    await form.getByLabel("Модель для поиска", { exact: true }).fill(model);
    await expect(size).toHaveValue(override);
    if (model === "embeddinggemma:latest") {
      await expect(form).toBeVisible();
      await form.scrollIntoViewIfNeeded();
      expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath("knowledge-defaults.png") });
    }
    const posted = page.waitForResponse(r => r.url().endsWith("/api/v1/knowledge/collections") && r.request().method() === "POST");
    await form.getByRole("button", { name: "Создать коллекцию", exact: true }).click();
    const response = await posted;
    expect(response.ok(), await response.text()).toBe(true);
    const payload = response.request().postDataJSON();
    if (override) expect(payload.chunkSize).toBe(expected);
    else expect(payload).not.toHaveProperty("chunkSize");
    const collection = await response.json();
    expect(collection).toMatchObject({ name, embeddingModel: model, chunkSize: expected, chunkOverlap: 160 });
    await expect(form).toHaveCount(0);
    const card = page.locator("article.knowledge-collection").filter({ has: page.getByRole("heading", { name, exact: true }) });
    await expect(card).toContainText(`${expected} / 160`);
    const content = "я".repeat(1200);
    const document = await page.request.post(`/api/v1/knowledge/collections/${collection.id}/documents`, { data: { name, content } });
    expect(document.ok(), await document.text()).toBe(true);
    const saved = await page.request.get(`/api/v1/knowledge/documents/${(await document.json()).id}`);
    const { chunks } = await saved.json();
    expect(chunks[0].content).toBe(content.slice(0, model === "other-model" ? 1200 : 1020));
  }
});

test("collection defaults work without opening advanced settings", async ({ page }, testInfo) => {
  await page.goto("/#knowledge");
  await page.getByRole("button", { name: "Коллекция", exact: true }).click();
  const form = page.getByRole("form", { name: "Новая коллекция" });
  const title = form.getByLabel("Название", { exact: true });
  const model = form.getByLabel("Модель для поиска", { exact: true });
  await expect(title).toBeFocused();
  await expect(model).toBeHidden();
  const selected = await model.inputValue();
  expect(selected.trim()).toBeTruthy();
  await expect(form.locator("header")).toContainText(selected);
  await title.fill("Материалы " + testInfo.project.name);
  await title.press("Tab");
  const notes = form.getByLabel("Описание", { exact: true });
  await expect(notes).toBeFocused();
  await notes.fill("База ответов на вопросы отдела");
  await notes.press("Tab");
  await expect(form.locator("summary")).toBeFocused();
  await form.locator("summary").press("Tab");
  const create = form.getByRole("button", { name: "Создать коллекцию" });
  await expect(create).toBeFocused();
  await expect(create).toBeInViewport();
  await form.screenshot({ path: testInfo.outputPath("collection-simple.png"), scale: "css" });
  const posted = page.waitForResponse(r => r.url().endsWith("/api/v1/knowledge/collections") && r.request().method() === "POST");
  await create.press("Enter");
  const response = await posted;
  expect(response.ok(), await response.text()).toBe(true);
  expect(await response.json()).toMatchObject({
    name: "Материалы " + testInfo.project.name, description: "База ответов на вопросы отдела",
    embeddingModel: selected, chunkSize: 1200, chunkOverlap: 160, topK: 6,
  });
  await expect(form).toHaveCount(0);
});

test("invalid collapsed settings open on submit and retain overrides including zero overlap", async ({ page }, testInfo) => {
  const errors = [];
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const writes = [];
  page.on("request", req => { if (req.method() === "POST" && req.url().endsWith("/knowledge/collections")) writes.push(req); });
  await page.goto("/#knowledge");
  await page.getByRole("button", { name: "Коллекция", exact: true }).click();
  const form = page.getByRole("form", { name: "Новая коллекция" });
  const title = form.getByLabel("Название", { exact: true });
  const model = form.getByLabel("Модель для поиска", { exact: true });
  const overlap = form.getByLabel("Перекрытие", { exact: true });
  const create = form.getByRole("button", { name: "Создать коллекцию" });
  const summary = form.locator("summary");
  const name = "Явные настройки " + testInfo.project.name + "-" + testInfo.repeatEachIndex;
  await title.fill(name);
  await summary.press("Enter");
  await model.fill("   ");
  await form.getByLabel("Размер фрагмента", { exact: true }).fill("400");
  await overlap.fill("400");
  await form.getByLabel("Top K", { exact: true }).fill("3");
  await summary.press("Space");
  await expect(overlap).toBeHidden();
  await create.click();
  await expect(model).toBeVisible();
  await expect(model).toBeFocused();
  const selected = "model-" + "x".repeat(192);
  await model.fill(selected);
  await expect(form.locator("header")).toContainText(selected);
  await summary.click();
  await create.click();
  await expect(overlap).toBeFocused();
  await expect(overlap).toHaveAttribute("max", "399");
  expect(writes).toHaveLength(0);
  await overlap.fill("0");
  await overlap.press("Tab");
  const limit = form.getByLabel("Top K", { exact: true });
  await expect(limit).toBeFocused();
  // Fast consecutive focus changes can interrupt a smooth scroll midway.
  // The next field must be fully usable as soon as the focus event settles.
  const canReachEdges = field => field.evaluate(input => new Promise(resolve => requestAnimationFrame(() => {
    const rect = input.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    resolve(input === document.activeElement
      && [rect.top + 3, rect.bottom - 3].every(y => document.elementFromPoint(x, y) === input));
  })));
  expect(await canReachEdges(limit)).toBe(true);
  await limit.press("Shift+Tab");
  await expect(overlap).toBeFocused();
  expect(await canReachEdges(overlap)).toBe(true);
  await overlap.press("Tab");
  await expect(limit).toBeFocused();
  await expect.poll(() => canReachEdges(limit), {timeout: 3_000}).toBe(true);
  await expect(page.getByRole("link", { name: "Перейти к основному содержимому" })).not.toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("collection-advanced.png"), scale: "css" });
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await summary.click();
  await expect(model).toBeHidden();
  await expect(title).toHaveValue(name);
  const posted = page.waitForResponse(r => r.url().endsWith("/api/v1/knowledge/collections") && r.request().method() === "POST");
  await create.click();
  const response = await posted;
  expect(response.ok(), await response.text()).toBe(true);
  expect(await response.json()).toMatchObject({ name, embeddingModel: selected, chunkSize: 400, chunkOverlap: 0, topK: 3 });
  await expect(form).toHaveCount(0);
  expect(writes).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("first collection keeps its model when the list of nodes changes", async ({ page, recovery }) => {
  const { store, base } = recovery;
  await page.goto(base + "/#knowledge");
  const first = page.getByRole("button", { name: "Создать первую коллекцию" });
  await first.click();
  await expect(first).toHaveCount(0);
  const form = page.getByRole("form", { name: "Новая коллекция" });
  await form.getByRole("button", { name: "Закрыть", exact: true }).click();
  await first.click();
  const title = form.getByLabel("Название", { exact: true });
  await title.fill("Заметки");
  const model = form.getByLabel("Модель для поиска", { exact: true });
  await expect(model).toHaveValue("embeddinggemma");
  store.registerNode({ name: "live", platform: "test", enrollmentToken: "fixture", models: ["local"], embeddingModels: ["another-model"] });
  await expect(form.locator('datalist option[value="another-model"]')).toHaveCount(1, { timeout: 22_000 });
  await expect(form.locator("header")).toContainText("embeddinggemma");
  await expect(model).toHaveValue("embeddinggemma");
  await form.getByRole("button", { name: "Создать коллекцию" }).click();
  await expect(page.getByRole("heading", { name: "Заметки", exact: true })).toBeVisible();
  await expect(first).toHaveCount(0);
  await page.getByRole("button", { name: "Коллекция", exact: true }).click();
  await expect(model).toHaveValue("another-model");
  await expect(title).toHaveValue("");
});

test("duplicate name stays next to the draft after refresh and blank notes are optional", async ({ page, recovery }) => {
  const { store, base } = recovery;
  const original = "Расходы";
  store.createKnowledgeCollection({ name: original, embeddingModel: "first" });
  await page.goto(base + "/#knowledge");
  await page.getByRole("button", { name: "Коллекция", exact: true }).click();
  const form = page.getByRole("form", { name: "Новая коллекция" });
  const title = form.getByLabel("Название", { exact: true });
  const submit = form.getByRole("button", { name: "Создать коллекцию" });
  await title.fill(original);
  await form.locator("summary").click();
  await form.getByLabel("Top K", { exact: true }).fill("9");
  await submit.click();
  const issue = form.getByRole("alert");
  await expect(issue).toContainText("уже существует");
  await expect(issue).toBeFocused();
  await expect(issue).toBeInViewport();
  store.createKnowledgeCollection({ name: "Обновление", embeddingModel: "second" });
  await expect(page.getByRole("heading", { name: "Обновление", exact: true })).toBeVisible({ timeout: 22_000 });
  await expect(issue).toBeVisible();
  await expect(title).toHaveValue(original);
  await title.fill("Расходы отдела");
  await form.getByLabel("Описание").fill("  \n ");
  const written = page.waitForResponse(r => r.url().endsWith("/api/v1/knowledge/collections") && r.request().method() === "POST");
  await submit.click();
  const response = await written;
  expect(response.ok(), await response.text()).toBe(true);
  expect(await response.json()).toMatchObject({ name: "Расходы отдела", description: "", topK: 9 });
  await expect(form).toHaveCount(0);
});
