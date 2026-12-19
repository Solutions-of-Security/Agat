import assert from "node:assert/strict";
import { test } from "node:test";
import { modelCharge, modelReservation } from "../src/model-billing.js";

const rate = {local:false, provider:"openrouter", priceMicros:0, inputMicros:3, outputMicros:7};
const budget = {contextWindow:4096, maxTokens:256, estimatedInputTokens:550, requestBytes:6};

test("the contractual ceiling is independent of request length and retains the original price", () => {
  const price = {...rate};
  const small = modelReservation(price,budget);
  const full = modelReservation(price,{...budget,estimatedInputTokens:3840,requestBytes:3296});
  assert.deepEqual(small,full);
  assert.deepEqual(full,{kind:"tokens",inputMicros:3,outputMicros:7,inputLimit:4096,outputLimit:256,reservedMicros:14080});
  price.inputMicros = 100;
  assert.equal(modelCharge(small, {inputTokens:50,outputTokens:4}),178);
  assert.equal(modelCharge(small, {costMicros:0}),0);
  assert.equal(modelCharge(small, {inputTokens:50,outputTokens:4,costMicros:17000}),17000);
  for (const partial of [undefined,{totalTokens:42},{inputTokens:0},{outputTokens:5},
    {inputTokens:50,outputTokens:4,costMicros:-1},{inputTokens:Number.MAX_SAFE_INTEGER,outputTokens:1}]) {
    assert.equal(modelCharge(small,partial),null);
  }
  const max = modelReservation({...rate,inputMicros:1_000_000,outputMicros:1_000_000},
    {...budget,contextWindow:2_000_000,maxTokens:32_768});
  assert.equal(max.reservedMicros,2_032_768_000_000);
});

test("missing or invalid ceilings cannot authorize an external send", () => {
  assert.throws(()=>modelReservation(rate),/стоимости/);
  for (const unsafe of [0,-1,0.5,NaN,Infinity,1_000_001]) {
    for (const key of ["inputMicros","outputMicros"]) {
      assert.throws(()=>modelReservation({...rate,[key]:unsafe},budget),/стоимости/);
    }
  }
  for (const patch of [{maxTokens:4096},{contextWindow:2_000_001},{contextWindow:1.5},{maxTokens:0}]) {
    assert.throws(()=>modelReservation(rate,{...budget,...patch}),/стоимости/);
  }
  assert.throws(()=>modelReservation({...rate,provider:"a2a"}),/стоимости/);
  assert.throws(()=>modelReservation({...rate,provider:"a2a",local:true,priceMicros:5}),/стоимости/);
});

test("only the external charge is zero on loopback and an unconfirmed draft keeps its full fixed reserve", () => {
  const local=modelReservation({...rate,local:true},budget);
  assert.deepEqual(local,{kind:"local",reservedMicros:0});
  assert.equal(modelCharge(local),0);
  const draft=modelReservation({...rate,provider:"a2a",priceMicros:250});
  assert.deepEqual(draft,{kind:"fixed",reservedMicros:250});
  assert.equal(modelCharge(draft,{inputTokens:10,outputTokens:20}),null);
  assert.equal(modelCharge(draft,{costMicros:250}),250);
});
