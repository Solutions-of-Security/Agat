import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { runServerModel } from "../../apps/coordinator/dist/model-executor.js";
import { withRemote } from "./remote-fixture.mjs";

const name = "Редактор отчёта о продажах";
const history = page => page.getByRole("region", {name:"Модели серверных этапов"});

async function withResult(page, check, change, {mixed = false, rejectTrace = false} = {}) {
  const server = createServer(async (req,res) => {
    for await (const _ of req) { /* consume the request */ }
    res.setHeader("content-type","application/json");
    res.end(JSON.stringify({model:"draft:2026", done:true, done_reason:"stop", message:{content:"Проверено."}}));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const endpoint = "http://127.0.0.1:" + server.address().port;
  try {
    await withRemote(async ({store,origin}) => {
      const connection = store.modelConnections.create("default",{name:"Местный редактор",provider:"ollama",endpoint,model:"draft"},"admin");
      const agent = store.createAgent({name,model:connection.reference,role:"Редактор",systemPrompt:"Проверь числа."});
      const agentIds = mixed ? ["collector",agent.id] : [agent.id];
      const run = store.createRun({name:"Сверка отчёта",input:"Всего 12.",agentIds,approvalRequired:false});
      if (mixed) {
        const worker = store.registerNode({name:"Сбор",platform:"test",models:["test-model"]});
        store.completeLease(worker.id,store.leaseNext(worker.id).leaseId,"Двенадцать.");
      }
      expect((await runServerModel(store))?.reason).toBe("lease.completed");
      store.modelConnections.update("default",connection.id,{revision:1, enabled:false},"admin");
      const trace = store.getRunTrace(run.id);
      const entry = trace.manifest.stages[mixed ? 1 : 0];
      expect(entry.serverModel).toMatchObject({
        revision:1,requestedModel:"draft",reportedModel:"draft:2026",reportedProvider:null,
      });
      if (change) {
        change(trace.manifest,entry,trace.run);
        await page.route(origin+"/api/v1/runs/"+run.id+"/trace", route => route.fulfill({json:trace}));
      }
      await page.goto(origin+"/#runs/"+run.id);
      await page.getByText("Технические детали",{exact:true}).click();
      if (rejectTrace) await expect(page.getByText(/Журнал относится к другому запуску/)).toBeVisible();
      await page.getByRole("tab",{name:/Повторы и оценка/}).click();
      const card = page.locator(".manifest-card");
      await expect(card).toBeVisible();
      if (rejectTrace) await expect(card).not.toContainText(trace.manifest.manifestSha256);
      else await expect(card).toContainText(trace.manifest.manifestSha256);
      await check(history(page));
    },{modelEndpoints:[endpoint]});
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test("completed model stage keeps both names and the original revision after a connection changes", async ({page}) => {
  await withResult(page,async panel => {
    await expect(panel).toContainText("Этап 1 · "+name);
    await expect(panel).toContainText("Ollama · локально · версия подключения 1");
    await expect(panel.locator("dd")).toHaveText(["draft","draft:2026","Нет данных","Обычный текст"]);
    await expect(panel).toContainText("Имя модели в ответе отличается");
    await expect(panel).not.toContainText("127.0.0.1");
  });
});

test("requested route and response labels are separate and long model ids wrap", async ({page},info) => {
  const requested = "example/"+"model-name-".repeat(15)+"current";
  await withResult(page,async panel => {
    await expect(panel).toContainText("OpenRouter · внешний сервис");
    await expect(panel.locator("dd")).toHaveText([requested,"example/version-2","selected","Selected Labs","JSON-схема"]);
    await expect(panel).toContainText("В запросе запрещены смена поставщика");
    await expect(panel).not.toContainText("synthetic-private-note");
    await panel.evaluate(el => el.scrollIntoView({block:"center", behavior:"instant"}));
    await expect(panel.getByText(/В запросе запрещены/)).toBeInViewport({ratio:0.95});
    expect(await panel.getByText(/В запросе запрещены/).evaluate(el => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.left + box.width/2,box.bottom - 3));
    })).toBe(true);
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await panel.screenshot({path:info.outputPath("model-history.png"), animations:"disabled", scale:"css"});
  }, (_,entry) => Object.assign(entry.serverModel,{
    adapter:"openrouter",local:false,requestedModel:requested,reportedModel:"example/version-2",
    reportedProvider:"Selected Labs", answerFormat:"json_schema", other:"synthetic-private-note",
    routing:{upstream:"selected",requireParameters:true,allowFallbacks:false,dataCollection:"deny"},
  }));
});

test("a worker before the model keeps its position without a server record", async ({page}) => {
  await withResult(page,async panel => {
    await expect(panel.locator("strong")).toHaveText(["Этап 2 · "+name]);
    await expect(panel.locator("dd")).toHaveText(["draft","draft:2026","Нет данных","Обычный текст"]);
  },undefined,{mixed:true});
});

test("a matched pair of foreign trace ids cannot replace the selected run trace", async ({page}) => {
  await withResult(page,panel => expect(panel).toHaveCount(0),(manifest,_,run) => {
    manifest.traceId = run.traceId = "another-trace";
  },{rejectTrace:true});
});

for (const [reason, change] of [
  ["a pending stage", (_,entry,run) => {run.stages.find(s => s.id === entry.stageId).status = "queued";}],
  ["a legacy receipt", (_,entry) => delete entry.serverModel],
  ["another run", manifest => {manifest.runId = "other";}],
  ["another trace", manifest => {manifest.traceId = "other";}],
  ["another revision", (_,entry) => {entry.serverModel.revision++;}],
  ["another stage", (_,entry) => {entry.stageId = "other";}],
  ["another agent", (_,entry) => {entry.agent.id = "other";}],
  ["a route attached to the wrong adapter", (_,entry) => {entry.serverModel.routing = {upstream:"other"};}],
  ["an unsupported version", (_,entry) => {entry.serverModel.version = 2;}],
]) test("no model details for "+reason, async ({page}) => {
  await withResult(page, panel => expect(panel).toHaveCount(0), change);
});
