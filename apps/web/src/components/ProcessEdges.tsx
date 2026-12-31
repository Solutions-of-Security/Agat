import { memo } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  Position,
  useStore,
  type Edge,
  type EdgeProps,
  type XYPosition,
} from "@xyflow/react";

import type { ProcessBranch } from "../types";
import { Icon } from "./Icon";

export interface ProcessEdgeData extends Record<string, unknown> {
  branch: ProcessBranch;
  onInsert: (edgeId: string, flowPosition: XYPosition, screenPosition: XYPosition) => void;
  executed?: boolean;
  active?: boolean;
}

export type ProcessFlowEdge = Edge<ProcessEdgeData, "process">;

export const branchLabels: Record<ProcessBranch, string> = {
  default: "",
  true: "да",
  false: "нет",
  repeat: "повтор",
  exit: "выход",
};

function ProcessEdgeComponent({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  selected,
  data,
}: EdgeProps<ProcessFlowEdge>) {
  const zoom = useStore((state) => state.transform[2]);
  const branch = data?.branch ?? "default";
  const vertical = targetPosition === Position.Top;
  const sideLane = vertical && (sourcePosition === Position.Left || sourcePosition === Position.Right);
  let [path, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    borderRadius: 14,
    // Reserve space for the branch caption and a touch target beside stacked cards.
    offset: sideLane ? 46 : 22,
  });
  const size = Math.max(32, Math.ceil((vertical ? 44 : 30) / zoom));
  // A branch that skips several aligned cards needs a separate lane.
  if (!vertical && sourcePosition === Position.Right && targetX - sourceX > 230 && Math.abs(sourceY - targetY) < 100) {
    const below = Math.max(sourceY, targetY) + 156;
    const left = sourceX + 24;
    const right = targetX - 17;
    path = [
      `M${sourceX} ${sourceY} H${left - 10} Q${left} ${sourceY} ${left} ${sourceY + 10}`,
      `V${below - 12} Q${left} ${below} ${left + 12} ${below}`,
      `H${right - 12} Q${right} ${below} ${right} ${below - 12}`,
      `V${targetY + 10} Q${right} ${targetY} ${right + 10} ${targetY} H${targetX}`,
    ].join(" ");
    labelX = (left + right) / 2;
    labelY = below;
  } else if (!vertical && sourcePosition === Position.Top && branch === "repeat" && sourceX > targetX) {
    const above = Math.min(sourceY - 56, targetY - 110);
    const turn = targetX - 18;
    path = [
      `M${sourceX} ${sourceY} V${above + 12} Q${sourceX} ${above} ${sourceX - 12} ${above}`,
      `H${turn + 12} Q${turn} ${above} ${turn} ${above + 12}`,
      `V${targetY - 9} Q${turn} ${targetY} ${turn + 9} ${targetY} H${targetX}`,
    ].join(" ");
    labelX = (sourceX + turn) / 2;
    labelY = above;
  }

  // Panning can leave just a sliver of an insertion button at a clipped edge.
  // Keep the line, but offer the button only once its whole target is reachable.
  const compact = useStore(({ width, height, transform: [left, top, scale] }) => {
    const x = left + labelX * scale;
    const y = top + labelY * scale;
    const radius = size * scale / 2;
    return scale < 0.55 || x < radius || y < radius || x > width - radius || y > height - radius;
  });

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        className={[
          selected ? "is-selected" : "",
          data?.executed ? "is-executed" : "",
          data?.active ? "is-active" : "",
        ].filter(Boolean).join(" ") || undefined}
      />
      <EdgeLabelRenderer>
        <div
          className={`process-edge-controls nodrag nopan${vertical && !sideLane ? " process-edge-controls--vertical" : ""}${compact ? " process-edge-controls--summary" : ""}`}
          data-branch={branch}
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
        >
          {branchLabels[branch] ? <span>{branchLabels[branch]}</span> : null}
          {!compact && <button
            type="button" style={{ width: size, height: size }}
            title="Вставить шаг"
            aria-label="Вставить шаг в соединение"
            aria-description={branchLabels[branch] ? `Ветка «${branchLabels[branch]}»` : undefined}
            onClick={(event) => {
              event.stopPropagation();
              data?.onInsert(
                id,
                { x: labelX, y: labelY },
                { x: event.clientX + 10, y: event.clientY + 10 },
              );
            }}
          >
            <Icon name="plus" size={size * 0.46} />
          </button>}
        </div>
      </EdgeLabelRenderer>
    </>
  );
}

export const ProcessEdge = memo(ProcessEdgeComponent);
export const processEdgeTypes = { process: ProcessEdge };
