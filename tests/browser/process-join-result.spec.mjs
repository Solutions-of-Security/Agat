import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { routedTest, test } from "./isolated-coordinator.mjs";

function start(store, input) {
  const nodes = [
    ["start", "start", {}], ["fork", "parallel_fork", {}],
    ["left", "transform", {template: "left:{{ input }}"}],
    ["right", "transform", {template: "right:{{ input }}"}],
    ["join", "parallel_join", {forkId: "fork"}], ["end", "end", {}],
  ].map(([id, type, config], index) => ({id, type, config, name: id, position: {x: index * 200, y: 0}}));
  const edges = [["start", "fork"], ["fork", "left"], ["fork", "right"], ["left", "join"], ["right", "join"], ["join", "end"]]
    .map(([source, target]) => ({id: source + "-" + target, source, target, branch: "default"}));
  const process = store.createProcess({name: "Параллельная сводка " + input, graph: {nodes, edges}});
  store.publishProcess(process.id);
  const {runId} = store.startProcess(process.id, {input, resultDestination: "artifacts"});
  const text = store.getRun(runId).process.result.text;
  expect(JSON.parse(text)).toEqual([{branch: "fork-left", output: "left:" + input}, {branch: "fork-right", output: "right:" + input}]);
  return {runId, text};
}

test("the displayed join and the downloaded answer match the stored process artifact", async ({page, recovery}, info) => {
  const {store, base, adminToken} = recovery;
  const {runId, text} = start(store, "Договор-123");
  const artifact = store.listRunArtifacts(runId).find(item => item.kind === "result");
  expect(artifact.name).toBe("result.md");
  const response = await page.request.get(base + "/api/v1/artifacts/" + artifact.id + "/download", {
    headers: {"x-agat-admin-token": adminToken},
  });
  expect(response.ok()).toBe(true);
  expect(await response.text()).toBe(text);
  await page.goto(base + "/#runs/" + runId);
  const result = page.locator("#run-result");
  await expect(result).toContainText("Итог процесса после объединения ветвей");
  await result.getByRole("button", {name: "Исходный текст"}).click();
  await expect(result).toContainText(text);
  const [download] = await Promise.all([
    page.waitForEvent("download"), result.getByRole("button", {name: "Скачать", exact: true}).click(),
  ]);
  expect(download.suggestedFilename()).toBe("result.md");
  expect(await readFile(await download.path(), "utf8")).toBe(text);
  await page.reload();
  await expect(result).toContainText("left:Договор-123");
  await expect(result).toContainText("right:Договор-123");
  await result.screenshot({path: info.outputPath("combined-result.png"), scale: "css"});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});

routedTest("incomplete and mismatched answers never expose a branch as the final result", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {runId} = start(store, "Заявка-90");
  let reads = 0;
  await page.route("**/api/v1/runs/" + runId, async route => {
    const run = store.getRun(runId);
    reads++;
    if (reads === 1) return route.fulfill({status: 503, json: {error: "недоступно"}});
    if (reads === 2) run.process.instanceId = "another";
    if (reads === 3) run.process.version++;
    if (reads === 4) delete run.process.result.text;
    if (reads <= 4) return route.fulfill({json: run});
    await route.continue();
  });
  await page.goto(base + "/#runs/" + runId);
  const result = page.locator("#run-result");
  for (let i = 1; i <= 4; i++) {
    await expect(result.getByRole("alert")).toContainText("Не удалось загрузить итог процесса");
    expect(reads).toBe(i);
    await expect(result).not.toContainText("Заявка-90");
    await expect(result.getByRole("button", {name: /Скачать/})).toHaveCount(0);
    await result.getByRole("button", {name: "Повторить загрузку результата"}).click();
  }
  await expect(result).toContainText("left:Заявка-90");
  await expect(result).toContainText("right:Заявка-90");
  await expect(result.getByRole("alert")).toHaveCount(0);
  expect(reads).toBe(5);
});

routedTest("an answer arriving after a run switch cannot replace the new result", async ({page, recovery}) => {
  const {store, base} = recovery;
  const first = start(store, "A-101");
  const second = start(store, "B-202");
  const release = Promise.withResolvers();
  const intercepted = Promise.withResolvers();
  const finished = Promise.withResolvers();
  await page.route("**/api/v1/runs/" + first.runId, async route => {
    intercepted.resolve();
    await release.promise;
    try {
      await route.fulfill({json: store.getRun(first.runId)});
    } finally {
      finished.resolve();
    }
  });
  try {
    await page.goto(base + "/#runs/" + first.runId);
    await intercepted.promise;
    const result = page.locator("#run-result");
    await expect(result).toContainText("Итог процесса после объединения ветвей");
    await expect(result).not.toContainText("A-101");
    await expect(result.getByRole("button", {name: /Скачать/})).toHaveCount(0);
    await page.evaluate(runId => { location.hash = "#runs/" + runId; }, second.runId);
    await expect(result).toContainText("left:B-202");
    release.resolve();
    await finished.promise;
    await expect(result).not.toContainText("A-101");
    const [download] = await Promise.all([
      page.waitForEvent("download"), result.getByRole("button", {name: "Скачать", exact: true}).click(),
    ]);
    expect(await readFile(await download.path(), "utf8")).toBe(second.text);
  } finally {
    release.resolve();
  }
});

for (const anomaly of ["old coordinator", "different instance", "different version"]) {
  routedTest("opening the trace keeps the verified join from the run with " + anomaly, async ({page, recovery}) => {
    const {store, base} = recovery;
    const {runId, text} = start(store, "A-400");
    await page.route("**/api/v1/runs/" + runId + "/trace", async route => {
      const trace = store.getRunTrace(runId);
      trace.run.process.result.text = "B-700";
      if (anomaly === "old coordinator") delete trace.run.process.result;
      if (anomaly === "different instance") trace.run.process.instanceId = "other";
      if (anomaly === "different version") trace.run.process.version++;
      await route.fulfill({json: trace});
    });
    await page.goto(base + "/#runs/" + runId);
    const result = page.locator("#run-result");
    await expect(result).toContainText(text);
    await Promise.all([
      page.waitForResponse("**/api/v1/runs/" + runId + "/trace"),
      page.getByText("Технические детали", {exact: true}).click(),
    ]);
    if (anomaly !== "old coordinator") await expect(page.locator("#active-run")).toContainText("Журнал относится к другому запуску или версии процесса");
    const [download] = await Promise.all([
      page.waitForEvent("download"), result.getByRole("button", {name: "Скачать", exact: true}).click(),
    ]);
    expect(await readFile(await download.path(), "utf8")).toBe(text);
    await expect(result).toContainText(text);
    await expect(result).not.toContainText("B-700");
  });
}

for (const joined of [true, false]) {
  test("no raw knowledge in a sanitized " + (joined ? "join" : "sequential result"), async ({page, recovery}) => {
    const {store, base} = recovery;
    const address = "customer@example.net";
    const collection = store.createKnowledgeCollection({name: "Synthetic", embeddingModel: "embeddinggemma"});
    store.ingestKnowledgeDocument(collection.id, {name: "Contacts", content: "Contact " + address});
    const node = store.registerNode({name: "worker", enrollmentToken: "test", platform: "test", models: ["test-model"], embeddingModels: ["embeddinggemma"]}).id;
    for (let job = store.leaseKnowledgeEmbedding(node); job; job = store.leaseKnowledgeEmbedding(node)) {
      store.completeKnowledgeEmbedding(node, job.leaseId, job.chunks.map(chunk => ({chunkId: chunk.id, embedding: [1, 0]})));
    }
    const nodes = [
      ["start", "start", {}], ["agent", "agent", {agentId: "collector"}],
      ["clean", "data_sanitization", {sanitization: {source: "last_output", format: joined ? "json" : "text",
        personal: true, commercial: true, personalDictionary: "", commercialDictionary: ""}}],
      ["end", "end", {}],
    ];
    if (joined) nodes.push(["fork", "parallel_fork", {}], ["other", "transform", {template: "other"}],
      ["join", "parallel_join", {forkId: "fork"}]);
    const edges = joined ? [["start", "fork"], ["fork", "agent"], ["fork", "other"], ["agent", "join"],
      ["other", "join"], ["join", "clean"], ["clean", "end"]] : [["start", "agent"], ["agent", "clean"], ["clean", "end"]];
    const process = store.createProcess({name: "Очистка", graph: {
      requiredKnowledgeCollectionIds: [collection.id],
      nodes: nodes.map(([id, type, config], index) => ({id, name: id, type, config, position: {x: index * 200, y: 0}})),
      edges: edges.map(([source, target]) => ({id: source + "-" + target, source, target, branch: "default"})),
    }});
    store.publishProcess(process.id);
    const {runId} = store.startProcess(process.id, {input: "test", resultDestination: "artifacts"});
    const lease = store.leaseNext(node);
    store.searchKnowledge(node, lease.leaseId, {queries: [{embeddingModel: "embeddinggemma", collectionIds: [collection.id], vector: [1, 0], topK: 3}]});
    store.completeLease(node, lease.leaseId, "Contact " + address);
    expect(store.getRun(runId).status).toBe("completed");
    expect(store.getRunKnowledgeSources(runId)[0].excerpt).toContain(address);
    const artifact = store.listRunArtifacts(runId).find(item => item.kind === "result");
    const stored = await readFile(store.getArtifactDownload(artifact.id).filePath, "utf8");
    expect(stored).toContain("EMAIL_001");
    expect(stored).not.toContain(address);
    await page.goto(base + "/#runs/" + runId);
    const result = page.locator("#run-result");
    await expect(result).toContainText("EMAIL_001");
    const [download] = await Promise.all([
      page.waitForEvent("download"), result.getByRole("button", {name: "Скачать", exact: true}).click(),
    ]);
    expect(await readFile(await download.path(), "utf8")).toBe(stored);
    await expect(result).not.toContainText(address);
    await page.getByText("Технические детали", {exact: true}).click();
    await page.getByRole("tab", {name: "Вход и результат"}).click();
    await expect(page.locator(".io-panel blockquote")).toContainText(address);
  });
}

for (const initial of ["loaded", "loading", "failed"]) {
  routedTest("a legacy overview cannot drop a " + initial + " join while the journal is closed", async ({page, recovery}) => {
    const {store, base} = recovery;
    const {runId, text} = start(store, "Z-100");
    let legacy = false, attempts = 0;
    const permit = Promise.withResolvers();
    await page.clock.install();
    await page.route("**/overview", async route => {
      if (!legacy) return route.continue();
      const response = await route.fetch();
      const json = await response.json();
      const item = json.runs.find(run => run.id === runId);
      delete item.process.result;
      item.name = "После обновления списка";
      await route.fulfill({response, json});
    });
    await page.route("**/api/v1/runs/" + runId, async route => {
      attempts++;
      if (initial === "loading") await permit.promise;
      if (initial === "failed" && attempts === 1) return route.fulfill({status: 503, json: {error: "ошибка"}});
      await route.continue();
    });
    try {
      await page.goto(base + "/#runs/" + runId);
      const result = page.locator("#run-result");
      await expect.poll(() => attempts).toBe(1);
      const retry = result.getByRole("button", {name: "Повторить загрузку результата"});
      if (initial === "loaded") await expect(result).toContainText(text);
      if (initial === "failed") await expect(retry).toBeVisible();
      legacy = true;
      await page.clock.fastForward(16_000);
      await expect(page.locator("#active-run")).toContainText("После обновления списка");
      if (initial !== "loaded") {
        await expect(result).not.toContainText("right:Z-100");
        await expect(result.getByRole("button", {name: /Скачать/})).toHaveCount(0);
      }
      if (initial === "failed") await retry.click();
      permit.resolve();
      await expect(result).toContainText(text);
      const [download] = await Promise.all([
        page.waitForEvent("download"), result.getByRole("button", {name: "Скачать", exact: true}).click(),
      ]);
      expect(await readFile(await download.path(), "utf8")).toBe(text);
      expect(attempts).toBe(initial === "failed" ? 2 : 1);
    } finally {
      permit.resolve();
    }
  });
}

routedTest("a completed join keeps its answer when it leaves the recent window on an older replica", async ({page, recovery}) => {
  const {store, base} = recovery;
  const {runId, text} = start(store, "Older-100");
  let older = false;
  await page.clock.install();
  await page.route("**/overview", async route => {
    if (!older) return route.continue();
    const response = await route.fetch();
    const json = await response.json();
    json.runs = json.runs.filter(item => item.id !== runId);
    await route.fulfill({response, json});
  });
  await page.route("**/api/v1/runs/" + runId, async route => {
    if (!older) return route.continue();
    const run = store.getRun(runId);
    delete run.process.result;
    run.name = "Вне списка недавних";
    await route.fulfill({json: run});
  });
  await page.goto(base + "/#runs/" + runId);
  const result = page.locator("#run-result");
  await expect(result).toContainText(text);
  older = true;
  await page.clock.fastForward(16_000);
  await expect(page.locator("#active-run-title")).toHaveText("Вне списка недавних");
  const [download] = await Promise.all([
    page.waitForEvent("download"), result.getByRole("button", {name: "Скачать", exact: true}).click(),
  ]);
  expect(await readFile(await download.path(), "utf8")).toBe(text);
  await expect(result).toContainText(text);
});
