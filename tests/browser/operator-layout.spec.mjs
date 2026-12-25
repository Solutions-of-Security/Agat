import { fixturePort } from "./fixture-port.mjs";
import { test, expect } from "@playwright/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../apps/coordinator/dist/config.js";
import { AgatStore } from "../../apps/coordinator/dist/database.js";
import { LocalIdentityProvider } from "../../apps/coordinator/dist/local-identities.js";
import { enterLocalIdentity, withLocalIdentityScope } from "../../apps/coordinator/dist/local-identity-context.js";
import { scopesForRoles } from "../../apps/coordinator/dist/local-identity-contract.js";
import { createCoordinatorServer } from "../../apps/coordinator/dist/server.js";

test.use({ actionTimeout: 7000, reducedMotion: "reduce", locale: "ru-RU" });

const routes = {
  overview: "Обзор", runs: "Запуски", approvals: "Согласования", knowledge: "Знания",
  agents: "Агенты", processes: "Процессы", evals: "Качество", nodes: "Узлы",
  models: "Модели", fleet: "Система и HA", tools: "Инструменты MCP", a2a: "Обмен A2A",
};
const shared = ["overview", "runs", "approvals", "knowledge"];
const work = [...shared, "evals", "tools", "a2a"];
const grants = {
  admin: Object.keys(routes), designer: [...work, "agents", "processes"],
  auditor: [...work, "nodes", "fleet"], viewer: shared, operator: work,
};
const button = (root, name) => root.getByRole("button", { name, exact: true });

function populate(store) {
  const long = "РегионПодразделение".repeat(4).slice(0, 71);
  const agent = store.createAgent({ name: "Проверка " + long, role: "Редактор", model: "smoke-model", systemPrompt: "Проверить число." });
  const runs = [42, 24].map(number => store.createRun({ name: "Сводка " + number + " " + long, input: "Архив, февраль, " + (number === 42 ? "15" : "12") + " обращений",
      agentIds: [agent.id], approvalRequired: true }));
  store.createKnowledgeCollection({ name: "Ведомость " + long, embeddingModel: "embeddinggemma" });
  const dataset = store.createEvalDataset({ name: "Сверка " + long, description: long,
    examples: [{ input: "Сколько принято обращений в феврале?", requiredTerms: ["12"] }] });
  const node = (id, type, name, x, y, config = {}) => ({ id, type, name, position: { x, y }, config });
  const graph = { nodes: [
    node("start", "start", "Начало", 0, 100),
    node("check", "condition", "Есть расхождения?", 280, 100,
      { condition: { source: "last_output", operator: "contains", value: "отказ", caseSensitive: false } }),
    node("approve", "approval", "Проверка " + long, 570, 0),
    node("skip", "transform", "Сохранить", 570, 340, { template: "Нет расхождений" }),
    node("end", "end", "Готово", 900, 100),
  ], edges: [["start", "check"], ["check", "approve", "true"], ["check", "skip", "false"], ["approve", "end"], ["skip", "end"]]
    .map(([source, target, branch = "default"]) => ({ id: source + "-" + target, source, target, branch })) };
  const process = store.createProcess({ name: "Разбор " + long, graph });
  return { dataset, process, firstRunId: runs[0].id };
}

async function measure(page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === "visible";
    const buttons = [...document.querySelectorAll(".bottom-nav > button")].filter(visible);
    const label = el => [el.localName, ...el.classList].join(".").slice(0, 75);
    const describe = el => label(el.parentElement) + " > " + label(el);
    const smallTargets = new Set(), scaledTargets = new Set(), smallText = new Set();
    for (const element of document.querySelectorAll("#main-content *, .topbar *, .sidebar *, .bottom-nav *")) {
      if (!visible(element)) continue;
      if (element.matches("button,a[href],input,textarea,select,summary,[role=button]")) {
        const target = element.matches("input[type=radio],input[type=checkbox]") ? element.labels[0] ?? element : element;
        const rect = target.getBoundingClientRect();
        if (rect.width < 43.99 || rect.height < 43.99) {
          const targets = element.closest(".react-flow__viewport") ? scaledTargets : smallTargets;
          targets.add(describe(element.parentElement) + " > " + label(element) + " " + Math.round(rect.width) + "×" + Math.round(rect.height));
        }
      }
      const counterOrNote = element.matches(".approval-queue > header p, .section-header p, .agent-results-count, .muted, .page-title__action-stack p");
      const body = !counterOrNote && element.matches(
        "main.section-page p, main.section-page li, .approval-queue__source, .approval-decision textarea, .approval-decision button, .node-list__empty p, .ha-alert, .agent-card__title h2"
      );
      if ([...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())
        && parseFloat(getComputedStyle(element).fontSize) < (body ? 14 : 12)) smallText.add(describe(element) + " " + getComputedStyle(element).fontSize);
    }
    const pageWidth = document.documentElement.clientWidth;
    const wide = [...document.querySelectorAll("#main-content *")].filter(el => {
      if (!visible(el) || el.getBoundingClientRect().right < pageWidth + 1) return false;
      return true;
    }).map(el => describe(el) + " " + Math.round(el.getBoundingClientRect().right)).slice(0, 8);
    const clipped = [];
    for (const el of document.querySelectorAll(".approval-decision__actions, .approval-queue__source, .agent-directory-row__main, .agent-card__title h2, .registry-version__head, .evals-summary > div, .stage__copy")) {
      if (!visible(el)) continue;
      if (el.scrollWidth > el.clientWidth + 1) clipped.push(describe(el) + " " + el.scrollWidth + "/" + el.clientWidth);
    }
    return { clipped, width: innerWidth, height: innerHeight, documentWidth: document.documentElement.scrollWidth, wide,
      bottomItems: buttons.length, rows: new Set(buttons.map(el => Math.round(el.getBoundingClientRect().top))).size,
      smallTargets: [...smallTargets], scaledTargets: [...scaledTargets], smallText: [...smallText] };
  });
}

async function tabTo(page, target, backwards = false) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 42; i++) {
    if (await target.evaluate(el => el === document.activeElement)) return;
    await page.keyboard.press(backwards ? "Shift+Tab" : "Tab");
  }
  await expect(target).toBeFocused();
}

async function rejectWithKeyboard(page, store, origin, runId, isMobile, info) {
  // Landscape phone and a narrow desktop layout (the CSS viewport of 1280×720 at 200%).
  let width = isMobile ? 844 : 640;
  await page.setViewportSize({ width, height: isMobile ? 390 : 360 });
  await page.goto(origin + "/#approvals");
  const main = page.locator("main#approvals");
  const queue = main.locator(".approval-queue__item");
  await expect(queue).toHaveCount(2);
  await tabTo(page, queue.filter({ hasText: "Сводка 42" }));
  await page.keyboard.press("Enter");
  await expect(main.locator(".approval-detail__header")).toContainText("Сводка 42");
  const targetUrl = page.url();
  expect(targetUrl).toContain("#approvals/" + runId + "/stage");
  await expect(main.locator(".approval-detail__back")).toBeFocused();
  const reject = button(main, "Отклонить");
  await tabTo(page, reject);
  await page.keyboard.press("Enter");
  const reason = main.getByRole("textbox", { name: /Причина отклонения/ });
  const confirm = button(main, "Подтвердить отклонение");
  const submit = async () => {
    await expect(reason).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(button(main, "Отмена")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(confirm).toBeFocused();
    await expect(confirm).toBeInViewport();
    await expect.poll(() => confirm.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
    await page.keyboard.press("Enter");
  };
  const history = () => store.listApprovalHistory("default", new URLSearchParams()).items;
  await submit();
  await expect(main.getByRole("alert")).toHaveText("Укажите причину отклонения");
  await expect(reason).toBeFocused();
  expect(history()).toHaveLength(0);
  if (isMobile) {
    width = 390;
    await page.setViewportSize({ width, height: 844 });
    await expect(main.locator(".approval-decision__actions")).toHaveCSS("position", "sticky");
  }
  const message = "В сводке 15 обращений, в реестре 12";
  await page.keyboard.insertText(message);
  await expect(reason).toBeInViewport();
  expect((await measure(page)).documentWidth).toBeLessThanOrEqual(width);
  await page.screenshot({ path: info.outputPath("reject-" + width + ".png"), scale: "css" });
  await submit();
  await expect(main.locator(".approval-resolution--rejected")).toBeVisible();
  expect(history()).toEqual([expect.objectContaining({ runId, reason: message, status: "rejected" })]);
  await expect(main.locator(".approval-resolution--rejected")).toBeFocused();
  await tabTo(page, main.locator(".approval-detail__back"), true);
  await page.keyboard.press("Enter");
  await expect(main.locator(".approval-queue__item--pending")).toHaveCount(1);
  await expect(main.locator(".approval-queue__item--pending")).toContainText("Сводка 24");
  await expect(main.locator(".approval-queue__item--rejected")).toBeFocused();
  await tabTo(page, main.getByRole("link", { name: "Журнал решений" }), true);
  await page.keyboard.press("Enter");
  const journal = page.getByRole("region", { name: "История согласований" });
  await expect(journal.locator("summary")).toHaveCount(1);
  await expect(journal.locator("summary")).toContainText("Сводка 42");
  await tabTo(page, journal.locator("summary"));
  await page.keyboard.press("Enter");
  await expect(journal.getByText(message)).toBeVisible();
  expect((await measure(page)).documentWidth).toBeLessThanOrEqual(width);
  // A previously resolved or missing request must not redirect to a pending neighbour.
  await page.goto(targetUrl);
  await page.reload();
  await expect(main.locator(".approval-resolution--rejected")).toContainText(message);
  await expect(button(main, "Отклонить")).toHaveCount(0);
  for (const link of [targetUrl + "-unknown", targetUrl.replace(runId, "missing-run"), origin + "/#approvals/missing-run"]) {
    await page.goto(link);
    await expect(main.getByRole("heading", { name: "Запрос недоступен" })).toBeVisible();
    await expect(main.locator(".approval-decision")).toHaveCount(0);
    await button(main, "Все согласования").press("Enter");
    await expect(main.locator(".approval-queue__item--pending")).toBeVisible();
  }
  expect(history()).toHaveLength(1);
}

async function checkDiagramFit(page) {
  // React Flow measures nodes and applies the viewport on separate animation frames.
  await expect.poll(() => page.locator(".process-page").evaluate(layout => {
    if (!layout.querySelector(".react-flow__controls")) return { count: 0, outside: [] };
    const rail = layout.querySelector(".process-editor-bar").getBoundingClientRect();
    const zoom = layout.querySelector(".react-flow__controls").getBoundingClientRect();
    const canvas = layout.querySelector(".react-flow").getBoundingClientRect();
    const tiles = [...layout.querySelectorAll(".process-node--tile")];
    return {
      count: tiles.length,
      outside: tiles.flatMap(tile => {
        const { top, bottom, left, right, width } = tile.getBoundingClientRect();
        const covered = bottom > zoom.top && left < zoom.right && right > zoom.left;
        return top < rail.bottom - 1 || bottom > canvas.bottom + 1 || covered || left < canvas.left - 1 || right > canvas.right + 1 || !width
          ? [{ id: tile.closest("[data-id]")?.dataset.id, top, bottom, left, right, range: [rail.bottom, zoom.top, canvas.left, canvas.right], viewport: [innerWidth, innerHeight] }]
          : [];
      }),
    };
  })).toEqual({ count: 5, outside: [] });
}

async function checkOutline(page, canDesign, info, screenshot) {
  const trigger = button(page, "Шаги и связи");
  const dialog = page.getByRole("dialog", { name: "Шаги и связи" });
  const graph = button(page, "Граф");
  if (await graph.getAttribute("aria-pressed") === "false") {
    await expect(page.locator(".step-list li")).toHaveCount(5);
    await graph.click();
  }
  if (page.viewportSize().width < 1200) await button(page, "Показать схему целиком").click();
  const misses = await page.locator(".process-editor-bar button:enabled, .react-flow__controls button:enabled").evaluateAll(elements =>
    elements.filter(el => {
      const rect = el.getBoundingClientRect();
      return rect.width < 44 || rect.height < 44 || rect.bottom > innerHeight || !el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.bottom - 3));
    }).map(el => el.getAttribute("aria-label") || el.title));
  expect.soft(misses).toEqual([]);
  const layout = page.locator(".process-page");
  await expect(layout.locator(".process-executions-toggle")).toBeInViewport({ ratio: 0.99 });
  await checkDiagramFit(page);
  const size = page.viewportSize();
  if (size.width === 1440) {
    const transform = () => layout.locator(".react-flow__viewport").evaluate(el => {
      const { a, e, f } = new DOMMatrix(getComputedStyle(el).transform);
      return { zoom: a, x: e, y: f };
    });
    const zoom = async () => (await transform()).zoom;
    const resizeManual = async height => {
      const before = await transform();
      const previous = await layout.locator(".react-flow").boundingBox();
      await page.setViewportSize({ width: size.width, height });
      await expect.poll(async () => (await layout.locator(".react-flow").boundingBox()).height).not.toBe(previous.height);
      // Wait through the ResizeObserver, fit request and React Flow's node queue.
      await page.evaluate(async () => {
        for (let i = 0; i < 5; i++) await new Promise(done => requestAnimationFrame(done));
      });
      expect(await transform()).toEqual(before);
    };
    const initial = await zoom();
    await button(layout, "Увеличить схему").click();
    await expect.poll(zoom).toBeGreaterThan(initial);
    await resizeManual(800);
    await button(layout, "Показать схему целиком").click();
    await checkDiagramFit(page);
    const fitted = await zoom();
    await layout.locator(".react-flow__minimap-svg").hover();
    await page.mouse.wheel(0, -160);
    await expect.poll(zoom).toBeGreaterThan(fitted);
    await resizeManual(820);
    await button(layout, "Показать схему целиком").click();
    await checkDiagramFit(page);
    const beforePan = await transform();
    await layout.locator(".react-flow__pane").hover({ position: { x: 15, y: 15 } });
    await page.mouse.wheel(0, 100);
    await expect.poll(async () => (await transform()).y).not.toBe(beforePan.y);
    await resizeManual(780);
    await button(layout, "Показать схему целиком").click();
    await checkDiagramFit(page);
    await layout.locator(".react-flow__pane").click({ position: { x: 15, y: 15 } });
    for (const height of [680, size.height]) {
      await page.setViewportSize({ width: size.width, height });
      await expect.poll(() => page.evaluate(() => innerHeight)).toBe(height);
      await expect(layout.locator(".process-executions-toggle")).toBeInViewport({ ratio: 0.99 });
      await checkDiagramFit(page);
    }
    await expect.poll(zoom).toBeCloseTo(initial);
    await button(layout, "Увеличить схему").click();
    await expect.poll(zoom).toBeGreaterThan(initial);
    await layout.getByRole("tab", { name: "Выполнения", exact: true }).click();
    await layout.getByRole("tab", { name: "Схема", exact: true }).click();
    await checkDiagramFit(page);
    await layout.getByRole("button", { name: "Увеличить схему", exact: true }).click();
    await expect.poll(zoom).toBeGreaterThan(initial);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(layout.locator(".step-list li")).toHaveCount(5);
    await graph.click();
    await button(layout, "Показать схему целиком").click();
    const columns = () => layout.locator(".process-node--tile").evaluateAll(nodes =>
      new Set(nodes.map(node => Math.round(node.getBoundingClientRect().left))).size);
    await expect.poll(columns).toBe(1);
    await checkDiagramFit(page);
    await page.setViewportSize(size);
    await expect.poll(columns).toBe(4);
    await expect.poll(zoom).toBeCloseTo(initial);
    await checkDiagramFit(page);
  }
  await page.locator("#process-workspace-panel-schema").focus();
  await page.keyboard.press("Tab");
  await expect(button(layout, "Список")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(graph).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(button(dialog, "Закрыть список шагов")).toBeFocused();
  await expect(dialog.locator(".process-outline__node")).toHaveCount(5);
  await expect(dialog.locator(".process-outline__edge")).toHaveCount(5);
  await expect(dialog.locator(".process-outline__edge").filter({ hasText: "да →" })).toContainText("Проверка");
  await expect(dialog.locator(".process-outline__edge").filter({ hasText: "нет →" })).toContainText("Сохранить");
  await expect(dialog.getByRole("button", { name: /^Вставить шаг после/ })).toHaveCount(canDesign ? 5 : 0);
  const { smallTargets, smallText } = await measure(page);
  expect.soft(smallTargets).toEqual([]);
  expect.soft(smallText).toEqual([]);
  expect.soft(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  if (screenshot) await page.screenshot({ path: info.outputPath(screenshot), scale: "css" });
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(dialog.locator(".process-outline__node").first()).toBeFocused();
  const choose = dialog.locator(".process-outline__node").filter({ hasText: "Есть расхождения?" });
  await tabTo(page, choose);
  await page.keyboard.press("Enter");
  const close = button(page, "Закрыть настройки");
  await expect(close).toBeFocused();
  await expect(page.locator(".process-inspector h2")).toHaveText("Есть расхождения?");
  if (size.width >= 1280) await checkDiagramFit(page);
  await page.keyboard.press("Enter");
  await expect(trigger).toBeFocused();
  return { nodes: 5, connections: 5, canDesign, misses };
}

async function insertFromOutline(page, store, processId) {
  const original = store.getProcess(processId).draftGraph;
  await button(page, "Шаги и связи").press("Enter");
  const outline = page.getByRole("dialog", { name: "Шаги и связи" });
  const insert = outline.getByRole("button", { name: /Вставить шаг после .*нет →/ });
  await tabTo(page, insert);
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Поиск шага")).toBeFocused();
  const picker = page.getByRole("dialog", { name: "Добавление шага" });
  await page.keyboard.press("Shift+Tab");
  await expect(picker.getByRole("button").last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Поиск шага")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(button(page, "Шаги и связи")).toBeFocused();
  expect(store.getProcess(processId).draftGraph).toEqual(original);
  await page.keyboard.press("Enter");
  await tabTo(page, insert);
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Поиск шага")).toBeFocused();
  await page.keyboard.insertText("Преобразование");
  await page.keyboard.press("Enter");
  await expect(button(page, "Закрыть настройки")).toBeFocused();
  await expect.poll(() => store.getProcess(processId).draftGraph.nodes.length).toBe(6);
  const graph = store.getProcess(processId).draftGraph;
  const next = graph.edges.find(edge => edge.source === "check" && edge.branch === "false").target;
  expect(graph.nodes.find(node => node.id === next)?.type).toBe("transform");
  expect(graph.edges).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: "check", target: "approve", branch: "true" }),
    expect.objectContaining({ source: next, target: "skip", branch: "default" }),
  ]));
  expect(graph.edges).toHaveLength(6);
  expect(graph.edges.slice(0, 5).map(edge => edge.id)).toEqual(original.edges.map(edge => edge.id));
  for (const node of original.nodes) {
    expect(graph.nodes.find(candidate => candidate.id === node.id).position).toEqual(node.position);
  }
  for (const [index, node] of graph.nodes.entries()) {
    for (const other of graph.nodes.slice(index + 1)) {
      expect(Math.abs(node.position.x - other.position.x) >= 208 || Math.abs(node.position.y - other.position.y) >= 124).toBe(true);
    }
  }
}

async function checkMenu(page, allowed) {
  const mobile = page.locator(".bottom-nav");
  const more = mobile.locator("[aria-controls='mobile-navigation-sheet']");
  const isMobile = await mobile.isVisible();
  const nav = isMobile ? mobile : page.locator(".sidebar__nav");
  await expect(nav).toBeVisible();
  const toggle = nav.locator(".sidebar__group-toggle");
  if (isMobile && await more.count()) {
    await more.press("Enter");
    await expect(button(page, "Закрыть меню")).toBeFocused();
  } else if (!isMobile && await toggle.count() && await toggle.getAttribute("aria-expanded") === "false") {
    await toggle.press("Enter");
  }
  const labels = await page.locator(isMobile ? ".bottom-nav button:visible,.mobile-navigation-section button:visible" :
    ".sidebar__link:visible").evaluateAll(items => items.map(item =>
      [...item.querySelectorAll("span:not(.pending-count)")].map(span => span.textContent).join("") || item.innerText));
  expect([...new Set(labels.map(s => s.trim()).filter(s => s !== "Ещё"))].sort()).toEqual(allowed.map(key => routes[key]).sort());
  if (isMobile && await more.count()) {
    await page.keyboard.press("Shift+Tab");
    await expect(page.locator(".mobile-navigation-sheet button").last()).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(button(page, "Закрыть меню")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
  }
}

test("a stale legacy key can be replaced before the overview is loaded", async ({ page }) => {
  // The smoke server accepts loopback, but rejects a stale saved admin token.
  await page.addInitScript(() => localStorage.setItem("agat.admin-token.v1", "invalid-synthetic-token"));
  await page.goto("/");
  const prompt = page.locator(".admin-token-dialog[open]");
  await expect(prompt).toBeVisible();
  await button(prompt, "Отмена").click();
  await button(page, "Повторить").click();
  await expect(page.locator("main#overview")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("agat.admin-token.v1"))).toBeNull();
});

test("all local roles can use the populated operator workspace at supported widths", async ({ browser, isMobile }, info) => {
  test.setTimeout(150_000);
  const directory = await mkdtemp(path.join(os.tmpdir(), "agat-layout-"));
  const port = fixturePort();
  const origin = "http://127.0.0.1:" + port;
  const store = new AgatStore(":memory:", { seedDemo: false, credentialsKey: "synthetic-layout-only", artifactsDir: directory });
  const provider = new LocalIdentityProvider(store.db, origin);
  const shutdown = new AbortController();
  const server = createCoordinatorServer({ ...loadConfig(), host: "127.0.0.1", port, authMode: "local", deploymentProfile: "lite",
    localAuthOrigin: origin, serveWeb: true, webDistPath: fileURLToPath(new URL("../../apps/web/dist", import.meta.url)), adminToken: "",
    oidcEnabled: false, temporalEnabled: false, mcpEnabled: false, a2aEnabled: false, sandboxEnabled: false,
    localWorkerLauncherEnabled: false, allowedOrigins: [origin] }, store, undefined, undefined, undefined, undefined, undefined, shutdown.signal);
  const measurements = [];
  try {
    const owner = provider.bootstrap("layout-owner");
    const { dataset, process: processDefinition, firstRunId } = withLocalIdentityScope(() => {
      enterLocalIdentity(provider.verify(owner.token));
      return populate(store);
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    for (const [role, allowed] of Object.entries(grants)) {
      const principal = provider.createPrincipal({ username: "layout-" + role, kind: "user", roles: [role], projectIds: ["default"] });
      const key = provider.issueCredential(principal.subject, { label: "Layout test", purpose: "personal", application: "agat-web",
        roles: [role], scopes: scopesForRoles([role]), projectIds: ["default"], expiresAt: new Date(Date.now() + 3600000).toISOString() });
      const context = await browser.newContext({ isMobile, hasTouch: isMobile, locale: "ru-RU", reducedMotion: "reduce", serviceWorkers: "block" });
      const page = await context.newPage();
      const errors = [];
      const workers = [];
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (path.endsWith("/local-workers") || (!allowed.includes("processes") && path.endsWith("/process-templates"))
          || (role !== "admin" && path.endsWith("/settings/data-policy"))) workers.push(path);
      });
      page.on("response", response => {
        if (response.status() >= 400 && response.status() !== 401) errors.push(response.status() + " " + new URL(response.url()).pathname);
      });
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => { if (message.type() === "error" && !/status of 401/.test(message.text())) errors.push(message.text()); });
      try {
        if (role === "viewer") {
          // Simulate a truncated profile response before permissions are known.
          await page.route("**/auth/me", route => route.fulfill({ status: 200, body: "{", contentType: "application/json" }), { times: 1 });
        }
        await page.goto(role === "viewer" ? origin + "/#processes?packId=internal-report" : origin);
        await page.getByLabel("Персональный ключ", { exact: true }).fill(key.token);
        await button(page, "Войти").click();
        if (role === "viewer") await button(page, "Повторить").click();
        await expect(page.locator("main#overview")).toBeVisible();
        for (const [width, height] of isMobile ? [[390, 844], [768, 1024]] : [[1280, 720], [1440, 900]]) {
          await page.setViewportSize({ width, height });
          await checkMenu(page, allowed);
          for (const view of allowed) await test.step(role + " " + width + " " + view, async () => {
            const suffix = view === "processes" ? "?processId=" + processDefinition.id : "";
            await page.goto(origin + "/#" + view + suffix);
            const main = page.locator(view === "processes" ? "main.process-page" : "main#" + view);
            await expect(main).toBeVisible();
            if (view === "overview") {
              await expect(button(main, "Все агенты")).toHaveCount(allowed.includes("agents") ? 1 : 0);
              await expect(main.getByRole("button", {name: /Узлы онлайн/})).toHaveCount(allowed.includes("nodes") ? 1 : 0);
              if (["viewer", "auditor"].includes(role)) await expect(main.locator(".quick-task")).toHaveCount(0);
            }
            if (view === "nodes") await expect(main.locator("#worker-setup")).toContainText("администратору всех проектов");
            if (view === "models") {
              await button(main, "Правила выбора").click();
              await expect(main.locator(".model-router-fields select")).toBeDisabled();
              await expect(main.locator(".model-router-card button[type=submit]")).toHaveCount(0);
            }
            if (view === "tools") await expect(button(main, "Блокировать все вызовы")).toHaveCount(0);
            if (view === "evals") {
              const datasets = main.getByRole("tab", { name: /Наборы/ });
              await datasets.press("Enter");
              await expect(main.getByRole("heading", { name: dataset.name, exact: true })).toBeVisible();
            }
            if (view === "processes") await expect(main.getByRole("button", { name: /Есть расхождения/ }).first()).toBeAttached();
            if (view === "approvals") {
              await expect(main.locator(".approval-queue__item")).toHaveCount(2);
              expect((await measure(page)).clipped).toEqual([]);
              await main.locator(".approval-queue__item").filter({ hasText: "Сводка 42" }).press("Enter");
              if (role === "admin" && width === 1280) {
                await main.getByRole("searchbox").fill("24");
                await expect(main.locator(".approval-detail__header")).toContainText("Сводка 24");
                await expect(page).toHaveURL(/#approvals$/);
                await main.getByRole("searchbox").fill("");
                await main.locator(".approval-queue__item").filter({ hasText: "Сводка 42" }).press("Enter");
              }
              if (role === "admin" || role === "operator") await expect(button(main, "Отклонить")).toBeVisible();
              else {
                await expect(main.locator(".approval__readonly")).toBeVisible();
                await expect(button(main, "Отклонить")).toHaveCount(0);
              }
            }
            const metrics = await measure(page);

            expect.soft(metrics.width).toBe(width);
            expect.soft(metrics.documentWidth).toBeLessThanOrEqual(width);
            expect.soft(metrics.clipped).toEqual([]);
            expect.soft(metrics.smallText).toEqual([]);
            expect.soft(metrics.smallTargets).toEqual([]);
            expect.soft(metrics.rows).toBeLessThanOrEqual(1);
            expect.soft(metrics.bottomItems).toBeLessThanOrEqual(5);
            if (role === "admin" && (["evals", "processes", "approvals"].includes(view) || metrics.documentWidth > width)) {
              await page.screenshot({ path: info.outputPath(view + "-" + width + ".png"), scale: "css", animations: "disabled" });
            }
            const outline = view === "processes"
              ? await checkOutline(page, true, info, role === "admin" ? "outline-" + width + ".png" : null) : undefined;
            measurements.push({ role, view, viewport: width, ...metrics, outline });
          });
        }
        if (role !== "admin") {
          await page.goto(origin + "/#models");
          await expect(page.locator("main#overview")).toBeVisible();
          await expect(page.locator("#models")).toHaveCount(0);
          if (!allowed.includes("processes")) {
            await page.goto(origin + "/#processes?packId=internal-report");
            await expect(page).toHaveURL(/#overview$/);
            await expect(page.locator("dialog[open]")).toHaveCount(0);
            if (allowed.includes("tools")) {
              await page.goto(origin + "/#tools?credentials=1");
              await expect(page.locator("main#tools")).toBeVisible();
              await expect(page.locator(".credentials-dialog[open]")).toHaveCount(0);
            }
          }
        }
        if (role === "operator") await rejectWithKeyboard(page, store, origin, firstRunId, isMobile, info);
        expect.soft(workers).toEqual([]);
        expect.soft(errors).toEqual([]);
      } catch (error) {
        if (await page.locator(".app-shell").count()) await page.screenshot({ path: info.outputPath(role + "-failure.png") });
        throw error;
      } finally { await context.close(); }
    }
    expect(measurements.length).toBe(82);

    // The same project role can have different operations on each personal key.
    const designer = provider.createPrincipal({ username: "limited", kind: "user", roles: ["designer"], projectIds: ["default"] });
    for (const capability of ["run", "design"]) {
      const key = provider.issueCredential(designer.subject, { label: capability, purpose: "personal", application: "agat-web",
        roles: ["designer"], scopes: ["read", capability], projectIds: ["default"], expiresAt: new Date(Date.now() + 3600000).toISOString() });
      const context = await browser.newContext({ isMobile, viewport: { width: isMobile ? 390 : 1280, height: 844 } });
      try {
        const page = await context.newPage();
        await page.goto(origin + "/#agents");
        await page.getByLabel("Персональный ключ", { exact: true }).fill(key.token);
        await button(page, "Войти").click();
        await expect(page.locator("main#agents")).toBeVisible();
        await expect(button(page.locator("main"), "Новый агент")).toBeEnabled({ enabled: capability === "design" });
        await expect(page.locator(".agent-run-action").first()).toBeEnabled({ enabled: capability === "run" });
        await page.goto(origin + "/#processes?processId=" + processDefinition.id + "&nodeId=check");
        await expect(page.locator(".process-inspector")).toBeVisible();
        await expect(button(page, "Опубликовать")).toBeEnabled({ enabled: capability === "design" });
        await expect(page.locator(".process-delete-step")).toBeEnabled({ enabled: capability === "design" });
        await button(page, "Закрыть настройки").press("Enter");
        if (isMobile) {
          await expect(page.locator(".step-list li")).toHaveCount(5);
          await expect(page.locator(".step-list__add").first()).toBeVisible({ visible: capability === "design" });
          await button(page, "Граф").click();
        }
        const branches = page.locator(".process-edge-controls > span");
        await expect(branches.filter({ hasText: /^да$/ })).toBeVisible();
        await expect(branches.filter({ hasText: /^нет$/ })).toBeVisible();
        await expect(page.locator(".process-edge-controls > button").first()).toBeVisible({ visible: capability === "design" });
        if (capability === "run") await checkOutline(page, false, info);
        else await insertFromOutline(page, store, processDefinition.id);
        await page.goto(origin + "/#tools?credentials=1");
        await expect(page.locator("main#tools")).toBeVisible();
        await expect(page.locator(".credentials-dialog[open]")).toHaveCount(0);
        await expect(button(page, "Секреты")).toHaveCount(0);
        await button(page, "Правила доступа").click();
        await expect(button(page, "Проверить изменения")).toHaveCount(1);
      } finally { await context.close(); }
    }
  } finally {
    const evidence = info.outputPath("operator-layout.json");
    await writeFile(evidence, JSON.stringify(measurements, null, 2));
    await info.attach("operator-layout", { path: evidence, contentType: "application/json" });
    shutdown.abort();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
