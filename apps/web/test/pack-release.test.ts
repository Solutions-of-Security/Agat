import assert from "node:assert/strict";
import test from "node:test";
import { canDraft, completeReview, currentConditions, evidence, matchesPublication, readLedger, readPublication, readResult,
  releaseAccess, type Evaluation, type Journal, type Preview } from "../src/packRelease";
import type { AuthUser } from "../src/types";

const user:AuthUser = {subject:"someone", username:"operator",email:null, roles:["operator"],local:true,authenticationMode:"local",
  principalKind:"user",scopes:["read","approve"],projectIds:["default"],activeProjectId:"default"};
const manifestSha256="a".repeat(64), policySha256="b".repeat(64), candidateSha256="c".repeat(64);
const revision="d".repeat(64), goldenSha256="e".repeat(64), outcomeSha256="f".repeat(64);
const target = {version:1 as const,manifestSha256}, candidate={...target,candidateSha256};
const createdAt="2026-01-02T11:22:33.000Z";
const preview:Preview = {...candidate, policySha256, blockers:[],outcome:{status:"recorded",outcomeSha256},
  policy:{scope:"example",collections:1,protectedCollections:0,requiresProfileQualification:false,
    requiresIndependentReview:false,controls:{execution:"worker",externalTools:"denied",partialStart:"denied",reportApproval:"required"}}};
const receipt = {action:"publish" as const, revision, createdAt, health:"current" as const};
const state:Journal = {revision, total:5, status:"published", recent:[receipt,...(["approve","review","verify","draft"] as const).map(
  (action,index)=>({action,createdAt,revision:(index+1).toString().repeat(64)}))],candidate,goldenSha256,policySha256,outcomeSha256,
  publication:{revision,publishedAt:createdAt,lastCheckedAt:createdAt,observations:0,health:"current"}};
const review = {...preview,runId:"run",artifactId:"file"};

test("release actions match both the phase and personal permissions",()=>{
  const operator=releaseAccess(user), admin=releaseAccess({...user,roles:["admin"],scopes:["read","admin"]});
  assert.ok(operator.permits("verified","review"));
  assert.ok(operator.permits("reviewed","approve"));
  assert.ok(operator.permits("approved","reject"));
  assert.ok(operator.permits("published","observe"));
  assert.ok(!operator.permits("approved","publish") && !operator.permits("published","rollback"));
  assert.ok(!operator.permits("draft","approve") && !operator.permits("published","reject"));
  assert.ok(admin.permits("approved","publish") && admin.permits("published","rollback"));
  assert.ok(!admin.permits("reviewed","approve") && !admin.permits("published","observe"));
  assert.equal(releaseAccess({...user,roles:["viewer"]}).read,false);
  assert.ok(releaseAccess({...user,roles:["auditor"]}).read);
  for (const who of [{...user,principalKind:"service" as const},{...user,authenticationMode:"oidc" as const,local:false},
    {...user,roles:["auditor"] as const},{...user,scopes:["read","run"]}]) {
    assert.equal(releaseAccess({...who,roles:[...who.roles]}).permits("reviewed","approve"),false);
  }
  const designer=releaseAccess({...user,roles:["designer"],scopes:["read","design"]});
  assert.ok(designer.permits("rejected","draft") && designer.permits("rolled_back","draft") && designer.permits("draft","verify"));
  assert.equal(designer.permits("verified","review"),false);
});

test("a draft may await a run but evidence and approval require the verified original configuration",()=>{
  assert.ok(canDraft({...preview,blockers:["scenario_unverified"]},target));
  assert.ok(!canDraft({...preview,blockers:["queue"]},target));
  assert.ok(!canDraft(preview,{...target,manifestSha256:revision}));
  assert.ok(completeReview(review));
  assert.ok(!completeReview({...review,runId:null}) && !completeReview({...review,artifactId:"?"}));
  for (const invalid of [{scope:"project"},{controls:null},{requiresIndependentReview:true},{requiresProfileQualification:true},
    {protectedCollections:1},{collections:2},{controls:{...preview.policy.controls!,partialStart:"allowed"}}]) {
    const changed={...review, policy:{...review.policy,...invalid}};
    assert.equal(currentConditions(changed),false);
    assert.equal(canDraft(changed,target),false);
  }
  const experiments = {researcher:"first",analyst:"second",reviewer:"third"};
  const evaluation:Evaluation = {preview,goldenSha256,
    roles:Object.keys(experiments).map(role=>({role,status:"passed",examples:1}))};
  assert.deepEqual(evidence(evaluation,candidate,experiments),{...candidate,experiments,goldenSha256,outcomeSha256});
  assert.equal(evidence({...evaluation,goldenSha256:null},candidate,experiments),null);
  assert.equal(evidence({...evaluation,preview:{...preview,outcome:null}},candidate,experiments),null);
  assert.throws(()=>evidence(evaluation,{...candidate,candidateSha256:revision},experiments));
  assert.throws(()=>evidence({...evaluation,roles:evaluation.roles.slice(1)},candidate,experiments));
});

test("a partial, conflicting or malformed response cannot be presented as an accepted decision",()=>{
  assert.deepEqual(readLedger({state,review}),{state,review});
  assert.deepEqual(readLedger({state,review:null}).review,null);
  const result = {receipt,state,replayed:false};
  assert.deepEqual(readResult(result,"publish"),state);
  for (const invalid of [{total:3},{status:"approved"},{revision:policySha256},{recent:[]},{publication:null},
    {publication:{...state.publication,health:"changed"}},{candidate:{...candidate,version:2}},{policySha256:null}]) {
    assert.throws(()=>readLedger({state:{...state,...invalid},review}));
  }
  for (const invalid of [{},{receipt},{...result,replayed:null},{...result,receipt:{...receipt,createdAt:"bad"}},
    {...result,receipt:{...receipt,revision:policySha256}}]) assert.throws(()=>readResult(invalid,"publish"));
  assert.throws(()=>readResult(result,"approve"));
  const approve = {action:"approve",revision,createdAt};
  assert.throws(()=>readLedger({state:{...state,status:"approved",total:1,recent:[approve],publication:null},review}));
  assert.throws(()=>readLedger({state:{...state,recent:[receipt,approve,...state.recent.slice(2)]},review}));
  assert.throws(()=>readLedger({state,review:{...review,policySha256:revision}}));
  const current = {status:"current",publication:{...target,revision,publishedAt:createdAt}};
  const published = readPublication(current);
  assert.deepEqual(published,current);
  assert.ok(matchesPublication({state,review},published));
  assert.ok(!matchesPublication({state,review:null},published));
  assert.ok(!matchesPublication({state,review},readPublication({...current,
    publication:{...current.publication,publishedAt:"2026-01-02T11:22:34.000Z"}})));
  for (const value of [{observations:1},{publishedAt:"2026-01-02T11:22:34.000Z"},{revision:policySha256}]) {
    assert.throws(()=>readLedger({state:{...state,publication:{...state.publication,...value}},review}));
  }
  assert.throws(()=>readPublication({...current,status:"changed"}));
  assert.throws(()=>readPublication({status:"current",publication:null}));
});

test("the twentieth observation can move publication beyond the history window without breaking the chain",()=>{
  for (const observations of [19,20,21]) {
    const latest = Array.from({length:observations},(_,i)=>({
      action:"observe" as const, health:"current" as const, revision:(i+17).toString(16).padStart(64,"0"), createdAt,
    })).reverse();
    const recent=[...latest,...state.recent].slice(0,20);
    const window={...state,total:state.total+observations,revision:recent[0]!.revision,recent,
      publication:{...state.publication!,observations}};
    assert.equal(readLedger({state:window,review}).state.publication?.observations,observations);
    const invalid = recent.map((entry,i)=>i===10 ? {...entry,action:"approve",health:undefined} : entry);
    assert.throws(()=>readLedger({state:{...window,recent:invalid},review}));
    assert.throws(()=>readLedger({state:{...window,publication:{...window.publication,observations:18}},review}));
    if (observations===19) {
      assert.throws(()=>readLedger({state:{...window,publication:{...window.publication,revision:policySha256}},review}));
    }
  }
});
