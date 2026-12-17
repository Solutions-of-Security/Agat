import { useLayoutEffect, useRef } from "react";

import type { ProcessGraph, ProcessGraphEdge } from "../types";
import { Icon } from "./Icon";
import { branchLabels } from "./ProcessEdges";
import { nodePresentation } from "./ProcessNodes";

interface ProcessOutlineProps {
  graph: ProcessGraph;
  onClose: () => void;
  onSelect: (nodeId: string) => void;
  onInsert?: (edge: ProcessGraphEdge) => void;
}

// A flat index also covers loops, joins and unfinished nodes without recursively
// traversing the graph or relying on its current zoom or screen coordinates.
export function ProcessOutline({ graph, onClose, onSelect, onInsert }: ProcessOutlineProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const current = dialog.current!;
    current.showModal();
    return () => current.close();
  }, []);

  const names = new Map(graph.nodes.map((node, index) => [node.id, `${index + 1}. ${node.name || "Без названия"}`]));
  const outgoing = new Map<string, ProcessGraphEdge[]>();
  for (const edge of graph.edges) {
    const edges = outgoing.get(edge.source) ?? [];
    edges.push(edge);
    outgoing.set(edge.source, edges);
  }

  return (
    <dialog className="process-outline" ref={dialog} aria-labelledby="process-outline-title"
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <header>
        <h2 id="process-outline-title">Шаги и связи</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть список шагов">
          <Icon name="close" />
        </button>
      </header>
      <ol>
        {graph.nodes.map(node => (
          <li key={node.id}>
            <button className="process-outline__node" type="button" onClick={() => onSelect(node.id)}>
              <strong>{names.get(node.id)}</strong>
              <span>{nodePresentation[node.type].label}</span>
            </button>
            {outgoing.get(node.id)?.map(edge => {
              const branch = branchLabels[edge.branch];
              const target = names.get(edge.target);
              const link = (branch ? branch + " → " : "→ ") + (target ?? "Шаг отсутствует");
              return (
                <div className="process-outline__edge" key={edge.id}>
                  <span>{link}</span>
                  {onInsert && target ? (
                    <button className="button button--secondary" type="button"
                      aria-label={`Вставить шаг после ${names.get(node.id)} · ${link}`} onClick={() => onInsert(edge)}>
                      <Icon name="plus" size={14} />Вставить шаг
                    </button>
                  ) : null}
                </div>
              );
            })}
          </li>
        ))}
      </ol>
      {!graph.nodes.length ? <p>На схеме пока нет шагов.</p> : null}
    </dialog>
  );
}
