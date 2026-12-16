import type { ReportDecisionRecord } from "./types";
import { isDocumentReportVersion } from "./processPacks";

export interface ReportFactBasis {
  artifactId: string; decisionId: string; expectedRevision: number; expectedSha256: string;
}
export interface ReportClaim { id: string; text: string; sourceRefs: string[] }
export interface ReportFactPreview {
  projectId: string; artifactId: string; sourceSha256: string; decisionId: string; decisionRevision: number;
  version: number; agentId: string; claims: ReportClaim[];
}
export interface ReportFactReceipt { id: string; agentId: string; created: boolean; expiresAt: string }

export function reportFactBasis(decision: ReportDecisionRecord): ReportFactBasis {
  if (decision.decision !== "accepted") throw new Error("Выберите принятый отчёт");
  return { artifactId: decision.artifactId, decisionId: decision.id, expectedRevision: decision.revision, expectedSha256: decision.sourceSha256 };
}
export function verifiedReportFacts(preview: ReportFactPreview, basis: ReportFactBasis, project: string) {
  if (preview?.projectId !== project || preview.artifactId !== basis.artifactId || preview.sourceSha256 !== basis.expectedSha256
    || preview.decisionId !== basis.decisionId || preview.decisionRevision !== basis.expectedRevision
    || !isDocumentReportVersion(preview.version) || typeof preview.agentId !== "string" || !preview.agentId
    || !Array.isArray(preview.claims) || preview.claims.length > 100
    || preview.claims.some(c => !c || typeof c.id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(c.id)
      || typeof c.text !== "string" || !c.text.trim() || c.text.length > 4000
      || !Array.isArray(c.sourceRefs) || !c.sourceRefs.length || c.sourceRefs.length > 20
      || c.sourceRefs.some(m => typeof m !== "string" || !/^K[1-9][0-9]{0,7}$/.test(m)))
    || new Set(preview.claims.map(c => c.id)).size !== preview.claims.length) {
    throw new Error("Не удалось подтвердить утверждения этой версии отчёта");
  }
  return preview;
}
