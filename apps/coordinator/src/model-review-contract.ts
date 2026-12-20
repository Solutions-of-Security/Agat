export type ModelReview = {
  projectId: string;
  runId: string;
  stageId: string;
  recipient: string;
  endpoint: string;
  provider: string;
  model: string;
  reference: string;
  policyRevision: number;
  historyCount: number;
  messages: {role:"system"|"user";content:string}[];
  contextSha256: string;
  reviewId: string;
  reviewSha256: string;
};

// The browser can verify the displayed fields without knowing the operator's
// credentials. The coordinator independently rebuilds this tuple on approval.
export function modelReviewContent(review: Omit<ModelReview,"reviewSha256">) {
  return JSON.stringify(["model-stage-review-v1",review.projectId,review.runId,review.stageId,
    review.recipient,review.endpoint,review.provider,review.model,review.reference,review.policyRevision,
    review.historyCount,review.messages.map(m=>[m.role,m.content]),review.contextSha256,review.reviewId]);
}

export type LaunchRecipient = {
  agentId: string;
  agentName: string;
  systemPrompt: string;
  reference: string;
  recipient: string;
  endpoint: string;
  provider: string;
  model: string;
};

export type LaunchReview = {
  projectId: string;
  processId: string | null;
  version: number | null;
  policyRevision: number;
  input: string;
  recipients: LaunchRecipient[];
  requestSha256: string;
  reviewId: string;
  reviewSha256: string;
};

export const launchReviewLimit = 8_388_608;

export function launchReviewContent(review: Omit<LaunchReview, "reviewSha256">) {
  return JSON.stringify(["model-launch-review-v1", review.projectId, review.processId, review.version,
    review.policyRevision, review.input, review.recipients.map(r => [
      r.agentId, r.agentName, r.systemPrompt, r.reference, r.recipient, r.endpoint, r.provider, r.model,
    ]), review.requestSha256, review.reviewId]);
}
