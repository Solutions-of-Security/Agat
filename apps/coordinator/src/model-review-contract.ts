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
