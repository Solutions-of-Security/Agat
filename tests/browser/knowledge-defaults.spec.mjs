import { expect, test } from "@playwright/test";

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
    const size = form.getByLabel("Размер фрагмента", { exact: true });
    await expect(size).toHaveValue("1200");
    await expect(size).toHaveAccessibleDescription(/EmbeddingGemma.*2 040.*UTF-8/);
    await size.fill(override);
    await form.getByLabel("Embedding-модель", { exact: true }).fill(model);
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
