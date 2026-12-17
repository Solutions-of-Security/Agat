import assert from "node:assert/strict";
import { test } from "node:test";
import { detectDataCategories } from "../src/data-policy.js";

const personal = (content: string) => detectDataCategories([{role:"user",content}]).includes("personal");

test("email detection preserves the original unanchored predicate on short prefixes and domains", () => {
  const previous = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu;
  let cases = 0;
  const check = (prefix:string) => {
    for (const domain of ["a.co","a.b","a..co.uk","-X-.COM","пример.рф","1.22","a.ſK","a.xyz!","","e@"+"a.com"]) {
      const text = prefix+"@"+domain;
      assert.equal(personal(text),previous.test(text),text);
      cases++;
    }
  };
  const chars = ["","a","Z","4",".","_","%","+","-","@"," ","\n","Ж","K","ſ","🙂"];
  for (const a of chars) for (const b of chars) for (const c of chars) check(a+b+c);
  assert.equal(cases,40960);
  assert.equal(detectDataCategories([{role:"system",content:"a"},{role:"user",content:"@host.com"}]).length,0);
});

test("large drafts still detect private categories and addresses at either edge", () => {
  const word="x".repeat(100_000);
  const start=process.cpuUsage();
  assert.equal(personal(word),false);
  assert.equal(personal(word+"@example.org"),true);
  assert.equal(personal("user@example.org "+word),true);
  assert.equal(personal(word+" @example.org"),false);
  const labels=detectDataCategories([{role:"user",content:word+" patient personal data trade secret critical infrastructure password:"}]);
  assert.deepEqual(labels,["personal","commercial","medical","important","secret"]);
  // A broad CPU guard catches a return to seconds of repeated scanning.
  // Time spent waiting for other tests on a shared runner does not count.
  const {user,system}=process.cpuUsage(start);
  assert.ok(user+system < 2_000_000, "five classification checks took over two CPU seconds");
});
