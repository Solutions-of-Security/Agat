import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { a2aHttpRequest, validateA2AOutboundTarget } from "../src/a2a-transport.js";

const policy = { allowLoopback:false, timeoutMs:100, maxResponseBytes:256 };

test("validates literal IPv4 and IPv6 independently without opening a connection", async () => {
  for (const host of ["1.1.1.1", "8.8.8.8", "[2606:4700:4700::1111]"]) {
    await validateA2AOutboundTarget("https://" + host + "/v1", policy);
  }
  for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
    await assert.rejects(validateA2AOutboundTarget("https://" + host, policy), /Loopback|запрещённый/);
    await validateA2AOutboundTarget("http://" + host, { ...policy, allowLoopback:true });
  }
  for (const host of ["0.0.0.0", "10.0.0.1", "100.64.0.1", "169.254.1.1", "172.31.1.1", "192.168.1.1",
    "192.0.2.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1", "[::]", "[fc00::1]", "[fe80::1]",
    "[::ffff:1.1.1.1]", "[::ffff:7f00:1]", "[64:ff9b::808:808]", "[2001:db8::1]", "[ff02::1]"]) {
    await assert.rejects(validateA2AOutboundTarget("https://" + host, { ...policy, allowLoopback:true }),
      /запрещённый сетевой диапазон/, host);
  }
  await assert.rejects(validateA2AOutboundTarget("http://1.1.1.1", policy), /требует HTTPS/);
});

test("pins the selected address but preserves the original TLS and HTTP host after checking all DNS answers", async t => {
  const originalLookup = dns.lookup;
  const originalRequest = https.request;
  t.after(() => {
    dns.lookup = originalLookup;
    https.request = originalRequest;
    syncBuiltinESMExports();
  });
  const v4 = { address:"1.1.1.1", family:4 };
  const v6 = { address:"2606:4700:4700::1111", family:6 };
  let addresses = [v4,v6];
  let lookups = 0;
  let sends = 0;
  let authorizations = 0;
  dns.lookup = (async (hostname: string, options: object) => {
    assert.equal(hostname, "model.invalid");
    assert.deepEqual(options, { all:true, verbatim:true });
    lookups++;
    return addresses;
  }) as typeof dns.lookup;
  https.request = ((options: https.RequestOptions, callback: (response: EventEmitter) => void) => {
    sends++;
    assert.equal(options.hostname, addresses[0]!.address);
    assert.equal(options.family, addresses[0]!.family);
    assert.equal(options.servername, "model.invalid");
    assert.equal(options.rejectUnauthorized, true);
    assert.ok(options.headers && "host" in options.headers);
    assert.equal(options.headers.host, "model.invalid:8443");
    assert.equal(options.path, "/v1");
    return Object.assign(new EventEmitter(), {
      setTimeout() {},
      end() {
        const response = Object.assign(new EventEmitter(), { statusCode:200, headers:{} });
        callback(response);
        response.emit("end");
      },
    });
  }) as unknown as typeof https.request;
  syncBuiltinESMExports();
  const get = () => a2aHttpRequest("https://model.invalid:8443/v1", {
    method:"GET", beforeSend() { authorizations++; },
  }, policy);
  for (addresses of [[v4,v6], [v6,v4]]) assert.equal((await get()).status, 200);
  for (addresses of [[], [v4,{ address:"192.168.10.2", family:4 }], [{ address:"fc00::1", family:6 },v6],
    [v4,{ address:"::ffff:1.1.1.1", family:6 }]]) {
    await assert.rejects(get(), /запрещённый сетевой диапазон/);
  }
  assert.deepEqual({ lookups, sends, authorizations }, { lookups:6, sends:2, authorizations:2 });
});
