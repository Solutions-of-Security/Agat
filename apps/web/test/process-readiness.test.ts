import assert from "node:assert/strict";
import test from "node:test";
import { processReadiness } from "../src/processReadiness.ts";
import { autoLayout, hasOverlappingSteps, insertionPosition, splitConnection } from "../src/processLayout.ts";
import type { ProcessGraph, ProcessGraphNode } from "../src/types.ts";

const node = (id: string, type: ProcessGraphNode["type"], config: ProcessGraphNode["config"] = {}): ProcessGraphNode => ({
  id, type, name: id, config, position: { x: 0, y: 0 },
});
const edge = (source: string, target: string, branch: "default" | "true" | "false" | "repeat" | "exit" = "default") => ({ id: `${source}-${target}-${branch}`, source, target, branch });

test("вставка по связи не перемещает авторские шаги и учитывает другие ветви и циклы", () => {
  const graph: ProcessGraph = {
    nodes: [node("start", "start"), node("work", "transform"), node("again", "loop"), node("end", "end")],
    edges: [edge("again", "work", "repeat"), edge("start", "work"), edge("work", "again"), edge("again", "end", "exit")],
  };
  graph.nodes.forEach((item, index) => { item.position = { x: 20 + index * 260, y: 40 }; });
  const before = structuredClone(graph);
  assert.equal(insertionPosition(graph, edge("start", "missing")), null);
  for (const link of graph.edges) {
    const position = insertionPosition(graph, link);
    assert.ok(position);
    assert.equal(hasOverlappingSteps({ ...graph, nodes: [...graph.nodes, { ...node("extra", "transform"), position }] }), false);
  }
  assert.deepEqual(graph, before);
  for (const y of [-99_990, 99_990]) {
    for (const item of graph.nodes) item.position.y = y;
    const position = insertionPosition(graph, graph.edges[1]!);
    assert.ok(position && Math.abs(position.y) <= 100_000 && Math.abs(position.y - y) >= 124);
  }
});

test("вставка перед параллельным шагом сохраняет порядок и идентификаторы ветвей для join", () => {
  const first = edge("fork", "a");
  const second = edge("fork", "b");
  const branches = [first, second, edge("a", "join"), edge("b", "join")];
  const result = splitConnection(branches, first, node("new", "transform"), "continuation");
  assert.deepEqual(result, [
    { ...first, target: "new" }, ...branches.slice(1),
    { id: "continuation", source: "new", target: "a", branch: "default" },
  ]);
  assert.equal(first.target, "a");
  for (const [type, branch] of [["condition", "true"], ["loop", "exit"]] as const) {
    assert.equal(splitConnection(branches, second, node("new", type), "next").at(-1)?.branch, branch);
  }
});

test("готовая цепочка с назначенным агентом не требует исправлений", () => {
  const graph: ProcessGraph = { nodes: [node("start", "start"), node("work", "agent", { agentId: "agent-1" }), node("end", "end")], edges: [edge("start", "work"), edge("work", "end")] };
  assert.deepEqual(processReadiness(graph, [{ id: "agent-1" }]), []);
  assert.deepEqual(processReadiness(graph, []).map((issue) => issue.id), ["work:agent"]);
});

test("проверка указывает конкретный шаг и недостающую ветку условия", () => {
  const graph: ProcessGraph = { nodes: [node("start", "start"), node("if", "condition", { condition: { source: "last_output", operator: "always", value: "", caseSensitive: false } }), node("end", "end")], edges: [edge("start", "if"), edge("if", "end", "true")] };
  const issues = processReadiness(graph, []);
  assert.deepEqual(issues.map((issue) => [issue.id, issue.nodeId]), [["if:branches", "if"]]);
  graph.edges.push(edge("if", "end", "false"));
  assert.deepEqual(processReadiness(graph, []), []);
});

test("изолированный цикл и повреждённые связи не зависают и видны в проверке", () => {
  const graph: ProcessGraph = { nodes: [node("start", "start"), node("end", "end"), node("a", "wait"), node("b", "wait")], edges: [edge("start", "end"), edge("a", "b"), edge("b", "a"), edge("missing", "end")] };
  assert.deepEqual(processReadiness(graph, []).map((issue) => issue.id), ["missing-end-default", "a:unreachable", "b:unreachable"]);
});

test("пустой процесс и незаполненный HTTP-шаг объясняют необходимые действия", () => {
  assert.deepEqual(processReadiness({ nodes: [], edges: [] }, []).map((issue) => issue.id), ["start", "end"]);
  const graph: ProcessGraph = { nodes: [node("start", "start"), node("http", "http"), node("end", "end")], edges: [edge("start", "http"), edge("http", "end")] };
  assert.deepEqual(processReadiness(graph, []).map((issue) => issue.id), ["http:url"]);
});

test("автораскладка устраняет перекрытия и сохраняет конфигурацию, ветки и цикл", () => {
  const graph: ProcessGraph = { nodes: [node("start", "start"), node("if", "condition"), node("work", "agent", { agentId: "agent-1" }), node("loop", "loop", { maxIterations: 3 }), node("end", "end"), node("isolated", "wait")], edges: [edge("start", "if"), edge("if", "work", "true"), edge("if", "end", "false"), edge("work", "loop"), edge("loop", "work", "repeat"), edge("loop", "end", "exit")] };
  const original = structuredClone(graph);
  assert.equal(hasOverlappingSteps(graph), true);
  const arranged = autoLayout(graph);
  assert.equal(hasOverlappingSteps(arranged), false);
  assert.deepEqual(arranged.edges, graph.edges);
  assert.deepEqual(arranged.nodes.map(({ position: _, ...step }) => step), graph.nodes.map(({ position: _, ...step }) => step));
  assert.deepEqual(graph, original);
  assert.deepEqual(autoLayout(arranged), arranged);
});
