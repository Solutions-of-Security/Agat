import { test, expect } from "@playwright/test";

async function openForm(page, request, name) {
  const response = await request.post("/api/v1/knowledge/collections", { data: { name, embeddingModel: "fixture-embedding" } });
  expect(response.ok(), await response.text()).toBe(true);
  const collection = await response.json();
  await page.goto("/#knowledge");
  const article = page.locator("article.knowledge-collection").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await article.getByRole("button", { name: "Документ", exact: true }).click();
  const form = article.locator("form.knowledge-ingest");
  return {
    collection, form, picker: form.locator('input[type="file"]'), title: form.getByLabel("Название документа", { exact: true }),
    text: form.getByRole("textbox", { name: "Текст", exact: true }), submit: form.getByRole("button", { name: "Загрузить и индексировать" }),
  };
}

const invalid = { name: "Заметка.txt", mimeType: "text/plain", buffer: Buffer.from([207, 240, 232, 226, 229, 242]) };

test("invalid text preserves the draft and only an explicit retry sends the corrected UTF-8", async ({ page, request }, testInfo) => {
  const { collection, form, picker, title, text, submit } = await openForm(page, request, "Текст " + testInfo.project.name);
  const writes = [];
  const url = "/collections/" + collection.id + "/documents";
  page.on("request", req => {
    if (req.method() === "POST" && req.url().includes(url)) writes.push(req);
  });
  await title.fill("Черновик");
  await text.fill("Несохранённый текст");
  await picker.setInputFiles(invalid);
  await expect(form.getByRole("alert")).toContainText("UTF-8");
  await expect(picker).toHaveAttribute("aria-invalid", "true");
  await expect(picker).toHaveAccessibleDescription(/UTF-8/);
  await expect(picker).toHaveValue("");
  await expect(title).toHaveValue("Черновик");
  await expect(text).toHaveValue("Несохранённый текст");
  await expect(submit).toBeDisabled();
  await title.press("Enter");
  await form.evaluate(node => node.requestSubmit());
  await expect(form.getByRole("alert")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await form.getByRole("button", { name: "Вернуться к тексту" }).click();
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(submit).toBeEnabled();
  await expect(text).toHaveValue("Несохранённый текст");
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      if (this.name === "missing.txt") return Promise.reject(new DOMException("", "NotReadableError"));
      return read.call(this);
    };
  });
  await picker.setInputFiles({ ...invalid, name: "missing.txt" });
  await expect(form.getByRole("alert")).toContainText("Не удалось прочитать файл");
  await expect(text).toHaveValue("Несохранённый текст");
  await expect(submit).toBeDisabled();
  await form.evaluate(node => node.requestSubmit());
  await picker.setInputFiles(invalid);
  await expect(form.getByRole("alert")).toContainText("UTF-8");
  const content = "Привет 🧭\nПроверка текста";
  await picker.setInputFiles({ ...invalid, buffer: Buffer.from("\ufeff" + content) });
  await expect(title).toHaveValue(invalid.name);
  await expect(text).toHaveValue(content);
  await expect(picker).toHaveAttribute("aria-invalid", "false");
  await expect(submit).toBeEnabled();
  expect(writes).toHaveLength(0);
  const uploaded = page.waitForResponse(res => res.url().endsWith(url) && res.request().method() === "POST");
  await submit.click();
  expect((await uploaded).ok()).toBe(true);
  const preview = page.getByRole("region", { name: "Предпросмотр документа" });
  await expect(preview.getByRole("heading", { name: invalid.name })).toBeVisible();
  await expect(preview).toContainText("Привет 🧭");
  expect(writes).toHaveLength(1);
  expect(writes[0].postDataJSON().content).toBe(content);
});

test("a failed replacement clears binary bytes and late reads cannot replace the new selection", async ({ page, request }, testInfo) => {
  const { form, picker, title, text, submit } = await openForm(page, request, "Замена " + testInfo.project.name);
  await picker.setInputFiles({ name: "table.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2") });
  await expect(form.getByText(/Файл выбран/)).toBeVisible();
  await picker.setInputFiles(invalid);
  await expect(form.getByRole("alert")).toContainText("UTF-8");
  await expect(title).toHaveValue("");
  await expect(text).toHaveValue("");
  await expect(submit).toBeDisabled();
  await form.getByRole("button", { name: "Вернуться к тексту" }).click();
  await expect(form.getByRole("alert")).toHaveCount(0);
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      if (this.name !== "slow.txt") return read.call(this);
      const bytes = read.call(this);
      return new Promise(resolve => { window.finishRead = async () => resolve(await bytes); });
    };
  });
  await picker.setInputFiles({ ...invalid, name: "slow.txt" });
  await expect(form.getByRole("button", { name: "Читаем файл…" })).toBeDisabled();
  await expect(text).not.toBeEditable();
  await picker.setInputFiles({ ...invalid, name: "latest.txt", buffer: Buffer.from("Новая версия") });
  await expect(text).toHaveValue("Новая версия");
  await page.evaluate(() => window.finishRead());
  await expect(title).toHaveValue("latest.txt");
  await expect(text).toBeEditable();
  await expect(picker).toHaveValue(/latest\.txt$/);
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(submit).toBeEnabled();
});

test("file picker explains each byte limit before uploading and clears a dismissed error", async ({ page, request }, testInfo) => {
  const { form, picker, title, submit, collection } = await openForm(page, request, "Размер " + testInfo.project.name);
  await picker.setInputFiles({ name: "large.txt", mimeType: "text/plain", buffer: Buffer.alloc(2_000_001, 65) });
  await expect(form.getByRole("alert")).toContainText("2 МБ");
  await expect(submit).toBeDisabled();
  await picker.setInputFiles({ name: "large.xlsx", mimeType: "application/octet-stream", buffer: Buffer.alloc(5 * 1024 * 1024 + 1) });
  await expect(form.getByRole("alert")).toContainText("5 МиБ");
  await expect(title).toHaveValue("");
  await expect(submit).toBeDisabled();
  await form.getByRole("button", { name: "Закрыть", exact: true }).click();
  await expect(form).toHaveCount(0);
  const article = page.locator("article.knowledge-collection").filter({ has: page.getByRole("heading", { name: collection.name, exact: true }) });
  await article.getByRole("button", { name: "Документ", exact: true }).click();
  await expect(picker).toHaveValue("");
  await expect(picker).toHaveAttribute("aria-invalid", "false");
  await expect(form.getByRole("alert")).toHaveCount(0);
  const stored = await (await request.get("/api/v1/knowledge")).json();
  expect(stored.documents.filter(doc => doc.collectionId === collection.id)).toEqual([]);
});
