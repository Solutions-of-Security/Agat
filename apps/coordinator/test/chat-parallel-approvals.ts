import type { ProcessGraph, ProcessGraphNode } from "../src/types.js";

export function parallelApprovals(): ProcessGraph {
  const node = (id: string, type: ProcessGraphNode["type"], config: ProcessGraphNode["config"] = {}): ProcessGraphNode =>
    ({ id, type, name: id, position: { x: 0, y: 0 }, config });
  return {
    nodes: [node("start", "start"), node("fork", "parallel_fork"),
      node("left", "approval", { approvalMessage: "Left" }), node("right", "approval", { approvalMessage: "Right" }),
      node("join", "parallel_join", { forkId: "fork" }), node("end", "end")],
    edges: [["start", "fork"], ["fork", "left"], ["fork", "right"], ["left", "join"], ["right", "join"], ["join", "end"]]
      .map(([source, target]) => ({ source: source!, target: target!, id: source + "-" + target, branch: "default" })),
  };
}
