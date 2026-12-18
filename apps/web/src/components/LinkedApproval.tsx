import {useActiveRequest} from "./CopyProjectLink";
import {approvalIdentity} from "../approvalInbox";
import {workspaceCapabilities, type ApprovalTarget} from "../navigation";
import type {Approval, AuthUser, Overview} from "../types";

// Resolve against one fresh authorized project snapshot. Never look up ids
// from the URL outside that snapshot or fall through to the inbox default.
export function linkedApproval(target: ApprovalTarget | null, projectId: string, overview: Overview, user: AuthUser) {
  if (!target || projectId !== target.projectId || overview.project?.id !== projectId) return null;
  const grants = user.authenticationMode === "local" ? overview.localAccess
    : user.authenticationMode === "oidc" ? overview.oidcAccess : undefined;
  if ((user.authenticationMode === "local" || user.authenticationMode === "oidc") &&
    (!grants || grants.subject !== user.subject || (!grants.globalProjectAccess && !grants.projectIds?.includes(projectId)))) return null;
  if (user.authenticationMode === "local" && !overview.localAccess?.scopes?.includes("read")) return null;
  const effective = grants ? {...user, roles: grants.roles, scopes: overview.localAccess?.scopes} : user;
  if (!workspaceCapabilities(effective).canDecideApprovals) return null;
  const approval = overview.approvals.find(item => item.runId === target.runId && approvalIdentity(item) === target.requestId);
  if (!approval || (approval.kind === "mcp_tool" && approval.expiresAt && !(Date.parse(approval.expiresAt) > Date.now()))) return null;
  return approval;
}

export function LinkedApproval({approval, checking, failed, busy, onOpen, onRetry, onBack}: {
  approval: Approval | null;
  checking: boolean;
  failed: boolean;
  busy: boolean;
  onOpen: () => void;
  onRetry: () => void;
  onBack: () => void;
}) {
  const current = useActiveRequest(approval?.kind === "mcp_tool" ? approval.expiresAt : null);
  return (
    <main className="main-column section-page" id="approvals">
      <div className="page-title page-title--section"><h1>Запрос по ссылке</h1></div>
      <section className="linked-form" aria-label="Проверка запроса">
        {checking ? <p role="status">Проверяем запрос и права…</p>
          : failed ? <>
            <p role="alert">Не удалось проверить запрос.</p>
            <button className="button button--secondary" type="button" onClick={onRetry}>Проверить снова</button>
          </> : approval && current ? <>
            <div>
              <strong>{approval.runName}</strong>
              <p>{approval.kind === "mcp_tool" ? "Вызов инструмента" : approval.mode === "input" ? "Ввод данных" : "Согласование этапа"}</p>
              <small>Открытие запроса не отправляет ответ.</small>
            </div>
            <button className="button button--primary" type="button" disabled={busy} onClick={onOpen}>Открыть запрос</button>
          </> : <p role="status">Запрос недоступен. Проверьте выбранный проект, право согласования и актуальность ссылки.</p>}
      </section>
      <button className="button button--secondary" type="button" onClick={onBack}>Все согласования</button>
    </main>
  );
}
