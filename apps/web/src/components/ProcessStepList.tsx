import { branchLabels, planProcessSteps } from "../processLayout";
import type { ProcessGraph } from "../types";
import { Icon } from "./Icon";
import { nodePresentation, type ProcessFlowNode } from "./ProcessNodes";

interface Props {
  graph: ProcessGraph;
  nodes: ProcessFlowNode[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onInsert?: (edgeId: string) => void;
}

export function ProcessStepList({ graph, nodes, selectedId, onSelect, onInsert }: Props) {
  const { ordered, outgoing, reachable } = planProcessSteps(graph);
  const steps = new Map(nodes.map((node) => [node.id, node.data]));
  const positions = new Map(ordered.map(({ id }, index) => [id, index + 1]));
  return (
    <section className="step-list" aria-label="Шаги процесса">
      {ordered.length === 0 && <p>Добавьте первый шаг процесса.</p>}
      <ol>
        {ordered.map((node, index) => {
          const data = steps.get(node.id);
          const { icon, label } = nodePresentation[node.type];
          const targets = outgoing.get(node.id) ?? [];
          const caption = data?.subtitle || label;
          const simple =
            targets.length === 1 && targets[0]?.branch === "default" && ordered[index + 1]?.id === targets[0]?.target;
          return (
            <li key={node.id} className={selectedId === node.id ? "is-selected" : ""}>
              <div className="step-list__row">
                <button
                  type="button"
                  className="step-list__open"
                  onClick={() => onSelect(node.id)}
                  aria-label={`${label}: ${node.name}`}
                  aria-expanded={selectedId === node.id}
                >
                  <span className="step-list__index">{index + 1}</span>
                  <span className={`step-list__icon step-list__icon--${node.type}`}>
                    <Icon name={icon} size={19} />
                  </span>
                  <span className="step-list__text">
                    <strong>{node.name || label}</strong>
                    {caption !== node.name && <small>{caption}</small>}
                    {!reachable.has(node.id) ? (
                      <em>Нет пути от старта</em>
                    ) : !targets.length && node.type !== "end" ? (
                      <em>Выберите следующий шаг</em>
                    ) : null}
                    {data?.execution && <small>{data.execution.label}</small>}
                  </span>
                  <Icon name="chevron" size={16} />
                </button>
                {simple && onInsert && (
                  <button
                    className="icon-button step-list__add"
                    type="button"
                    onClick={() => onInsert(targets[0]!.id)}
                    aria-label={`Вставить шаг после «${node.name}»`}
                    title="Вставить шаг"
                  >
                    <Icon name="plus" size={18} />
                  </button>
                )}
              </div>
              {!simple &&
                targets.map((edge) => {
                  const target = steps.get(edge.target);
                  const action = branchLabels[edge.branch] || (node.type === "parallel_fork" ? "Ветка" : "Далее");
                  return (
                    <div className="step-list__branch" key={edge.id}>
                      <button type="button" onClick={() => onSelect(edge.target)}>
                        <strong>{action}</strong>
                        <Icon name="chevron" size={14} />
                        <span>
                          {positions.get(edge.target)}. {target?.name}
                        </span>
                      </button>
                      {onInsert && <button
                        className="icon-button step-list__add"
                        type="button"
                        onClick={() => onInsert(edge.id)}
                        aria-label={`Вставить шаг между «${node.name}» и «${target?.name}»`}
                        title="Вставить шаг"
                      >
                        <Icon name="plus" size={17} />
                      </button>}
                    </div>
                  );
                })}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
