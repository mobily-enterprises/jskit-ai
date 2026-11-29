import assert from "node:assert/strict";
import test from "node:test";

import { resolveTrustedProxies } from "./trustedProxies.js";

test("TRUSTED_PROXIES lists the proxies' addresses, ranges and range names; nothing set is loopback", () => {
  assert.deepEqual(resolveTrustedProxies({}), ["loopback"]);
  assert.deepEqual(resolveTrustedProxies({ TRUSTED_PROXIES: "  " }), ["loopback"]);
  assert.deepEqual(
    resolveTrustedProxies({ TRUSTED_PROXIES: "loopback, 10.0.0.5,192.168.10.0/24 , 172.16.0.0/255.240.0.0,fd00::/8,::1" }),
    ["loopback", "10.0.0.5", "192.168.10.0/24", "172.16.0.0/255.240.0.0", "fd00::/8", "::1"]
  );
  assert.deepEqual(resolveTrustedProxies({ TRUSTED_PROXIES: "uniquelocal,linklocal" }), ["uniquelocal", "linklocal"]);
});

test("TRUSTED_PROXIES refuses true and hop counts, which let any client choose its own address", () => {
  for (const setting of ["true", "TRUE", "loopback,true"]) {
    assert.throws(() => resolveTrustedProxies({ TRUSTED_PROXIES: setting }),
      /believes every request's X-Forwarded-For, so any client could choose its own address/u, setting);
  }
  for (const setting of ["1", "2", "10.0.0.5, 3"]) {
    assert.throws(() => resolveTrustedProxies({ TRUSTED_PROXIES: setting }), /is a hop count/u, setting);
  }
});

test("TRUSTED_PROXIES refuses anything that is not an address, a range or a range name", () => {
  for (const entry of ["proxy.example.com", "false", "10.0.0.0/33", "fd00::/129", "10.0.0.5/8/1", "Loopback", "::1/255.0.0.0"]) {
    assert.throws(() => resolveTrustedProxies({ TRUSTED_PROXIES: entry }),
      new RegExp(`has "${entry.replace(/[./]/gu, "\\$&")}", which is not an address`, "u"), entry);
  }
});

test("without TRUSTED_PROXIES, loopback and every address MOBILYNET_EDGE_ADDRESSES lists are believed", () => {
  assert.deepEqual(resolveTrustedProxies({ MOBILYNET_EDGE_ADDRESSES: "10.64.3.1" }), ["loopback", "10.64.3.1"]);
  assert.deepEqual(
    resolveTrustedProxies({ MOBILYNET_EDGE_ADDRESSES: " 10.64.3.1 , ,fd64:0:0:3::1,, 2001:db8::7 ,::ffff:10.64.4.1" }),
    ["loopback", "10.64.3.1", "fd64:0:0:3::1", "2001:db8::7", "::ffff:10.64.4.1"]
  );
  // A blank TRUSTED_PROXIES is no setting.
  assert.deepEqual(resolveTrustedProxies({ TRUSTED_PROXIES: " ", MOBILYNET_EDGE_ADDRESSES: "10.64.3.1" }), ["loopback", "10.64.3.1"]);
  for (const blank of ["", "  ", ",", " , ,"]) {
    assert.deepEqual(resolveTrustedProxies({ MOBILYNET_EDGE_ADDRESSES: blank }), ["loopback"], JSON.stringify(blank));
  }
});

test("TRUSTED_PROXIES, the app owner's choice, wins over MOBILYNET_EDGE_ADDRESSES, which is then not read", () => {
  assert.deepEqual(resolveTrustedProxies({ TRUSTED_PROXIES: "10.0.0.5", MOBILYNET_EDGE_ADDRESSES: "10.64.3.1" }), ["10.0.0.5"]);
  assert.deepEqual(resolveTrustedProxies({ TRUSTED_PROXIES: "loopback", MOBILYNET_EDGE_ADDRESSES: "true" }), ["loopback"]);
});

test("MOBILYNET_EDGE_ADDRESSES refuses anything but single addresses, naming the variable and the entry", () => {
  const entries = [
    "10.64.0.0/16", "10.64.3.1/32", "fd64::/64", "10.0.0.0/255.0.0.0", "true", "TRUE", "1", "2", "loopback",
    "uniquelocal", "linklocal", "edge.mobilynet.cloud", "10.64.3.1:443", "fe80::1%eth0", "*"
  ];
  for (const entry of entries) {
    assert.throws(() => resolveTrustedProxies({ MOBILYNET_EDGE_ADDRESSES: `10.64.3.1,${entry}` }), {
      name: "TypeError",
      message: new RegExp(`^MOBILYNET_EDGE_ADDRESSES has "${entry.replace(/[.*/]/gu, "\\$&")}", which is not a single IPv4 or IPv6 address`, "u")
    }, entry);
  }
});
