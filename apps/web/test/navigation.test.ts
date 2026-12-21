import assert from "node:assert/strict";
import test from "node:test";

import {
  canAccessView,
  formatAppRoute,
  getBreadcrumbs,
  getMobilePinnedView,
  getNavigationGroups,
  getPrimaryNavigation,
  getRoleCapabilities,
  workspaceCapabilities,
  parseAppRoute,
  approvalRequestRoute,
  publishedFormRoute,
  outboundTaskRoute,
} from "../src/navigation.ts";
import {linkedApproval} from "../src/components/LinkedApproval.tsx";
import type { AgatRole, AuthUser, Overview, ViewId } from "../src/types.ts";

test("local project and global credentials expose only the applicable operations", () => {
  const principal: AuthUser = { roles: ["admin"], subject: "local", username: "reader", email: null, local: true,
    projectIds: ["blue"], activeProjectId: "blue", authenticationMode: "local", principalKind: "user",
    scopes: ["admin", "read", "run", "approve"], globalProjectAccess: false };
  const project = workspaceCapabilities(principal);
  assert.equal(project.canManageProject, true);
  assert.equal(project.canReadMemoryHistory, true);
  assert.equal(project.canChangeMemory, false);
  for (const kind of ["user", "service"] as const) {
    const editor = workspaceCapabilities({...principal, principalKind: kind, roles: ["designer"], scopes: ["design"]});
    assert.equal(editor.canReadMemoryHistory, false);
    assert.equal(editor.canChangeMemory, kind === "user");
    assert.equal(workspaceCapabilities({...principal, principalKind: kind}).canReadMemoryHistory, kind === "user");
  }
  assert.equal(project.canManageGlobal, false);
  assert.equal(project.canReadWorkerPools, false);
  assert.equal(project.canManageScheduler, false);
  assert.equal(project.canDecideApprovals, true);
  assert.equal(project.canDesign, false);
  const global = workspaceCapabilities({ ...principal, globalProjectAccess: true, projectIds: ["*"] });
  assert.equal(global.canReadWorkerPools, true);
  assert.equal(global.canManageGlobal, true);
  assert.equal(global.canManageScheduler, true);
  const narrowed = workspaceCapabilities({ ...principal, globalProjectAccess: true, projectIds: ["*"], scopes: ["read"] });
  assert.equal(narrowed.canReadWorkerPools, true);
  assert.equal(narrowed.canReadConnections, true);
  assert.equal(narrowed.canManageProject, false);
  assert.equal(workspaceCapabilities({...principal, roles:["designer"]}).canReadConnections, false);
  assert.equal(workspaceCapabilities({...principal, scopes:["admin"]}).canReadConnections, false);
  assert.equal(narrowed.canDecideApprovals || narrowed.canCreateRuns || narrowed.canManageProject || narrowed.canManageGlobal, false);
  assert.equal(workspaceCapabilities({ ...principal, roles: ["operator"], principalKind: "service" }).canDecideApprovals, false);
  assert.equal(workspaceCapabilities({ ...principal, roles: ["auditor"], globalProjectAccess: true }).canReadWorkerPools, false);
  const oidc = workspaceCapabilities({ ...principal, roles: ["auditor"], local: false, authenticationMode: "oidc", scopes: [] });
  assert.equal(oidc.canReadWorkerPools, true);
  assert.equal(oidc.canManageGlobal, false);
  assert.equal(workspaceCapabilities(null).canReadWorkerPools, false);
  assert.equal(narrowed.canReviewExtraction, false);
  assert.equal(narrowed.canExportKnowledge, true);
  assert.equal(workspaceCapabilities(null).canReviewWorkspace, false);
  for (const role of ["admin", "designer", "auditor", "operator", "viewer"] as const) {
    const user = { ...principal, roles: [role] };
    assert.equal(workspaceCapabilities({ ...user, scopes: ["read"] }).canReviewWorkspace,
      ["admin", "designer", "auditor"].includes(role));
    assert.equal(workspaceCapabilities({ ...user, scopes: ["design"] }).canReviewWorkspace, false);
  }
  assert.equal(narrowed.canCreateRuns, false);
  const reviewer = { ...principal, scopes: ["read", "review"] };
  assert.equal(workspaceCapabilities(reviewer).canReviewExtraction, true);
  assert.equal(workspaceCapabilities(reviewer).canDesign, false);
  assert.equal(workspaceCapabilities({ ...reviewer, principalKind: "service" }).canReviewExtraction, false);
  assert.equal(workspaceCapabilities({ ...reviewer, roles: ["operator"] }).canReviewExtraction, false);
  assert.equal(workspaceCapabilities({ ...principal, scopes: ["design"] }).canReviewExtraction, false);
  assert.equal(workspaceCapabilities({ ...principal, scopes: ["design"] }).canExportKnowledge, false);
  assert.equal(workspaceCapabilities({ ...principal, authenticationMode: "oidc", scopes: [] }).canReviewExtraction, true);
});

const roles: AgatRole[] = ["admin", "designer", "operator", "viewer", "auditor"];

const expectedGroupedViews: Record<AgatRole, ViewId[]> = {
  admin: ["agents", "processes", "knowledge", "evals", "nodes", "models", "fleet", "tools", "a2a"],
  designer: ["agents", "processes", "knowledge", "evals", "tools", "a2a"],
  operator: ["knowledge", "evals", "tools", "a2a"],
  viewer: ["knowledge"],
  auditor: ["knowledge", "evals", "nodes", "fleet", "tools", "a2a"],
};

test("каждая роль получает не более пяти пунктов первого уровня", () => {
  for (const role of roles) {
    assert.deepEqual(
      getPrimaryNavigation([role]).map((item) => item.id),
      ["overview", "runs", "approvals"],
    );
    assert.ok(getPrimaryNavigation([role]).length + getNavigationGroups([role]).length <= 5);
  }
});

test("группы навигации соответствуют матрице ролей", () => {
  for (const role of roles) {
    const actual = getNavigationGroups([role]).flatMap((group) => group.items.map((item) => item.id));
    assert.deepEqual(actual, expectedGroupedViews[role]);
  }
});

test("скрытые deep links отклоняются той же матрицей", () => {
  for (const role of roles) {
    const visible = new Set<ViewId>(["overview", "runs", "approvals", ...expectedGroupedViews[role]]);
    const allViews: ViewId[] = [
      "overview", "runs", "approvals", "agents", "processes", "knowledge", "evals", "nodes", "models", "fleet", "tools", "a2a",
    ];
    for (const view of allViews) assert.equal(canAccessView(view, [role]), visible.has(view), `${role}:${view}`);
  }
});

test("read-only роли не получают изменяющие действия", () => {
  for (const role of ["viewer", "auditor"] as const) {
    assert.deepEqual(getRoleCapabilities([role]), {
      canCreateRuns: false,
      canCancelRuns: false,
      canDecideApprovals: false,
      canDesign: false,
      canManageScheduler: false,
      canReplayRuns: false,
    });
  }

  assert.deepEqual(getRoleCapabilities(["operator"]), {
    canCreateRuns: true,
    canCancelRuns: true,
    canDecideApprovals: true,
    canDesign: false,
    canManageScheduler: false,
    canReplayRuns: true,
  });

  assert.deepEqual(getRoleCapabilities(["admin"]), {
    canCreateRuns: true,
    canCancelRuns: true,
    canDecideApprovals: true,
    canDesign: true,
    canManageScheduler: true,
    canReplayRuns: true,
  });
});

test("run deep links сохраняют выбранный запуск и безопасно разбираются", () => {
  const runId = "run/отчёт 42";
  const hash = formatAppRoute("runs", runId);

  assert.equal(hash, "#runs/run%2F%D0%BE%D1%82%D1%87%D1%91%D1%82%2042");
  assert.deepEqual(parseAppRoute(hash), { view: "runs", runId, approvalId: null });
  assert.deepEqual(parseAppRoute("#approvals?history=1"), { view: "approvals", runId: null, approvalId: null, approvalHistory: true });
  assert.deepEqual(parseAppRoute("#approvals/approval-run?history=1"), { view: "approvals", runId: "approval-run", approvalId: null });
  assert.deepEqual(parseAppRoute("#approvals/approval-run"), { view: "approvals", runId: "approval-run", approvalId: null });
  assert.equal(formatAppRoute("approvals", "approval-run", "mcp:call/42"), "#approvals/approval-run/mcp%3Acall%2F42");
  assert.deepEqual(parseAppRoute("#approvals/approval-run/mcp%3Acall%2F42"), { view: "approvals", runId: "approval-run", approvalId: "mcp:call/42" });
  assert.deepEqual(parseAppRoute("#runs"), { view: "runs", runId: null, approvalId: null });
  assert.deepEqual(parseAppRoute("#runs/broken/extra"), { view: "runs", runId: null, approvalId: null });
  assert.deepEqual(parseAppRoute("#runs/%E0%A4%A"), { view: "runs", runId: null, approvalId: null });
  assert.deepEqual(parseAppRoute("#unknown"), { view: "overview", runId: null, approvalId: null });
});

test("закреплённый mobile-раздел всегда доступен роли", () => {
  const expected: Record<AgatRole, ViewId | null> = {
    admin: "processes",
    designer: "processes",
    operator: "knowledge",
    viewer: null,
    auditor: "evals",
  };

  for (const role of roles) {
    const pinned = getMobilePinnedView([role]);
    assert.equal(pinned, expected[role]);
    if (pinned) assert.equal(canAccessView(pinned, [role]), true);
  }
});

test("navigation ids не дублируются, breadcrumbs сохраняют контекст", () => {
  for (const role of roles) {
    const ids = [
      ...getPrimaryNavigation([role]),
      ...getNavigationGroups([role]).flatMap((group) => group.items),
    ].map((item) => item.id);
    assert.equal(new Set(ids).size, ids.length);
  }

  assert.deepEqual(getBreadcrumbs("overview"), ["Обзор"]);
  assert.deepEqual(getBreadcrumbs("processes"), ["Обзор", "Создание", "Процессы"]);
  assert.deepEqual(getBreadcrumbs("fleet"), ["Обзор", "Администрирование", "Инфраструктура", "Fleet / HA"]);
});

test("A2A receipts target exactly one local task and never infer a task from a broken link", () => {
  const id = "f22ba5a4-26e6-46d4-96b6-be47865dc5dc";
  assert.deepEqual(parseAppRoute(outboundTaskRoute(id)), { view: "a2a", runId: null, approvalId: null, outboundTaskId: id });
  assert.equal(parseAppRoute("#a2a").outboundTaskId, undefined);
  assert.equal(parseAppRoute("#models?outbound=" + id).outboundTaskId, undefined);
  for (const link of ["#a2a?outbound=", "#a2a?outbound=..%2Fsecret", "#a2a?outbound=" + id + "?bad",
    "#a2a/other?outbound=" + id, outboundTaskRoute(id) + "&outbound=" + id, "#a2a?outbound=%E0%A4%A"]) {
    assert.equal(parseAppRoute(link).outboundTaskId, null);
  }
});

test("a published form link pins one project, UUID and positive version without run data", () => {
  const target = {projectId: "team-1", processId: "0c96a01a-2990-4329-9983-f20c8d1466c6", version: 23};
  const hash = publishedFormRoute(target);
  const route = {view: "runs", runId: null, approvalId: null};
  assert.deepEqual(parseAppRoute(hash), {...route, formTarget: target});
  for (const invalid of [
    hash.replace("23", "0"), hash.replace("23", "023"), hash.replace("23", "1.5"), hash.replace("23", "1e2"),
    hash.replace("23", "9007199254740992"), hash.replace("team-1", ".."), hash.replace("team-1", ""),
    hash.replace(target.processId, "unknown"), hash.replace(target.processId, ""),
    hash.replace("#runs?", "#runs/run-id?"), hash + "&version=23", hash + "&projectId=team-1",
    hash + "&formId=" + target.processId, hash + "&input=data", hash.split("&version")[0]!,
  ]) assert.deepEqual(parseAppRoute(invalid), {...route, formTarget: null}, invalid);
  assert.deepEqual(parseAppRoute("#runs"), route);
});

test("approval links cannot degrade into another request, history or an unscoped queue", () => {
  const target = {projectId: "team-1", runId: "89652016-a3d0-446a-937d-3f280a970dfa", requestId: "stage:4883bb94-37dd-42e4-aa0d-f2a3f2273af2"};
  const route = {view: "approvals", runId: null, approvalId: null};
  const link = approvalRequestRoute(target);
  assert.deepEqual(parseAppRoute(link), {...route, approvalTarget: target});
  const tool = {...target, requestId: target.requestId.replace("stage:", "mcp:")};
  assert.deepEqual(parseAppRoute(approvalRequestRoute(tool)), {...route, approvalTarget: tool});
  for (const invalid of [
    link.toLowerCase(), "#approvals?request", "#approvals?", "#approvals?history=1&request",
    link.replace("stage", "invalid"), link.replace("team-1", ".."), link.replace(target.runId, "%00"),
    link + "&history=1", link + "&requestId=x", link + "&decision=approve", link + "&projectId=default",
    link.replace("#approvals?", "#approvals/another?"), link.split("&projectId")[0]!, "#approvals?runId=x&projectId=y",
  ]) assert.deepEqual(parseAppRoute(invalid), {...route, approvalTarget: null});
  assert.deepEqual(parseAppRoute("#approvals?history=1"), {...route, approvalHistory: true});
});

test("a request link needs a live grant and the exact pending operation", () => {
  const target = {projectId: "default", runId: "one", requestId: "mcp:call"};
  const user = {subject: "reader", authenticationMode: "local", principalKind: "user", roles: ["operator"], scopes: ["read", "approve"],
    projectIds: ["default"]} as AuthUser;
  const approval = {kind: "mcp_tool", callId: "call", runId: "one", expiresAt: new Date(Date.now() + 60_000).toISOString()};
  const snapshot = {localAccess: user, project: {id: "default"}, approvals: [approval]} as unknown as Overview;
  const resolve = (part: Partial<Overview>) => linkedApproval(target, "default", {...snapshot, ...part}, user);
  assert.equal(resolve({}), approval);
  assert.equal(resolve({approvals: []}), null);
  for (const localAccess of [{...user, subject: "other"}, {...user, projectIds: []}, {...user, scopes: ["read"]},
    {...user, scopes: ["approve"]}, {...user, roles: ["viewer"] as AgatRole[]}]) assert.equal(resolve({localAccess}), null);
  assert.equal(linkedApproval(target, "default", snapshot, {...user, principalKind: "service"}), null);
  assert.equal(linkedApproval({...target, runId: "two"}, "default", snapshot, user), null);
  assert.equal(linkedApproval({...target, requestId: "stage:call"}, "default", snapshot, user), null);
  for (const expiresAt of ["unknown", "2000-01-01T00:00:00Z"]) {
    approval.expiresAt = expiresAt;
    assert.equal(resolve({}), null);
  }
});
