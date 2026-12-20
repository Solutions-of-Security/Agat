import { launchReviewContent, type LaunchReview } from "../../../coordinator/src/model-review-contract";
import type { CreateRunRequest, StartProcessRequest } from "../types";
import { digest } from "./modelReview";

export type LaunchRequest = CreateRunRequest | StartProcessRequest;

export type LaunchConfirmation = {
  projectId: string;
  processId: string | null;
  request: string;
  reviewSha256: string;
  checkContext: () => void;
};

export type CheckedLaunch = { data: LaunchReview; confirmation: LaunchConfirmation };

export async function checkedLaunchReview(raw: unknown, projectId: string, processId: string | null,
  request: string, checkContext: () => void): Promise<CheckedLaunch> {
  // Read the exact snapshot sent for preview, including attachment bytes and field order.
  const payload = JSON.parse(request) as LaunchRequest;
  const data = raw as LaunchReview | null;
  const invalid = () => new Error("Не удалось проверить состав передачи. Повторите проверку.");
  const targets = new Set(payload.publicModelContext);
  if (!data || Object.keys(data).length !== 9 || data.projectId !== projectId || data.processId !== processId
    || !Number.isSafeInteger(data.policyRevision) || data.policyRevision < 0 || typeof data.input !== "string"
    || ![data.requestSha256, data.reviewId, data.reviewSha256].every(s => typeof s === "string" && /^[0-9a-f]{64}$/.test(s))
    || !targets.size || targets.size !== payload.publicModelContext?.length
    || !Array.isArray(data.recipients) || !data.recipients.length
    || data.recipients.some(r => !r || Object.keys(r).length !== 8 || typeof r.systemPrompt !== "string"
      || ![r.agentId, r.agentName, r.recipient, r.endpoint, r.provider, r.model].every(s => typeof s === "string" && !!s.trim())
      || !targets.has(r.reference))
    || new Set(data.recipients.map(r => r.reference)).size !== targets.size) throw invalid();
  if (processId === null) {
    if (data.version !== null || !("agentIds" in payload) || data.input !== payload.input.trim()) throw invalid();
    let next = 0;
    for (const recipient of data.recipients) {
      const index = payload.agentIds.indexOf(recipient.agentId, next);
      if (index < 0) throw invalid();
      next = index + 1;
    }
  } else if (!("version" in payload) || !Number.isSafeInteger(payload.version)
      || !data.version || data.version < 1 || data.version !== payload.version) throw invalid();
  const [input, review] = await Promise.all([digest(request), digest(launchReviewContent(data))]);
  checkContext();
  if (input !== data.requestSha256 || review !== data.reviewSha256) throw invalid();
  return {data, confirmation: {projectId, processId, request, reviewSha256: review, checkContext}};
}
