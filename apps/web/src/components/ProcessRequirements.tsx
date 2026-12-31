import type { KnowledgeCollection, McpOverview } from "../types";
import { KnowledgeCollectionPicker } from "./KnowledgeCollectionPicker";

interface Props {
  mcp: McpOverview;
  collections: KnowledgeCollection[];
  toolNames: string;
  collectionIds: string[];
  onTools: (value: string) => void;
  onCollections: (ids: string[]) => void;
}

function toggle(selected: string[], value: string) {
  return selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value];
}

export function ProcessRequirements({ mcp, collections, toolNames, collectionIds, onTools, onCollections }: Props) {
  const selected = [...new Set(toolNames.split(/[\s,]+/).filter(Boolean))];
  const choices = mcp.servers.flatMap((server) =>
    server.tools.map((tool) => ({
      id: tool.publicName,
      label: [server.name, tool.title || tool.name].join(" · "),
    })),
  );
  const missing = selected.filter((id) => !choices.some((tool) => tool.id === id));
  return (
    <section className="process-requirements" aria-labelledby="requirements-title">
      <h2 id="requirements-title">Требования к процессу</h2>
      <p>Выбранные ресурсы понадобятся при каждом запуске после публикации.</p>
      <div id="process-required-knowledge" tabIndex={-1}>
        <KnowledgeCollectionPicker
          legend="Обязательные коллекции"
          collections={collections}
          selectedIds={collectionIds}
          onToggle={(id) => onCollections(toggle(collectionIds, id))}
        />
      </div>
      <fieldset className="process-tool-choice">
        <legend>Обязательные инструменты MCP</legend>
        {choices.map(({ id, label }) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={selected.includes(id)}
              onChange={() => onTools(toggle(selected, id).join(", "))}
            />
            <span>
              {label}
              <small>{id}</small>
            </span>
          </label>
        ))}
        <details open={missing.length > 0 || undefined}>
          <summary>Указать имена инструментов вручную</summary>
          <label className="field">
            <span>Публичные имена через запятую</span>
            <input
              value={toolNames}
              onChange={(event) => onTools(event.target.value)}
              placeholder="namespace__tool, namespace__other"
            />
          </label>
          {missing.length > 0 && (
            <p>В списке подключений пока нет {missing.join(", ")}. Проверьте имена и доступ перед запуском.</p>
          )}
        </details>
      </fieldset>
    </section>
  );
}
