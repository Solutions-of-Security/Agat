import { matchesSearch, normalizeSearch } from "./searchText";
import { approvalIdentity } from "./approvalInbox";
import type { IconName } from "./components/Icon";
import { getNavigationGroups, getPrimaryNavigation, getRoleCapabilities } from "./navigation";
import type { AgatRole, Overview, ProjectSummary, ViewId } from "./types";

export type Command =
  | { type: "view"; view: ViewId }
  | { type: "run"; id: string }
  | { type: "approval"; runId: string; id: string }
  | { type: "process"; id: string }
  | { type: "switchProject"; id: string }
  | { type: "collection"; id: string }
  | { type: "launch"; agentId?: string }
  | { type: "newAgent" | "newProcess" | "newProject" | "newMcp" };

export interface SearchItem {
  label: string;
  category: string;
  icon: IconName;
  command: Command;
  keywords?: string;
}

type Workspace = Pick<Overview, "agents" | "runs" | "processes" | "approvals" | "knowledge"> & { mcp?: Pick<Overview["mcp"], "enabled"> };

export function workspaceItems(
  overview: Workspace,
  roles: AgatRole[],
  availableProjects: Pick<ProjectSummary, "id" | "name">[] = [],
  access?: {canDesign: boolean; canCreateRuns: boolean; canManageGlobal: boolean},
): SearchItem[] {
  const { canCreateRuns, canDesign } = access ?? getRoleCapabilities(roles);
  const items: SearchItem[] = [];
  if (canCreateRuns)
    items.push({
      label: "Новый запуск",
      category: "Действие",
      icon: "play",
      command: { type: "launch" },
      keywords: "задача запустить",
    });
  if (canDesign) {
    items.push({ label: "Новый агент", category: "Действие", icon: "bot", command: { type: "newAgent" } });
    items.push({
      label: "Новый процесс",
      category: "Действие",
      icon: "workflow",
      command: { type: "newProcess" },
      keywords: "шаблоны каталог",
    });
    if (overview.mcp?.enabled)
      items.push({ label: "Новый MCP-сервер", category: "Действие", icon: "plus", command: { type: "newMcp" } });
  }
  if (access?.canManageGlobal ?? roles.includes("admin"))
    items.push({ label: "Создать проект", category: "Действие", icon: "plus", command: { type: "newProject" } });
  const aliases: Partial<Record<ViewId, string>> = {
    nodes: "worker машины вычислительные узлы подключить",
    models: "маршрутизация правила выбора допуски к данным model router",
    tools: "интеграции шлюз сервер инструменты mcp gateway",
    fleet: "флот fleet ha состояние системы очереди лимиты инфраструктура",
    a2a: "агенты интеграции связи внешние a2a endpoint",
  };
  const views = [...getPrimaryNavigation(roles), ...getNavigationGroups(roles).flatMap((group) => group.items)];
  for (const view of views) {
    items.push({
      label: view.label,
      icon: view.icon,
      category: "Раздел",
      keywords: aliases[view.id],
      command: { type: "view", view: view.id },
    });
  }
  for (const approval of overview.approvals) {
    items.push({
      label: `${approval.runName} · ${approval.agentName}`,
      category: "Согласование",
      icon: "shield",
      command: { type: "approval", runId: approval.runId, id: approvalIdentity(approval) },
    });
  }
  if (canCreateRuns) {
    for (const agent of overview.agents) {
      items.push({
        label: agent.name,
        icon: "bot",
        category: "Запустить агента",
        keywords: agent.role,
        command: { type: "launch", agentId: agent.id },
      });
    }
  }
  if (canDesign) {
    for (const process of overview.processes) {
      items.push({
        label: process.name,
        icon: "workflow",
        category: "Процесс",
        command: { type: "process", id: process.id },
      });
    }
  }
  for (const collection of overview.knowledge.collections) {
    items.push({
      label: collection.name,
      icon: "layers",
      category: "Коллекция",
      command: { type: "collection", id: collection.id },
    });
  }
  for (const run of overview.runs) {
    items.push({
      label: run.name,
      icon: "runs",
      category: "Запуск",
      keywords: [run.id, ...run.stages.map((stage) => stage.agent.name)].join(" "),
      command: { type: "run", id: run.id },
    });
  }
  for (const { id, name } of availableProjects) {
    items.push({
      label: name,
      icon: "layers",
      category: "Сменить проект",
      keywords: id,
      command: { type: "switchProject", id },
    });
  }
  return items;
}

export function searchWorkspace(items: SearchItem[], query: string) {
  const text = normalizeSearch(query);
  if (!text) return items.filter((item) => item.category === "Действие" || item.command.type === "view");
  const words = text.split(" ");
  return items
    .flatMap((item) => {
      const label = normalizeSearch(item.label);
      if (!matchesSearch(`${label} ${item.category} ${item.keywords ?? ""}`, words)) return [];
      return [{ item, order: label === text ? 0 : label.startsWith(text) ? 1 : label.includes(text) ? 2 : 3 }];
    })
    .sort((a, b) => a.order - b.order)
    .map(({ item }) => item);
}
