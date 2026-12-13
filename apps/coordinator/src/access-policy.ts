import type { AgatRole } from "./auth.js";

// Shared by HTTP authorization and machine-interface discovery. Adding a
// transport must never introduce a second source of role grants.
export const READ_ROLES: readonly AgatRole[] = ["admin", "designer", "operator", "viewer", "auditor"];
export const DESIGN_ROLES: readonly AgatRole[] = ["admin", "designer"];
export const EXECUTE_ROLES: readonly AgatRole[] = ["admin", "designer", "operator"];
export const APPROVE_ROLES: readonly AgatRole[] = ["admin", "operator"];
export const ADMIN_ROLES: readonly AgatRole[] = ["admin"];
export const EXPORT_ROLES: readonly AgatRole[] = ["admin", "designer", "auditor"];

export function hasAllowedRole(roles: ReadonlySet<AgatRole>, allowed: readonly AgatRole[]): boolean {
  return allowed.some((role) => roles.has(role));
}
