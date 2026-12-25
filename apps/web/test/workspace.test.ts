import assert from "node:assert/strict";
import test from "node:test";
import { agentAvailability, defaultAgent } from "../src/agentAvailability.ts";
import { quickRunRequest, suggestedRunName } from "../src/newRunFlow.ts";
import { autoLayout, hasOverlappingSteps, insertionPoints, planProcessSteps } from "../src/processLayout.ts";
import { matchingTemplateAgents, suggestedProcessName, type CatalogProcessTemplate } from "../src/processTemplates.ts";
import { suggestedNamespace, suggestedProjectId } from "../src/projectId.ts";
import { canActivateResult, passingVersions, qualityDraft, qualityRoute } from "../src/qualityFlow.ts";
import { allRuns, filterRuns, runFilterFromHash } from "../src/runQueueFilters.ts";
import { matchesSearch, searchTerms } from "../src/searchText.ts";
import { searchWorkspace, workspaceItems } from "../src/workspaceSearch.ts";
import type {
  Agent,
  ComputeNode,
  GoldenDataset,
  GoldenEvalExperiment,
  Overview,
  ProcessGraph,
  PromptRegistryEntry,
  Run,
  RunStatus,
} from "../src/types.ts";

test("quick launch keeps the task out of public titles and requires consent", () => {
  const request = quickRunRequest({ id: "analyst", name: "Аналитик" }, "  Закрытый документ  ");
  assert.equal(request.input, "Закрытый документ");
  assert.match(request.name, /^Аналитик · /);
  assert.doesNotMatch(request.name, /Закрытый/);
  assert.deepEqual(request.agentIds, ["analyst"]);
  assert.equal(request.approvalRequired, true);
  assert.equal(request.resultDestination, "history");
  assert.equal(request.priority, 50);
  assert.ok(suggestedRunName("Д".repeat(150)).length <= 120);
});

test("project ID stays editable and unique even after transliteration or truncation", () => {
  assert.equal(suggestedProjectId("   ", []), "");
  assert.equal(suggestedProjectId("Ёж — Служба поддержки", ["yozh-sluzhba-podderzhki"]), "yozh-sluzhba-podderzhki-2");
  assert.equal(suggestedProjectId("🎯", ["project", "project-2"]), "project-3");
  const full = suggestedProjectId("Ш".repeat(80), []);
  const second = suggestedProjectId("Ш".repeat(80), [full]);
  assert.equal(full.length, 64);
  assert.equal(second.length, 64);
  assert.match(second, /-2$/);
});

test("MCP names obey the shorter prefix rules and disambiguate duplicate names", () => {
  assert.equal(suggestedNamespace("2 API отдела", ["mcp_2_api_otdela"]), "mcp_2_api_otdela_2");
  const first = suggestedNamespace("Внешние данные складского учёта", []);
  assert.match(suggestedNamespace("Внешние данные складского учёта", [first]), /^[a-z][a-z0-9_]{0,21}_2$/);
  assert.equal(suggestedNamespace(" ", []), "");
});

const runs = (statuses: RunStatus[]) =>
  statuses.map(
    (status, i) =>
      ({
        id: "id-" + i,
        status,
        name: "Отчёт о продажах",
        stages: [{ agent: { name: "Аналитик" } }],
      }) as Run,
  );

test("presets show exactly queued or running work, including after reload", () => {
  const rows = runs([
    "queued",
    "waiting_approval",
    "running",
    "compensating",
    "waiting_external",
    "cancelled",
    "completed",
    "failed",
  ]);
  assert.deepEqual(filterRuns(rows, runFilterFromHash("#runs?status=running")), [rows[2]]);
  assert.deepEqual(filterRuns(rows, runFilterFromHash("#runs?status=queued")), [rows[0]]);
  assert.deepEqual(runFilterFromHash("#runs?status=unknown"), allRuns);
  assert.deepEqual(runFilterFromHash("#runs/one?status=queued"), allRuns);
  assert.deepEqual(filterRuns(rows, { ...allRuns, tab: "history" }), rows.slice(5));
  assert.deepEqual(filterRuns(rows, { ...allRuns, tab: "active" }), rows.slice(0, 5));
  assert.deepEqual(filterRuns(rows, { ...allRuns, query: "аналит   ОТЧЕТ id-4" }), [rows[4]]);
});

test("search ignores ё, extra spaces and word order while respecting role boundaries", () => {
  const data = {
    agents: [{ id: "agent", name: "Сборщик", role: "Данные" }],
    processes: [{ id: "report", name: "Квартальный отчёт" }],
    knowledge: { collections: [{ id: "docs", name: "Общие документы" }] },
    runs: runs(["completed"]),
    approvals: [
      { kind: "mcp_tool", runId: "r", callId: "action", runName: "Таблицы", agentName: "Аналитик" },
      { kind: "stage", runId: "r", stageId: "step", runName: "Таблицы", agentName: "Аналитик" },
    ],
  } as unknown as Overview;
  const viewer = workspaceItems(data, ["viewer"]);
  assert.equal(
    viewer.some((item) => item.category === "Действие" || ["launch", "process"].includes(item.command.type)),
    false,
  );
  assert.equal(searchWorkspace(viewer, "маршрутизация").length, 0);
  const admin = workspaceItems(data, ["admin"], [{ id: "client-ops", name: "Поддержка партнёров" }]);
  assert.deepEqual(searchWorkspace(admin, "проект партнеров")[0]?.command, { type: "switchProject", id: "client-ops" });
  assert.deepEqual(searchWorkspace(admin, "client-ops")[0]?.command, { type: "switchProject", id: "client-ops" });
  assert.deepEqual(searchWorkspace(admin, "  отчет    квартал ")[0]?.command, { type: "process", id: "report" });
  assert.deepEqual(
    searchWorkspace(admin, "таблицы  согласование").map((item) => item.command),
    [
      { type: "approval", runId: "r", id: "mcp:action" },
      { type: "approval", runId: "r", id: "stage:step" },
    ],
  );
  assert.equal(
    searchWorkspace(admin, "").every((item) => item.category === "Действие" || item.category === "Раздел"),
    true,
  );
  assert.ok(matchesSearch("Ёлка\nАгент 3", searchTerms("3 елка")));
  assert.equal(matchesSearch("Отчёт по продажам", searchTerms("Отчёт маркетинг")), false);
});

test("automatic agent selection requires a compatible online node and specialist models", () => {
  const owner = {
    id: "team",
    isBuiltIn: true,
    runtime: "langgraph",
    model: "primary",
    runtimeConfig: { profile: "specialist_team_v1", specialistAgentIds: ["expert"] },
  } as Agent;
  const expert = {
    id: "expert",
    runtime: "single",
    model: "check",
    runtimeConfig: { profile: "tool_loop_v1" },
  } as Agent;
  const other = { ...expert, id: "ready", model: "primary" };
  const agents = [owner, expert, other];
  const node = {
    status: "online",
    models: ["primary"],
    agentRuntimes: ["single", "langgraph"],
    agentRuntimeProfiles: ["tool_loop_v1", "specialist_team_v1"],
  } as ComputeNode;
  const allModels = { ...node, models: ["primary", "check"] };
  const available = agentAvailability(agents, [node, { ...allModels, status: "offline" }]);
  assert.equal(available.get("team"), 0);
  assert.equal(defaultAgent(agents, available)?.id, "ready");
  assert.equal(defaultAgent(agents, agentAvailability(agents, [allModels]))?.id, "team");
  assert.equal(agentAvailability(agents, [{ ...allModels, agentRuntimeProfiles: ["tool_loop_v1"] }]).get("team"), 0);
  assert.equal(defaultAgent([], new Map()), undefined);
});

test("only exact built-in template roles bind automatically", () => {
  const roles = [
    { id: "analyst", name: "Аналитик" },
    { id: "editor", name: "Редактор" },
  ] as CatalogProcessTemplate["roles"];
  const links = matchingTemplateAgents({ roles }, [
    { id: "analyst", name: "Аналитик", isBuiltIn: true },
    { id: "editor", name: "Редактор", isBuiltIn: false },
    { id: "editor2", name: "Редактор", isBuiltIn: true },
  ]);
  assert.deepEqual(links, { analyst: "analyst" });
  assert.equal(suggestedProcessName("Сверка", [" сверка ", "Сверка (2)"]), "Сверка (3)");
});

test("list and graph wait for the longer branch before a join and keep repeat links and unconnected steps", () => {
  const graph: ProcessGraph = {
    nodes: ["extra", "end", "review", "start", "work", "loop"].map((id) => ({
      id,
      name: id,
      type: id === "start" || id === "end" || id === "loop" ? id : "agent",
      config: {},
      position: { x: 0, y: 0 },
    })),
    edges: [
      { id: "1", source: "start", target: "work", branch: "default" },
      { id: "2", source: "work", target: "end", branch: "false" },
      { id: "3", source: "work", target: "review", branch: "true" },
      { id: "4", source: "review", target: "loop", branch: "default" },
      { id: "5", source: "loop", target: "review", branch: "repeat" },
      { id: "6", source: "loop", target: "end", branch: "exit" },
    ],
  };
  const plan = planProcessSteps(graph);
  assert.deepEqual(
    plan.ordered.map((node) => node.id),
    ["start", "work", "review", "loop", "end", "extra"],
  );
  assert.equal(plan.reachable.has("extra"), false);
  assert.equal(plan.outgoing.get("loop")?.length, 2);
  assert.equal(hasOverlappingSteps(autoLayout(graph)), false);
  assert.equal(hasOverlappingSteps(graph), true);
  assert.deepEqual(autoLayout(graph).edges, graph.edges);
  graph.edges.push({ id: "cycle", source: "review", target: "work", branch: "default" });
  assert.equal(planProcessSteps(graph).ordered.length, graph.nodes.length);
});

test("insertion prefers one clear next step and never chooses between two outcomes", () => {
  const node = (id: string, type: string) => ({ id, type, name: id, config: {}, position: { x: 0, y: 0 } });
  const graph = {
    nodes: [node("s", "start"), node("a", "agent"), node("e", "end")],
    edges: [
      { id: "first", source: "s", target: "a", branch: "default" },
      { id: "last", source: "a", target: "e", branch: "default" },
    ],
  } as ProcessGraph;
  assert.equal(insertionPoints(graph, null).suggested, "last");
  assert.equal(insertionPoints(graph, "s").suggested, "first");
  graph.nodes[1]!.type = "condition";
  graph.edges[1]!.branch = "true";
  graph.edges.push({ id: "no", source: "a", target: "e", branch: "false" });
  const options = insertionPoints(graph, "a");
  assert.equal(options.suggested, "first");
  assert.ok(options.choices.some((option) => option.label.includes("Нет")));
  graph.edges.shift();
  assert.equal(insertionPoints(graph, null).suggested, null);
});

test("checking a saved instruction uses its candidate version and a matching agent", () => {
  const prompt = {
    id: "p",
    agentId: "analyst",
    activeVersion: 1,
    activeModel: "local",
    name: "Аналитик",
  } as PromptRegistryEntry;
  const data = { name: "Примеры", id: "d", currentVersion: 3 } as GoldenDataset;
  assert.deepEqual(qualityDraft(data, prompt, 2, "another"), {
    name: "Примеры · Аналитик · v2",
    datasetId: "d",
    datasetVersion: 3,
    agentId: "analyst",
    promptId: "p",
    promptVersion: 2,
    minQualityScore: 80,
    model: "local",
  });
  assert.equal(qualityRoute("a & b"), "#evals?agentId=a%20%26%20b");
});

test("the promotion action requires a completed passing check for the right agent and a changed version or model", () => {
  const prompt = { id: "p", agentId: "a", activeVersion: 1, activeModel: null } as PromptRegistryEntry;
  const check = {
    createdAt: "2026-11-01",
    promptId: "p",
    promptVersion: 2,
    agentId: "a",
    status: "completed",
    gates: { overall: "pass" },
    model: null,
  } as GoldenEvalExperiment;
  const newer = { ...check, createdAt: "2026-11-02", model: "new" };
  const another = { ...check, createdAt: "2026-11-03", agentId: "b" };
  assert.ok(canActivateResult(prompt, check));
  assert.equal(canActivateResult(prompt, another), false);
  assert.equal(canActivateResult(prompt, { ...check, status: "scoring" }), false);
  assert.equal(canActivateResult(prompt, { ...check, gates: { ...check.gates, overall: "fail" } }), false);
  assert.equal(canActivateResult(prompt, { ...check, promptVersion: 1 }), false);
  assert.ok(canActivateResult(prompt, { ...newer, promptVersion: 1 }));
  assert.equal(passingVersions([prompt], [newer, check, another]).get("p:2"), newer);
});
