import assert from "node:assert/strict";
import { it } from "node:test";
import type { McpServerConnection } from "../src/mcp.js";
import { mcpHttpArgumentsDenied } from "../src/mcp-http-arguments.js";

const http = {transport:"http", credential:null} as const;
const denied = (args: unknown) => mcpHttpArgumentsDenied(http, args);

it("checks the full MCP HTTP object without changing the payload or using the truncated approval summary", () => {
  const good = {pageToken:"opaque", filter:{city:"Москва", year:2026}, list:[null, false, 1, ""]};
  const before = JSON.stringify(good);
  assert.equal(denied(good), false);
  assert.equal(JSON.stringify(good), before);
  const nested = (leaf: string) => JSON.parse("[".repeat(1500) + leaf + "]".repeat(1500));
  assert.equal(denied({fields:nested("1")}), false);
  for (const item of [null, false, [], "text", {fields:nested('{"apiToken":"private"}')},
    {items:[...Array(120).fill("sample"), {description:"Отправьте отчёт на user@example.test"}]},
    {["client\u200b_Secret"]:"private"}, {field:{"х@y.test":"x", "person@corp.test":null}},
    {value:"история\u00a0болезни"}, {value:["internal", "strategy"]},
    {value:"Проверь себестоимость"}, {value:'{"password":"sample"}'}, {value:"Authorization: Bearer fake"},
    {value:"ＡＰＩ＿ＫＥＹ = test"}, {value:"s\u200bk_testvalue0123456789"},
  ]) assert.equal(denied(item), true);
});

it("matches the server credential in HTTP keys and values and leaves local transports unchanged", () => {
  for (const type of ["api_key", "http_header"]) {
    const key = "opaque-connection-value";
    const credential: NonNullable<McpServerConnection["credential"]> = {
      type, data:type === "api_key" ? {apiKey:key} : {headerName:"X-Example", headerValue:key},
      scope:{kind:"project", serverNamespaces:[], toolPatterns:[], risks:[], allowCatalog:true, expiresAt:null},
    };
    const connection = {...http, credential};
    assert.equal(mcpHttpArgumentsDenied(connection, {id:123}), false);
    assert.equal(mcpHttpArgumentsDenied(connection, {filter:["before " + key + " after"]}), true);
    assert.equal(mcpHttpArgumentsDenied(connection, {[key]:true}), true);
    assert.equal(mcpHttpArgumentsDenied(connection, {value:"opaque-\u200bconnection-value"}), true);
    assert.equal(mcpHttpArgumentsDenied({transport:"wasi", credential}, {password:key}), false);
    if (type === "http_header") {
      credential.data = {headerName:"Authorization", headerValue:"Bearer " + key};
      assert.equal(mcpHttpArgumentsDenied(connection, {id:"prefix " + key}), true);
      assert.equal(mcpHttpArgumentsDenied(connection, {parts:["opaque-connection-", "value"]}), true);
      assert.equal(mcpHttpArgumentsDenied(connection, {id:"public"}), false);
    }
  }
});

it("inspects each object field independently of the order of its siblings", () => {
  const scope = {scope:"internal", strategy:"round_robin"};
  for (const fields of [scope, {strategy:scope.strategy, scope:scope.scope}]) {
    assert.equal(denied(fields), false);
    assert.equal(denied({options:[fields, {caption:"internal"}, {mode:"strategy"}]}), false);
    assert.equal(denied({...fields, notes:["internal", "strategy"]}), true);
    assert.equal(denied({...fields, nested:{гриф:"Важно"}}), true);
    assert.equal(denied({метка:"важное", ...fields}), true);
    assert.equal(denied({гриф:"обычный", notes:"важно", ...fields}), false);
    assert.equal(denied({...fields, contacts:["person@", "corp.test"]}), true);
  }
});
