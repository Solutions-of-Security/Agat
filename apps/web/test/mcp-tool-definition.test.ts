import assert from "node:assert/strict";
import { test } from "node:test";
import { annotationRisk, readAnnotations, readSchema, sandboxJson, setAnnotationRisk } from "../src/lib/mcpToolDefinition";

test("a sandbox editor must send unambiguous JSON without silently replacing a value", () => {
  for (const text of ['{"k":1,"\\u006b":2}', '[{"a":0,"a":1}]', '{"a":"\\ud800"}',
    '{"example":[1e999]}', '{"bad":"PRIVATE"', '["PRIVATE",]']) {
    assert.throws(() => sandboxJson(text, "Поле"), error => error instanceof Error &&
      error.message.includes("Поле") && !error.message.includes("PRIVATE"));
  }
  assert.deepEqual(sandboxJson('[{"ip":"192.0.2.2","port":443}]', "Сеть"), [{ ip: "192.0.2.2", port: 443 }]);
  assert.deepEqual(readSchema('{"type":"object","examples":[{"title":"🔍"}]}', "input"),
    { type: "object", examples: [{ title: "🔍" }] });
  assert.deepEqual(readSchema('{"type":"array","items":{"type":"integer"}}', "output"),
    { type: "array", items: { type: "integer" } });
  assert.throws(() => readSchema('{"type":"array"}', "input"), /object/);
  for (const text of ["null", "true", "[]", "42"]) assert.throws(() => readSchema(text, "output"), /объект/);
});

test("decimal values survive serialization or the editor refuses to submit or rewrite them", () => {
  for (const token of ["1e-999", "9007199254740993", "-9007199254740993", "0.1234567890123456789",
    "1.0000000000000000001", "1e999", "1.234567890123456789e-10"]) {
    const schema = '{"properties":{"id":{"minimum":' + token + '}}}';
    const annotations = '{"custom":{"id":' + token + '}}';
    assert.throws(() => readSchema(schema, "output"), /точности/);
    assert.throws(() => setAnnotationRisk(annotations, "read"), /точности/);
    assert.equal(annotationRisk(annotations), "invalid");
  }
  for (const token of ["0", "0.0", "-0.25", "1.0", "1e2", "1.2300E-2", "1.021E+20", "0.000000001",
    "9007199254740991", "5e-324", "1.50e+00003"]) {
    assert.deepEqual(sandboxJson('["1e-999",' + token + ']', "Поле"), ["1e-999", Number(token)]);
  }
});

test("a risk change preserves other annotations and never overwrites a broken declaration", () => {
  const source = { destructiveHint: true, readOnlyHint: true, idempotentHint: true,
    title: "Пример", openWorldHint: false, custom: { note: "keep" } };
  const text = JSON.stringify(source);
  assert.equal(annotationRisk(text), "destructive");
  assert.deepEqual(readAnnotations(text), source);
  for (const risk of ["unknown", "write", "read", "destructive"] as const) {
    const update = setAnnotationRisk(text, risk);
    assert.equal(annotationRisk(update), risk);
    assert.deepEqual(readAnnotations(update), { title: "Пример", openWorldHint: false, custom: { note: "keep" },
      ...(risk === "read" && { readOnlyHint: true }), ...(risk === "write" && { idempotentHint: true }),
      ...(risk === "destructive" && { destructiveHint: true }) });
  }
  assert.equal(readAnnotations("   "), null);
  for (const value of [{ openWorldHint: "false" }, { readOnlyHint: 1 }, { idempotentHint: null },
    { destructiveHint: [] }, { title: 1 }, true, null]) {
    const invalid = JSON.stringify(value);
    assert.equal(annotationRisk(invalid), "invalid");
    assert.throws(() => setAnnotationRisk(invalid, "read"));
  }
});
