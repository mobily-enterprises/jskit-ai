import assert from "node:assert/strict";
import test from "node:test";
import { isLoopbackAddress, isLoopbackHostname } from "./loopback.js";

test("isLoopbackHostname accepts this machine's names and addresses, and refuses a DNS name that only looks like one", () => {
  for (const hostname of [
    "localhost",
    "LOCALHOST",
    "app.localhost",
    "127.0.0.1",
    "127.0.0.2",
    "127.255.255.255",
    "::1",
    "[::1]",
    "::ffff:127.0.0.1",
    // A URL's hostname, as the call sites read it: it keeps its IPv6 brackets.
    new URL("http://127.0.0.2:4100").hostname,
    new URL("http://[::1]:8080/callback").hostname,
    new URL("http://app.localhost:3000").hostname
  ]) {
    assert.equal(isLoopbackHostname(hostname), true, hostname);
  }
  for (const hostname of [
    "127.attacker.example",
    new URL("http://127.attacker.example/callback").hostname,
    "127.0.0.1.attacker.example",
    "localhost.attacker.example",
    "attackerlocalhost",
    ".localhost",
    "127.0.0.256",
    "127.0.0",
    "128.0.0.1",
    "0.0.0.0",
    "::",
    "::2",
    "example.com",
    "",
    null,
    undefined
  ]) {
    assert.equal(isLoopbackHostname(hostname), false, String(hostname));
  }
});

test("isLoopbackAddress accepts a loopback peer address, IPv4-mapped or bracketed, and never a name", () => {
  for (const address of ["127.0.0.1", "127.0.0.2", "::1", "[::1]", "::ffff:127.0.0.1", " ::FFFF:127.1.2.3 "]) {
    assert.equal(isLoopbackAddress(address), true, address);
  }
  for (const address of [
    "localhost",
    "app.localhost",
    "127.attacker.example",
    "127.0.0.256",
    "::ffff:10.0.0.1",
    "203.0.113.7",
    "::",
    "",
    null,
    undefined
  ]) {
    assert.equal(isLoopbackAddress(address), false, String(address));
  }
});
