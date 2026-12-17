import { createContext } from "react";
import { parseAppRoute, type workspaceCapabilities } from "./navigation";
import type { ScenarioBlocker } from "./scenarioPreflight";

type Access = Pick<ReturnType<typeof workspaceCapabilities>,
  "canDesign" | "canManageCredentials" | "canManageGlobal" | "canManageProject" | "canCreateRuns">;

// Available to the installer, start form and follow-up in the run detail.
// View access alone does not grant rights to fix the underlying problem.
export const ReportRecoveryAccess = createContext<Access | null>(null);

export function canRecoverReport(access: Access | null, blocker: ScenarioBlocker) {
  const {href} = blocker.recovery;
  const view = parseAppRoute(href).view;
  if (!access || href.split("?", 1)[0] !== "#" + view) return false;
  switch (view) {
    case "runs": return true;
    case "agents":
    case "knowledge":
    case "processes": return access.canDesign;
    case "tools": return access.canDesign && (blocker.category !== "scopes" || access.canManageCredentials);
    case "models": return new URLSearchParams(href.split("?")[1]).get("section") === "policy"
      ? access.canManageGlobal : access.canManageProject;
    case "nodes": return access.canManageGlobal;
    case "fleet": return access.canManageProject;
    default: return false;
  }
}
