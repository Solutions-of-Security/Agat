import type { ProcessGraph, ProcessGraphEdge, ProcessGraphNode } from "./types";

type XYPosition = { x: number; y: number };

export function autoLayout(graph: ProcessGraph): ProcessGraph {
  if (graph.nodes.length === 0) return graph;
  const outgoing = new Map<string, ProcessGraphEdge[]>();
  for (const edge of graph.edges) {
    if (edge.branch === "repeat") continue;
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge]);
  }
  const start = graph.nodes.find((node) => node.type === "start") ?? graph.nodes[0]!;
  const levels = new Map<string, number>([[start.id, 0]]);
  const queue = [start.id];
  while (queue.length > 0) {
    const source = queue.shift()!;
    const nextLevel = (levels.get(source) ?? 0) + 1;
    for (const edge of outgoing.get(source) ?? []) {
      if (levels.has(edge.target)) continue;
      levels.set(edge.target, nextLevel);
      queue.push(edge.target);
    }
  }
  let fallbackLevel = Math.max(0, ...levels.values()) + 1;
  for (const node of graph.nodes) {
    if (!levels.has(node.id)) levels.set(node.id, fallbackLevel++);
  }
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
