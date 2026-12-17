import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("report setup starts in an empty project and offers a safe example and a manual handoff", async ({page, request}, info) => {
  const id = "setup-" + info.project.name + "-" + info.repeatEachIndex;
  const name = "Тестовый проект " + id;
  expect((await request.post("/api/v1/projects", {data: {id, name}})).ok()).toBeTruthy();
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {configurable: true, value: {
    writeText: async text => {
      if (!window.allowCopy) throw new Error("clipboard unavailable");
      window.copied = text;
    },
  }}));
  await page.goto("/#runs");
  await page.getByLabel("Активный проект").selectOption(id);
  const open = page.getByRole("button", {name: "Отчёты", exact: true});
  await open.click();
  const dialog = page.getByRole("dialog", {name: "Отчёты по документам", exact: true});
  await expect(dialog.getByRole("heading", {name: "Документы", exact: true})).toBeVisible();
  await expect(dialog.locator('[aria-current="step"]')).toContainText("Создайте коллекцию");
  const fits = async () => {
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  };
  await fits();
  await page.screenshot({path: info.outputPath("setup.png")});
  await dialog.getByText("Попробовать на учебной таблице", {exact: true}).click();
  await expect(dialog.getByText("Используйте отдельный учебный проект.", {exact: true})).toBeVisible();
  await expect(dialog.getByText(/нельзя сменить модель или набор коллекций/)).toBeVisible();
  await expect(dialog.getByText(/Переключить на v4/)).toBeVisible();
  const download = page.waitForEvent("download");
  await dialog.getByRole("link", {name: "Скачать пример CSV", exact: true}).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("requests.csv");
  expect(createHash("sha256").update(readFileSync(await file.path())).digest("hex"))
    .toBe("2103514f153f878c21412f9572d05d30e954053a777cdad5dee1e5ad31718c38");
  await expect(dialog.getByText(/Ожидается рост на 25/)).toBeVisible();
  await fits();
  await dialog.getByText("Передать вопрос администратору", {exact: true}).click();
  const note = dialog.getByLabel("Описание для администратора");
  expect(await note.inputValue()).not.toContain(id);
  expect(await note.inputValue()).not.toContain(name);
  await dialog.getByRole("button", {name: "Скопировать описание"}).click();
  await expect(note).toBeFocused();
  await expect(dialog.getByRole("status")).toHaveText("Скопируйте выделенный текст вручную.");
  await fits();
  await page.screenshot({path: info.outputPath("handoff.png")});
  expect(await note.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length)).toBe(true);
  await page.evaluate(() => { window.allowCopy = true; });
  await dialog.getByRole("button", {name: "Скопировать описание"}).click();
  await expect(dialog.getByRole("status")).toHaveText("Текст скопирован.");
  expect(await page.evaluate(() => window.copied)).toBe(await note.inputValue());
  await dialog.getByRole("link", {name: "Открыть знания"}).click();
  await expect(page).toHaveURL(/#knowledge$/);
  await expect(page.getByRole("button", {name: "Коллекция", exact: true})).toBeVisible();
  await page.goto("/#runs");
  await open.click();
  await dialog.getByRole("link", {name: "Выбрать пакет"}).click();
  await expect(page).toHaveURL(/#processes\?packId=internal-report$/);
  const installer = page.getByRole("dialog", {name: "Новый процесс"});
  await installer.getByLabel("Версия пакета").selectOption("4");
  await expect(installer.getByText(/После установки v4 модель и набор коллекций этой версии изменить нельзя/)).toBeVisible();
  await installer.getByRole("button", {name: "Закрыть", exact: true}).click();
  await expect(page).toHaveURL(/#processes$/);
  await page.reload();
  await expect(page.getByRole("heading", {name: "Процессы", level: 1})).toBeVisible();
  await expect(installer).toHaveCount(0);
  for (const path of ["#/processes", "#processes/"]) {
    await page.goto("/" + path + "?packId=internal-report&tab=readiness");
    await expect(installer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(installer).toHaveCount(0);
    expect(new URL(page.url()).hash).toBe(path + "?tab=readiness");
  }
});
