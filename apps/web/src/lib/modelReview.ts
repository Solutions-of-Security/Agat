import { modelReviewContent, type ModelReview } from "../../../coordinator/src/model-review-contract";
import type { StageApproval } from "../types";

export type ConfirmModelReview = {
  projectId:string;
  stageId:string;
  reviewSha256:string;
  checkContext:()=>void;
};

export type CheckedModelReview = {
  data:ModelReview;
  confirmation:ConfirmModelReview;
};

export async function digest(text:string) {
  const hash = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), byte=>byte.toString(16).padStart(2,"0")).join("");
}

export async function checkedModelReview(raw:unknown,projectId:string,stage:StageApproval,
  checkContext:()=>void):Promise<CheckedModelReview> {
  const data=raw as ModelReview | null;
  const invalid=()=>new Error("Не удалось проверить состав передачи");
  if (!data || Object.keys(data).length!==14 || data.projectId!==projectId || data.runId!==stage.runId
      || data.stageId!==stage.stageId || !stage.modelReviewRequired
      || !Number.isSafeInteger(data.historyCount) || data.historyCount<0
      || !Number.isSafeInteger(data.policyRevision) || data.policyRevision<0
      || ![data.recipient,data.endpoint,data.provider,data.reference,data.model].every(s=>typeof s==="string"&&!!s.trim())
      || ![data.reviewId,data.reviewSha256,data.contextSha256].every(s=>typeof s==="string"&&/^[0-9a-f]{64}$/.test(s))
      || !Array.isArray(data.messages) || data.messages.length!==2
      || data.messages.some((m,i)=>m?.role!==(i===0?"system":"user") || typeof m.content!=="string"
        || Object.keys(m).length!==2)) throw invalid();
  const [messages,review]=await Promise.all([
    digest(JSON.stringify(data.messages.map(m=>[m.role,m.content]))),
    digest(modelReviewContent(data)),
  ]);
  checkContext();
  if (messages!==data.contextSha256 || review!==data.reviewSha256) throw invalid();
  return {data,confirmation:{projectId,stageId:stage.stageId,reviewSha256:review,checkContext}};
}
