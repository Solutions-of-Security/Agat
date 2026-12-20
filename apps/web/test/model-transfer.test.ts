import test from "node:test";
import assert from "node:assert/strict";
import { checkedPermission, readPermissionBody } from "../src/lib/modelTransfer.ts";

test("permission reads reject invalid, obsolete and inconsistent responses", () => {
  const enabled = { enabled:true,revision:0,configurable:true };
  const denied = { enabled:false,revision:3,configurable:true };
  const legacy = { ...enabled,configurable:false };
  assert.deepEqual(checkedPermission(legacy),legacy);
  assert.deepEqual(checkedPermission(enabled,legacy),enabled);
  assert.deepEqual(checkedPermission(denied,enabled),denied);
  for (const value of [null,[],{},true,{...enabled,enabled:false},{...denied,configurable:false},
    {...enabled,enabled:"false"},{...enabled,revision:"1"},{...enabled,revision:0.5},{...enabled,revision:-1},
    {...enabled,revision:2147483648},{...enabled,revision:1},{...denied,revision:2},{...enabled,extra:0}]) assert.throws(()=>checkedPermission(value));
  assert.throws(()=>checkedPermission(legacy,enabled));
  assert.throws(()=>checkedPermission(enabled,denied));
  assert.throws(()=>checkedPermission({...denied,enabled:true},denied));
});

test("a model permission acknowledgement must confirm this exact change", () => {
  const before = {enabled:false,revision:3,configurable:true};
  const next = {...before,enabled:true,revision:4};
  assert.deepEqual(checkedPermission(next,before,true),next);
  for (const value of [before,{...before,revision:4},{...next,revision:5}])
    assert.throws(()=>checkedPermission(value,before,true));
  assert.throws(()=>checkedPermission(next,undefined,true));
});

test("the permission response is a complete bounded JSON object with exact integer fields", async () => {
  const body = '{"enabled":true,"revision":2,"configurable":true}';
  const read = (value:string, headers:Record<string,string>={}) =>
    readPermissionBody(new Response(value,{headers:{"content-type":"application/json; charset=utf-8",...headers}}));
  assert.deepEqual(await read(body),JSON.parse(body));
  for (const bad of [body+" ".repeat(1024),body.slice(0,-1),body.replace(":2",":2.0000000000000001"),
    body.replace(":2",':1,"revision":2')]) await assert.rejects(read(bad));
  await assert.rejects(read(body,{"content-range":"bytes 0-4/5"}));
  await assert.rejects(read(body,{"content-type":"text/plain"}));
});
