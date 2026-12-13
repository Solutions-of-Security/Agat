import { readFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

test("text -> aliases -> preview -> ZIP -> cleaned knowledge copy", async ({ page, request }, testInfo) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (["error", "warning"].includes(message.type())) errors.push(message.text()); });
  const created = await request.post("/api/v1/knowledge/collections", { data: {
    name: `Очищенные материалы ${testInfo.project.name}`, embeddingModel: "missing-embedding" } });
  expect(created.ok()).toBe(true);
  const collection = await created.json();
  await page.goto("/#knowledge");
  await expect(page).toHaveTitle(/АГАТ|Agat/i);
  await expect(page.getByRole("heading", { name: "Локальные знания" })).toBeVisible();
  await page.getByRole("button", { name: "Обезличить данные", exact: true }).click();
  const panel = page.getByRole("region", { name: "Обезличивание данных и файлов" });
  await expect(panel).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("sanitization-entry.png"), fullPage: false });
  await panel.getByLabel("Имя исходного файла").fill("Север_Иванов.txt");
  await panel.getByLabel("Исходный текст").fill('Иванов Иван Иванович работает в ООО «Север».\nПисьмо Иванову Ивану Ивановичу.\nivanov@sever.ru, +7 (999) 123-45-67. Цена: 120 000 руб.');
  await panel.getByText("Словарь имён и организаций", { exact: true }).click();
  await panel.getByLabel("Люди и варианты имён").fill("Иванов Иван Иванович | Иванову Ивану Ивановичу");
  await panel.getByLabel("Организации, бренды и проекты").fill("ООО «Север» | Север");
  await panel.getByRole("button", { name: "Обезличить", exact: true }).click();
  const result = panel.getByRole("region", { name: "Результат обезличивания" });
  await expect(result).toBeVisible();
  const preview = result.getByLabel("Очищенный текст");
  await expect(preview).toContainText("PERSON_001");
  await expect(preview).toContainText("ORGANIZATION_001");
  await expect(preview).not.toContainText("Иванов");
  await expect(preview).not.toContainText("Север");
  const beforeSave = await (await request.get("/api/v1/knowledge")).json();
  expect(beforeSave.documents.filter(item => item.collectionId === collection.id)).toHaveLength(0);
  await result.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("sanitization-preview.png"), fullPage: false });
  const downloaded = page.waitForEvent("download");
  await result.getByRole("button", { name: "Скачать ZIP и отчёт" }).click();
  const archive = await downloaded;
  expect(archive.suggestedFilename()).toBe("sanitized-files.zip");
  const entries = unzipSync(await readFile(await archive.path()));
  expect(Object.keys(entries)).toEqual(["document_001.txt", "docs/sanitization-report.json"]);
  expect(strFromU8(entries["document_001.txt"])).toBe(await preview.textContent());
  expect(strFromU8(entries["docs/sanitization-report.json"])).not.toMatch(/Север|Иванов|ivanov/);
  await result.getByLabel("Коллекция для очищенных копий").selectOption(collection.id);
  await result.getByRole("button", { name: "Добавить очищенные копии" }).click();
  await expect(result).toContainText("Сохранено в коллекцию: 1 из 1");
  const snapshot = await (await request.get("/api/v1/knowledge")).json();
  const documents = snapshot.documents.filter(item => item.collectionId === collection.id);
  expect(documents).toHaveLength(1);
  expect(documents[0].name).toBe("document_001.txt");
  const saved = await (await request.get(`/api/v1/knowledge/documents/${documents[0].id}`)).json();
  expect(saved.content).toBe((await preview.textContent()).trim());
  expect(saved.sourceUri).toBe(null);
  expect(saved.isPublic).not.toBe(true);
  await panel.getByLabel("Исходный текст").fill("Другой исходный текст");
  await expect(result).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: "Обезличить данные", exact: true }).click();
  await expect(panel.getByLabel("Исходный текст")).toHaveValue("");
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("batch uploads sanitize JSON/CSV/DOCX, save JSON as text, and reject unsupported files visibly", async ({ page, request }, testInfo) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (["error", "warning"].includes(message.type())) errors.push(message.text()); });
  const created = await request.post("/api/v1/knowledge/collections", { data: { name: `Пакет ${testInfo.project.name}`, embeddingModel: "missing-embedding" } });
  const collection = await created.json();
  const docx = zipSync({ "word/document.xml": strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>person@example.org</w:t></w:r></w:p></w:body></w:document>'),
    "docProps/core.xml": strToU8("<author>Hidden Person</author>") });
  await page.goto("/#knowledge");
  await page.getByRole("button", { name: "Обезличить данные", exact: true }).click();
  const panel = page.getByRole("region", { name: "Обезличивание данных и файлов" });
  await panel.getByRole("radio", { name: "Файлы", exact: true }).check();
  await panel.getByLabel("Файлы для обработки").setInputFiles([
    { name: "Private.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ email: "person@example.org", company: "Private Company", count: 3 })) },
    { name: "Private.csv", mimeType: "text/csv", buffer: Buffer.from("email,company\nperson@example.org,Private Company\n") },
    { name: "Private.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: Buffer.from(docx) },
  ]);
  await panel.getByRole("button", { name: "Обезличить", exact: true }).click();
  const result = panel.getByRole("region", { name: "Результат обезличивания" });
  await expect(result).toBeVisible();
  const preview = result.getByLabel("Очищенный текст");
  expect(JSON.parse(await preview.textContent())).toEqual({ email: "EMAIL_001", company: "ORGANIZATION_001", count: 3 });
  await result.getByLabel("Просмотр файла").selectOption("1");
  await expect(preview).toContainText("EMAIL_001,ORGANIZATION_001");
  await result.getByLabel("Просмотр файла").selectOption("2");
  await expect(preview).toHaveText("EMAIL_001");
  await expect(result).toContainText("PDF/DOCX преобразован в TXT");
  await expect(result).not.toContainText("Hidden Person");
  await result.getByLabel("Коллекция для очищенных копий").selectOption(collection.id);
  await result.getByRole("button", { name: "Добавить очищенные копии" }).click();
  await expect(result).toContainText("Сохранено в коллекцию: 3 из 3");
  const snapshot = await (await request.get("/api/v1/knowledge")).json();
  expect(snapshot.documents.filter(item => item.collectionId === collection.id).map(item => item.name).sort()).toEqual(["document_001.json", "document_002.csv", "document_003.txt"]);
  await result.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("sanitization-batch.png"), fullPage: false });
  await panel.getByLabel("Файлы для обработки").setInputFiles({ name: "Private.xlsx", mimeType: "application/octet-stream", buffer: Buffer.from("unsupported") });
  await expect(result).toHaveCount(0);
  await panel.getByRole("button", { name: "Обезличить", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("Поддерживаются TXT");
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
  expect(errors).toEqual([]);
});
