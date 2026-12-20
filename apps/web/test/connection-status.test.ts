import assert from "node:assert/strict";
import test from "node:test";
import type { DirectoryEntry } from "../src/lib/connectionDirectory.ts";
import { checkedStatus, type LocalStatus } from "../src/lib/connectionStatus.ts";

const id = "00000000-0000-4000-8000-000000000001";
const updatedAt = "2026-12-03T00:00:00.000Z";
const checkedAt = "2026-12-04T08:00:00.000Z";
const common = {id,updatedAt,enabled:true,channelEnabled:true,name:"Example"};
const model: DirectoryEntry = {...common,kind:"model",revision:9,model:"writer",provider:"ollama",reference:"connection:"+id};
const server: DirectoryEntry = {...common,kind:"mcp",namespace:"brief",transport:"http",settingsRevision:"1".repeat(64)};
const peer: DirectoryEntry = {...common,kind:"a2a",skillId:"review"};
const status: LocalStatus = {kind:"model",id,scope:"local",checkedAt,updatedAt,revision:9,code:"configured"};
const catalog: LocalStatus = {...status,kind:"mcp",revision:server.settingsRevision,
  lastSyncAt:updatedAt,catalogExpiresAt:"2026-12-04T09:00:00.000Z"};

test("a status must be a local check of the same item, channel and version",()=>{
  assert.equal(checkedStatus(status,model),status);
  for (const change of [{revision:8},{updatedAt:checkedAt},{code:"disabled"},{code:"archived"}] as const) {
    assert.equal(checkedStatus({...status,...change},model),"changed");
  }
  for (const bad of [{kind:"mcp"},{id:"different"},{scope:"remote"},{checkedAt:"2026"},{checkedAt:"2026-02-30T12:00:00.000Z"},
    {code:"catalog-empty"},{code:"toString"},{revision:"9"},{revision:1.5},{revision:null},{credential:"unexpected"}]) {
    assert.throws(()=>checkedStatus({...status,...bad} as LocalStatus,model));
  }
  const direct:LocalStatus = {...status,kind:"a2a",revision:updatedAt,code:"input-unavailable"};
  assert.equal(checkedStatus(direct,peer),direct);
  const denied = {...direct,code:"direct-denied"} as const;
  assert.equal(checkedStatus(denied,peer),denied);
  assert.throws(()=>checkedStatus({...status,code:"direct-denied"},model));
  assert.throws(()=>checkedStatus({...direct,revision:checkedAt},peer));
  assert.throws(()=>checkedStatus({...direct,code:"key-missing"},peer));
  assert.equal(checkedStatus({...direct,code:"configured"},{...peer,channelEnabled:false}),"changed");
});

test("a current HTTP catalog requires a matching revision, last sync and unexpired timestamp",()=>{
  assert.equal(checkedStatus(catalog,server),catalog);
  assert.equal(checkedStatus({...catalog,revision:"2".repeat(64)},server),"changed");
  const expired:LocalStatus = {...catalog,code:"catalog-expired",catalogExpiresAt:checkedAt};
  assert.equal(checkedStatus(expired,server),expired);
  for (const bad of [{catalogExpiresAt:checkedAt},{lastSyncAt:null},{lastSyncAt:"invalid"},{code:"catalog-expired"},
    {code:"catalog-pending"},{revision:9},{revision:"abc"},{code:"archived"},{catalogExpiresAt:undefined}]) {
    assert.throws(()=>checkedStatus({...catalog,...bad} as LocalStatus,server));
  }
  const paused:LocalStatus = {...catalog,code:"emergency-deny",catalogExpiresAt:null,lastSyncAt:null};
  assert.equal(checkedStatus(paused,server),paused);
  const denied:LocalStatus = {...catalog,code:"mcp-http-denied"};
  assert.equal(checkedStatus(denied,server),denied);
  assert.throws(()=>checkedStatus(denied,{...server,transport:"wasi"}));
  assert.throws(()=>checkedStatus(expired,{...server,transport:"wasi"}));
});

test("a new transport needs a fresh card before interpreting its catalog state",()=>{
  const pending:LocalStatus = {...catalog,code:"catalog-pending",lastSyncAt:null,catalogExpiresAt:null};
  for (const transport of ["container","wasi"]) {
    const cached = {...server,transport};
    assert.equal(checkedStatus({...pending,revision:"a".repeat(64)},cached),"changed");
    assert.throws(()=>checkedStatus(pending,cached));
  }
  assert.equal(checkedStatus(pending,server),pending);
});
