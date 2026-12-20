import assert from "node:assert/strict";
import test from "node:test";
import { receiptLabel } from "../src/lib/connectionLabels.ts";
import { ModelProviderError, providerFailureLabel } from "../../coordinator/src/model-provider-error.ts";

test("diagnostics display only known categories and consistent response codes",()=>{
  for (const status of [302,400,401,402,403,408,429,500,502,503,504]) {
    const diagnostic=ModelProviderError.response(status).diagnostic;
    assert.ok(providerFailureLabel(diagnostic).startsWith("HTTP "+status+" · "));
    if (status>=400) {
      const embedded=ModelProviderError.embedded({code:status})!.diagnostic;
      assert.ok(providerFailureLabel(embedded).startsWith("Код поставщика "+status+" · "));
    }
  }
  assert.match(providerFailureLabel({kind:"in_flight",httpStatus:402}),/незавершённые/);
  assert.match(providerFailureLabel({kind:"timeout"}),/время ожидания/);
  assert.match(providerFailureLabel({kind:"transport"}),/недоступно/);
  assert.match(providerFailureLabel({kind:"aborted"}),/прерван/);
  for (const value of [null,{},[],{kind:"__proto__"},{kind:"constructor"},{kind:"private"},
    {kind:"payment",httpStatus:401},{kind:"in_flight",code:"402"},{kind:"rate_limit",code:429,httpStatus:429},
    {kind:"http",code:200},{kind:"http",httpStatus:700},{kind:"http",httpStatus:301.25},{kind:"upstream"}]) {
    assert.equal(providerFailureLabel(value),"Не удалось проверить причину отказа");
  }
});

test("receipt labels keep provider identifiers separate from absent or malformed values",()=>{
  for (const value of [null,undefined,{},42,""," ","a".repeat(201),"a\nb","<invalid>"]) {
    assert.equal(receiptLabel(value),"Нет данных");
  }
  for (const value of ["vendor/model:free","provider @ US","a".repeat(200)]) assert.equal(receiptLabel(value),value);
});
