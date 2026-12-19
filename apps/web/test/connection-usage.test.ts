import assert from "node:assert/strict";
import test from "node:test";
import { checkedUsage, nextUsageCursor, type UsagePage } from "../src/lib/connectionUsage.ts";

const createdAt = "2026-12-06T12:00:00.000Z";
const earlier = "2026-12-05T12:00:00.000Z";
const model = (i: number, revision = i) => ({
  id: "00000000-0000-4000-8000-" + String(i).padStart(12,"0"), kind:"model", revision,
  actor:"operator", action:"rotate", createdAt,
} as const);
const mcp = (id: string) => ({
  kind:"mcp", id, createdAt, enabled:null, revision:null, actor:null, action:"update",
} as const);
function page(kind: "model"|"mcp"|"a2a", items: unknown[], previous?: UsagePage, next: string|null = null) {
  return checkedUsage({items,next} as UsagePage,kind,"changes",previous ? [nextUsageCursor(previous)!] : []);
}

test("setting events follow the complete sequence despite skew or lost actor information",()=>{
  const rows = Array.from({length:30},(_,i)=>mcp(String(9007199254741022n-BigInt(i))));
  const first = page("mcp",rows,undefined,"9007199254740993");
  const last = mcp("9007199254740992");
  assert.equal(page("mcp",[last,{...mcp("9"),createdAt:"2027-01-01T00:00:00.000Z"}],first).items.length,2);
  assert.equal(page("a2a",[{...last,kind:"a2a",revision:earlier,enabled:false}]).items.length,1);
  for (const invalid of ["9007199254740993","9007199254741050","9223372036854775808","01","0","-2","1e2","1.5"]) {
    assert.throws(()=>page("mcp",[mcp(invalid)],first));
  }
  assert.throws(()=>page("mcp",[mcp("10"),mcp("11")]));
  assert.equal(page("mcp",[mcp("9223372036854775807")]).items.length,1);
});

test("model versions sort before timestamps and use id to break a tariff and key tie across pages",()=>{
  const rows=Array.from({length:30},(_,i)=>model(32-i));
  const first=page("model",rows,undefined,model(3).id);
  const tied={...model(2,3),action:"tariff"};
  assert.equal(page("model",[tied,{...model(99,3),createdAt:earlier},model(1,1)],first).items.length,3);
  for (const invalid of [model(45,3),model(1,4),model(30,1),{...tied,createdAt:"2027-01-01T00:00:00.000Z"}]) {
    assert.throws(()=>page("model",[invalid],first));
  }
});

test("only the configuration projection for the selected connector is accepted",()=>{
  const event=mcp("9");
  const agent={...event,kind:"a2a"};
  const change=model(1);
  for (const fields of [{action:"policy"},{action:"rotate"},{action:"toString"},{actor:[]},{actor:" "},
    {revision:"1"},{enabled:"true"},{createdAt:"2026-02-30T00:00:00.000Z"},{payload:"data"},{id:1},{actor:"x".repeat(201)}]) {
    assert.throws(()=>page("a2a",[{...agent,...fields}]));
  }
  for (const fields of [{action:"delete"},{revision:0},{revision:1.5},{revision:null},{id:"99"},{enabled:false}]) {
    assert.throws(()=>page("model",[{...change,...fields}]));
  }
  assert.throws(()=>page("mcp",[{...event,action:"disable",enabled:true}]));
  assert.equal(page("mcp",[{...event,action:"disable",enabled:null}]).items.length,1);
  assert.throws(()=>page("mcp",[agent]));
  assert.throws(()=>page("mcp",[{...event,revision:createdAt}]));
  assert.throws(()=>page("mcp",[{...event,status:"settled"}]));
  assert.throws(()=>page("model",[{...change,action:undefined}]));
  assert.throws(()=>page("model",[change],undefined,change.id));
  assert.throws(()=>checkedUsage({items:[change],next:null},"model","history",[]));
  assert.throws(()=>checkedUsage({items:[event],next:null},"mcp","assignments",[]));
});
