import assert from "node:assert/strict";
import {test} from "node:test";
import {candidateChoice, evalModelChoice, initialEvalModel, localEvalModels, modelAfterPromptChange} from "../src/lib/evalModels";
import type {Agent, CreateEvalExperimentRequest, GoldenDataset, ModelConnection} from "../src/types";

const local: ModelConnection = {provider:"ollama",name:"Editor",model:"writer",recipient:"local",
  local:true,enabled:true,reference:"connection:writer",revision:3};
const choices=localEvalModels([local]);
const pin=local.reference+":3";

test("only enabled, local, versioned models are offered",()=>{
  assert.deepEqual(localEvalModels([local,{...local,enabled:false},{...local,local:false},
    {...local,revision:0},{...local,revision:2.5},{...local,revision:Number.MAX_SAFE_INTEGER+1},
    {...local,reference:pin}]),choices);
  assert.equal(choices[0]?.pin,pin);
  assert.deepEqual(localEvalModels(),[]);
});

test("an editor keeps its version across rotation and refuses missing or unpinned bindings",()=>{
  const later=localEvalModels([{...local,revision:4}]);
  assert.equal(initialEvalModel(local.reference,choices),pin);
  assert.equal(initialEvalModel(pin,later),pin);
  assert.equal(initialEvalModel(null,choices),null);
  assert.equal(initialEvalModel("worker:model",choices),"worker:model");
  assert.equal(evalModelChoice(pin,choices).error,"");
  assert.ok(evalModelChoice(pin,later).error);
  assert.ok(evalModelChoice(pin,[]).error);
  assert.ok(evalModelChoice("  "+local.reference+"  ",choices).error);
  assert.equal(evalModelChoice("writer",[]).bound,false);
});

test("knowledge and agent requirements apply to server models without disabling workers",()=>{
  const draft={model:pin,agentId:"writer",datasetId:"d",datasetVersion:1} as CreateEvalExperimentRequest;
  const agents=[{id:"writer",runtime:"single"}] as Agent[];
  const datasets=[{id:"d",versions:[{version:1,knowledgeSnapshot:{collectionIds:["knowledge"]}}]}] as GoldenDataset[];
  assert.ok(candidateChoice(draft,choices,agents,datasets).error);
  assert.equal(candidateChoice({...draft,model:"local"},choices,agents,datasets).error,"");
  assert.ok(candidateChoice(draft,choices,agents,[]).error);
  const text=[{id:"d",versions:[{version:1,knowledgeSnapshot:{}}]}] as GoldenDataset[];
  assert.ok(candidateChoice(draft,choices,[{...agents[0]!,runtime:"langgraph"}],text).error);
  assert.equal(candidateChoice(draft,choices,agents,text).error,"");
});

test("switching a prompt never rotates a pinned version or discards an explicit choice",()=>{
  const later=localEvalModels([{...local,revision:4}]);
  const draft={promptId:"p",model:pin};
  const prompt={id:"p",activeModel:local.reference};
  assert.equal(modelAfterPromptChange(draft,prompt,later,false),pin);
  assert.equal(modelAfterPromptChange(draft,{id:"q",activeModel:null},later,false),pin);
  assert.equal(modelAfterPromptChange({...draft,model:null},{...prompt,id:"q"},later,true),null);
  assert.equal(modelAfterPromptChange({...draft,model:"worker"},{...prompt,id:"q"},later,true),"worker");
});
