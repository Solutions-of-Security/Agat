import type { AuthUser, GoldenEvalExperiment } from "./types";
import type { ProcessPackInstallation } from "./processPacks";

export const actions = ["draft","verify","review","approve","reject","publish","observe","rollback"] as const;
export type Action = typeof actions[number];
export const actionLabel:Record<Action,string> = {
  draft:"Создать черновик", verify:"Сохранить проверку", review:"Подтвердить условия",
  approve:"Одобрить выпуск", reject:"Отклонить", publish:"Опубликовать в проекте",
  observe:"Записать наблюдение", rollback:"Отозвать публикацию",
};
export const stageLabel = {
  empty:"Нет черновика", draft:"Черновик", verified:"Проверка сохранена", reviewed:"Условия подтверждены",
  approved:"Выпуск одобрен", published:"Опубликовано в проекте", rejected:"Отклонено", rolled_back:"Публикация отозвана",
};
type Stage = keyof typeof stageLabel;
const transitions:Record<Stage,Action[]> = {
  empty:["draft"], draft:["verify","reject"], verified:["review","reject"], reviewed:["approve","reject"],
  approved:["publish","reject"], published:["observe","rollback"], rejected:["draft"], rolled_back:["draft"],
};
export const healthLabel = {
  current:"Версия и файл подтверждены", changed:"Условия изменились. Версия скрыта.",
  file_unavailable:"Файл недоступен или изменён. Версия скрыта.", unpublished:"Нет опубликованной версии",
};
type Health = Exclude<keyof typeof healthLabel,"unpublished">;
export interface Target {version:1;manifestSha256:string}
export interface Candidate extends Target {candidateSha256:string}
export interface Receipt {action:Action;revision:string;createdAt:string;health?:Health}
export interface Journal {
  status:Stage; revision:string|null; total:number; recent:Receipt[];
  candidate:Candidate|null; policySha256:string|null;
  goldenSha256:string|null; outcomeSha256:string|null;
  publication:{revision:string;publishedAt:string;lastCheckedAt:string;health:Health;observations:number}|null;
}
export interface Conditions {
  policySha256:string|null;
  policy:{scope:string; collections:number; protectedCollections:number|null; requiresProfileQualification:boolean;
    requiresIndependentReview:boolean; controls:null|{execution:string;externalTools:string;partialStart:string;reportApproval:string}};
  blockers:string[];
}
export type Review = Conditions & {runId:string|null;artifactId:string|null};
export interface Ledger {state:Journal;review:Review|null}
export type Publication = {status:"current";publication: Target & {revision:string;publishedAt:string}}
  | {status:"changed"|"file_unavailable"|"unpublished";publication:null};
export type Preview = Conditions & Target & {candidateSha256:string|null;outcome:null|{status:string;outcomeSha256:string|null}};
export type Evaluation = {preview:Preview;goldenSha256:string|null;roles:Array<{role:string;status:string;examples:number}>};

export function releaseAccess(user: AuthUser) {
  const has = (role:"operator"|"designer"|"auditor") => user.roles.includes(role) || user.roles.includes("admin");
  const grant = (scope:string) => user.authenticationMode === "legacy" && user.local ||
    user.authenticationMode === "local" && user.principalKind === "user" && user.scopes?.includes(scope) === true;
  const design = has("designer") && grant("design");
  const decide = has("operator") && grant("approve");
  const publish = user.roles.includes("admin") && grant("admin");
  return {
    read:has("auditor") || has("operator") || has("designer"), design,
    permits(stage:Stage, action:Action) {
      return transitions[stage].includes(action) && (action === "draft" || action === "verify" ? design :
        action === "publish" || action === "rollback" ? publish : decide);
    },
  };
}

const id = (v:unknown) => typeof v === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
export const sha = (v:unknown):v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const date = (v:unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
const health = (v:unknown) => v === "current" || v === "changed" || v === "file_unavailable";
const candidate = (v:Candidate|null): v is Candidate => v?.version === 1 && sha(v.manifestSha256) && sha(v.candidateSha256);
export const sameCandidate = (a:Candidate|null, b:Preview|Candidate|null) => candidate(a) && b?.version === 1 &&
  a.manifestSha256 === b.manifestSha256 && a.candidateSha256 === b.candidateSha256;
export const currentConditions = (v:Conditions) => sha(v.policySha256) && v.policy?.scope === "example"
  && v.policy.collections === 1 && v.policy.protectedCollections === 0 && v.policy.requiresProfileQualification === false
  && v.policy.requiresIndependentReview === false && v.policy.controls?.execution === "worker"
  && v.policy.controls.partialStart === "denied" && v.policy.controls.externalTools === "denied"
  && v.policy.controls.reportApproval === "required" && Array.isArray(v.blockers) && v.blockers.length === 0;
export const canDraft = (v:Preview, target:Target) => v.version === 1 && v.manifestSha256 === target.manifestSha256
  && sha(v.candidateSha256) && Array.isArray(v.blockers) && v.blockers.every(b=>b==="scenario_unverified" || b==="example_outcome")
  && currentConditions({...v,blockers:[]});
export function eligible(items:GoldenEvalExperiment[], installation:ProcessPackInstallation, role:string) {
  return items.filter(item => item.agentId === installation.agentIds[role] && item.status === "completed" && id(item.id));
}

function uncertain():never { throw new Error("Не удалось подтвердить состояние выпуска. Обновите данные."); }

export function readPublication(body:unknown):Publication {
  const value = body as Publication;
  if (value?.status === "current" && value.publication?.version === 1 && sha(value.publication.manifestSha256)
    && sha(value.publication.revision) && date(value.publication.publishedAt)) return value;
  if (value?.publication === null && (value.status === "unpublished" || value.status === "changed" || value.status === "file_unavailable")) return value;
  return uncertain();
}

export const nextStage:Record<Action,Stage> = {draft:"draft",verify:"verified",review:"reviewed",approve:"approved",
  reject:"rejected",publish:"published",observe:"published",rollback:"rolled_back"};

export function readState(state:Journal) {
  if (!state || !Object.hasOwn(stageLabel,state.status) || !Number.isSafeInteger(state.total) || state.total<0
    || !Array.isArray(state.recent) || state.recent.length!==Math.min(state.total,20)) return uncertain();
  if (state.status === "empty") {
    if (state.total!==0 || state.revision!==null || state.candidate!==null || state.publication!==null) return uncertain();
    return state;
  }
  const latest = state.recent[0];
  if (!candidate(state.candidate) || !sha(state.revision) || !latest || latest.revision!==state.revision ||
    nextStage[latest.action]!==state.status || state.recent.some(entry=>!actions.includes(entry.action)
      || !sha(entry.revision) || !date(entry.createdAt) || (entry.action === "publish" && entry.health !== "current")
      || (entry.action === "observe" && !health(entry.health)))) return uncertain();
  let previous:Stage|null = state.total===state.recent.length ? "empty" : null;
  const seen = new Set<string>();
  for (const entry of [...state.recent].reverse()) {
    if (seen.has(entry.revision) || previous!==null && !transitions[previous].includes(entry.action)
      || entry.health!==undefined && entry.action!=="publish" && entry.action!=="observe") return uncertain();
    seen.add(entry.revision);
    previous = nextStage[entry.action];
  }
  if (!["draft","rejected"].includes(state.status) && (!sha(state.goldenSha256)||!sha(state.outcomeSha256))) return uncertain();
  if (["reviewed","approved","published","rolled_back"].includes(state.status) && !sha(state.policySha256)) return uncertain();
  const p = state.publication;
  if (state.status === "published" ? !p || !sha(p.revision) || !date(p.publishedAt) || !date(p.lastCheckedAt)
    || !health(p.health) || p.health!==latest.health || !Number.isSafeInteger(p.observations) || p.observations<0 : p!==null) return uncertain();
  if (p) {
    const published = state.recent[p.observations];
    if (p.observations>state.total-5 || p.lastCheckedAt!==latest.createdAt
      || state.recent.slice(0,p.observations).some(entry=>entry.action!=="observe")
      || published && (published.action!=="publish" || published.revision!==p.revision || published.createdAt!==p.publishedAt)) return uncertain();
  }
  return state;
}

export function readLedger(body:unknown):Ledger {
  const ledger = body as Ledger;
  const state = readState(ledger?.state);
  const r = ledger.review;
  if (r!==null && (!r || !Array.isArray(r.blockers) || !r.blockers.every(b=>typeof b==="string")
    || !sha(r.policySha256) || (state.policySha256!==null && state.policySha256 !== r.policySha256)
    || !r.policy || (r.runId!==null && !id(r.runId)) || (r.artifactId!==null && !id(r.artifactId)))) return uncertain();
  return ledger;
}

export function completeReview(r:Review|null) {
  return !!r && currentConditions(r) && id(r.runId) && id(r.artifactId);
}

export function matchesPublication(ledger:Ledger, published:Publication) {
  const {state,review} = ledger;
  if (state.status!=="published") return published.status==="unpublished";
  const p = state.publication;
  if (published.status!=="current") return published.status!=="unpublished";
  return !!p && completeReview(review) && p.revision===published.publication.revision
    && p.publishedAt===published.publication.publishedAt && state.candidate?.manifestSha256===published.publication.manifestSha256;
}

export function readResult(body:unknown, action:Action) {
  const result = body as {replayed:boolean;receipt:Receipt;state:Journal};
  const state = readState(result?.state);
  if (typeof result.replayed!=="boolean" || result.receipt?.action!==action || !sha(result.receipt.revision)
    || !date(result.receipt.createdAt) || (!result.replayed && (state.status!==nextStage[action]
      || result.receipt.revision!==state.revision || result.receipt.createdAt!==state.recent[0]?.createdAt
      || result.receipt.health!==state.recent[0]?.health))) return uncertain();
  return state;
}

export function evidence(checked:Evaluation, version:Candidate, experiments:Record<string,string>) {
  const {preview,roles,goldenSha256} = checked;
  const ids = Object.keys(experiments);
  if (!sameCandidate(version,preview) || !Array.isArray(roles) || ids.length!==3 || roles.length!==ids.length
    || !ids.every(role=>roles.filter(r=>r.role===role).length===1)
    || roles.some(r=>!["passed","failed","pending","coverage","unavailable"].includes(r.status)
      || !Number.isSafeInteger(r.examples) || r.examples<0)) return uncertain();
  if (!currentConditions(preview) || !sha(goldenSha256) || preview.outcome?.status!=="recorded"
    || !sha(preview.outcome.outcomeSha256) || roles.some(r=>r.status!=="passed" || r.examples===0)) return null;
  return {...version,experiments:{...experiments},goldenSha256,outcomeSha256:preview.outcome.outcomeSha256};
}

export const blockerText:Record<string,string> = {
  selection:"Верните учебную версию в установщике.",
  definition:"Состав пакета изменился. Сверьте процесс и роли.",
  queue:"Проверьте готовность процесса к запуску.",
  policy:"Проверьте настройки проекта.",
  protected:"Выпуск с защищёнными данными недоступен.",
  example_changed:"Исходные учебные документы изменились.",
  profile_unqualified:"Для рабочих документов нужна отдельная оценка.",
  scenario_unverified:"Запустите учебный пример и дождитесь завершения.",
  example_outcome:"Проверьте последний запуск, ссылки на источники и согласование отчёта.",
};
