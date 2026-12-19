import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {arms, models, study, studyManifest, type Arm} from "../../../scripts/lib/report-profile-study.js";
import {sha} from "../../../scripts/lib/report-comparison-cases.js";
import type {AgatStore} from "../src/database.js";
import {getInternalReportPack, internalReportGraph} from "../src/process-packs.js";
import type {CreateAgentInput} from "../src/types.js";

// The rules adapter is local to the study. It never addresses a model.
export const rulesAdapter = "study-rules:v1";
const table = getInternalReportPack(4), chain = getInternalReportPack(2);
const [researcher,analyst] = chain.roles;
const [reviewer] = table.roles;
assert.ok(researcher?.id === "researcher" && analyst?.id === "analyst" && reviewer?.id === "reviewer");
const roles = {researcher,analyst,reviewer};
type Role = keyof typeof roles;
type Ids = Record<Role,string>;

function definition(arm:Arm, key:Role, ids:Ids):CreateAgentInput {
  const role = roles[key];
  const supervisor = key === "reviewer" && arm === "team";
  return {name:table.name+" · "+role.name+(supervisor ? " · команда" : arm === "rules" ? " · правила" : ""), role:role.responsibility, systemPrompt:role.systemPrompt,
    model:arm === "rules" ? rulesAdapter : models[0].name,
    runtime:supervisor ? "langgraph" : "single",
    runtimeConfig:supervisor
      ? {profile:"specialist_team_v1",stateSchema:"specialist_team_state_v1",maxHandoffs:study.handoffs,
        specialistAgentIds:[ids.researcher,ids.analyst],maxIterations:3}
      : {profile:"tool_loop_v1",maxIterations:3}};
}

export function studyGraph(arm:Arm, ids:Ids, collection:string) {
  const graph = internalReportGraph(ids,[collection],4);
  if (arm !== "chain") return graph;
  // v2 itself cannot accept report-request.v3. Preserve its first two
  // stages, then pass the previous result to v4's table reviewer.
  const earlier = internalReportGraph(ids,[collection],2);
  const head = earlier.nodes.slice(1,5);
  assert.deepEqual(head.map(n=>n.id),["researcher-input","researcher","analyst-input","analyst"]);
  const transform = graph.nodes.find(n=>n.id === "reviewer-input")!;
  transform.config.template += "\nПредыдущий результат для проверки:\n{{ lastOutput }}";
  graph.nodes.splice(1,0,...head);
  graph.nodes.forEach((node,i) => { node.position.x = 280*i; });
  graph.edges = graph.nodes.slice(1).map((target,i) => ({id:"edge-"+(i+1),branch:"default",
    source:graph.nodes[i]!.id,target:target.id}));
  return graph;
}

export function studyPlan() {
  const ids:Ids = {researcher:"role:researcher",analyst:"role:analyst",reviewer:"role:reviewer"};
  const profiles = arms.map(arm => ({arm,graph:studyGraph(arm,ids,"knowledge:report-sources"),
    agents:(arm === "team" || arm === "chain" ? Object.keys(roles) as Role[] : ["reviewer"] as const)
      .map(role=>({role,definition:definition(arm,role,ids)}))}));
  const candidate = sha(readFileSync(new URL("./report-table-rules.ts",import.meta.url)));
  const query = sha(readFileSync(new URL("./integration/report_study_worker.py",import.meta.url)));
  return studyManifest(sha(JSON.stringify({table:table.manifestSha256,chain:chain.manifestSha256,profiles,candidate,query})));
}

// A private test store only. Never install or activate a release or grant
// tools, change a published process, issue an approval or save an artifact.
export function prepareStudy(store:AgatStore,collection:string) {
  const ids:Ids = {researcher:"",analyst:"",reviewer:""};
  for (const key of ["researcher","analyst"] as const) {
    ids[key] = String(store.createAgent(definition("chain",key,ids)).id);
  }
  const processes = new Map<Arm,{id:string; version:number; ids:Ids}>();
  for (const arm of arms) {
    const reviewerId = arm === "chain" ? processes.get("single")!.ids.reviewer
      : String(store.createAgent(definition(arm,"reviewer",ids)).id);
    const actual = {...ids,reviewer:reviewerId};
    const graph = studyGraph(arm,actual,collection);
    const id = String(store.createProcess({name:"Учебное сравнение "+arm,graph}).id);
    const version = store.publishProcess(id)!.publishedVersion;
    assert.equal(version,1);
    processes.set(arm,{id,version,ids:actual});
  }
  return processes;
}
