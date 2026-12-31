import type { ProcessBranch, ProcessGraph, ProcessGraphEdge, ProcessGraphNode } from "./types";

type XYPosition = { x: number; y: number };

export const branchLabels: Record<ProcessBranch, string> = {
  default: "",
  true: "Да",
  false: "Нет",
  repeat: "Повтор",
  exit: "Выход",
};

// Only forward branches determine the order. Delay joins until every reachable
// branch has arrived, and keep incomplete or cyclic drafts editable.
export function planProcessSteps(graph: ProcessGraph) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, ProcessGraphEdge[]>();
  for (const edge of graph.edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    const items = outgoing.get(edge.source) ?? [];
    items.push(edge);
    outgoing.set(edge.source, items);
  }
  const start = graph.nodes.find((node) => node.type === "start");
  const reachable = new Set(start ? [start.id] : []);
  const incoming = new Map<string, number>();
  for (const id of reachable) {
    for (const edge of outgoing.get(id) ?? []) {
      if (edge.branch === "repeat" || edge.target === start?.id) continue;
      reachable.add(edge.target);
      incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1);
    }
  }
  const queue = start ? [start.id] : [];
  const levels = new Map<string, number>(start ? [[start.id, 0]] : []);
  for (const id of queue) {
    const depth = levels.get(id) ?? 0;
    for (const edge of outgoing.get(id) ?? []) {
      if (edge.branch === "repeat" || edge.target === start?.id) continue;
      const count = (incoming.get(edge.target) ?? 0) - 1;
      incoming.set(edge.target, count);
      levels.set(edge.target, Math.max(depth + 1, levels.get(edge.target) ?? 0));
      if (count === 0) queue.push(edge.target);
    }
  }
  let last = Math.max(0, ...levels.values());
  const ordered = new Set(queue);
  for (const node of graph.nodes) {
    if (!ordered.has(node.id) && reachable.has(node.id)) {
      ordered.add(node.id);
      levels.set(node.id, ++last);
    }
  }
  for (const node of graph.nodes) {
    if (ordered.has(node.id)) continue;
    levels.set(node.id, ++last);
    ordered.add(node.id);
  }
  return { ordered: Array.from(ordered, (id) => byId.get(id)!), levels, outgoing, reachable };
}

// Offer a connected step without silently choosing a conditional or loop branch.
export function insertionPoints(graph: ProcessGraph, selectedId: string | null) {
  const { ordered, outgoing, reachable } = planProcessSteps(graph);
  const titles = new Map(ordered.map((node, i) => [node.id, `${i + 1}. ${node.name}`]));
  const choices = ordered.flatMap((node) => (outgoing.get(node.id) ?? []).map((edge) => {
    const branch = branchLabels[edge.branch];
    return { id: edge.id, label: `${titles.get(node.id)}${branch ? " · " + branch : ""} → ${titles.get(edge.target)}` };
  }));
  const singleNext = (id?: string | null) => {
    const edges = id && outgoing.get(id);
    return edges && edges.length === 1 && edges[0]?.branch === "default" ? edges[0].id : null;
  };
  const ends = ordered.filter((node) => node.type === "end" && reachable.has(node.id));
  const last = ends.length === 1 ? graph.edges.filter((edge) => edge.target === ends[0]?.id && reachable.has(edge.source)) : [];
  const beforeEnd = last.length === 1 && last[0]?.branch === "default" ? last[0].id : null;
  const first = ordered.find((node) => node.type === "start");
  const suggested = singleNext(selectedId) ?? beforeEnd ?? singleNext(first?.id);
  return { choices, suggested };
}

export function autoLayout(graph: ProcessGraph): ProcessGraph {
  if (!graph.nodes.length) return graph;
  const { levels } = planProcessSteps(graph);
  const byLevel = new Map<number, ProcessGraphNode[]>();
  for (const node of graph.nodes) {
    const level = levels.get(node.id) ?? 0;
    byLevel.set(level, [...(byLevel.get(level) ?? []), node]);
  }
  const positions = new Map<string, XYPosition>();
  for (const [level, levelNodes] of byLevel) {
    const totalHeight = Math.max(0, levelNodes.length - 1) * 154;
    levelNodes.forEach((node, index) => {
      positions.set(node.id, { x: 72 + level * 248, y: 92 + index * 154 - totalHeight / 2 });
    });
  }
  return {
    ...graph,
    nodes: graph.nodes.map((node) => ({ ...node, position: positions.get(node.id) ?? node.position })),
  };
}


// Find an unused spot near the connection without moving the author's other steps.
export function insertionPosition(graph: ProcessGraph, edge: ProcessGraphEdge): XYPosition | null {
  const from = graph.nodes.find(node => node.id === edge.source)?.position;
  const to = graph.nodes.find(node => node.id === edge.target)?.position;
  if (!from || !to) return null;
  const x = Math.round((from.x + to.x) / 2);
  const y = Math.round((from.y + to.y) / 2);
  const column = graph.nodes.filter(node => Math.abs(node.position.x - x) < 208);
  // Each existing step can exclude at most two 154px slots. At a boundary,
  // keep searching on the opposite side within the coordinator's coordinate limits.
  for (let offset = 0; offset <= column.length * 2; offset++) {
    for (const candidate of [y + offset * 154, y - offset * 154]) {
      if (Math.abs(candidate) > 100_000) continue;
      if (column.every(node => Math.abs(node.position.y - candidate) >= 124)) return { x, y: candidate };
    }
  }
  return null;
}

export function splitConnection(
  edges: ProcessGraphEdge[], connection: ProcessGraphEdge, step: ProcessGraphNode, newEdgeId: string,
): ProcessGraphEdge[] {
  // A parallel join exposes the fork's outgoing edge IDs in their original order.
  const result = edges.map(edge => edge.id === connection.id ? { ...edge, target: step.id } : edge);
  if (step.type !== "end") {
    const branch = step.type === "condition" ? "true" : step.type === "loop" ? "exit" : "default";
    result.push({ id: newEdgeId, source: step.id, target: connection.target, branch });
  }
  return result;
}

export function hasOverlappingSteps(graph: ProcessGraph): boolean {
  return graph.nodes.some((node, index) => graph.nodes.slice(index + 1).some((other) =>
    Math.abs(node.position.x - other.position.x) < 208
    && Math.abs(node.position.y - other.position.y) < 124));
}
