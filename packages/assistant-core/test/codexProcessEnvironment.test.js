import assert from "node:assert/strict";
import { test } from "node:test";
import { codexAppServerHelperCommandBaseEnv, codexHistoryAdapterUrlIsValid } from "../src/server/conversation/codexProcess.js";

test("an isolated helper's environment clears every inherited variable but the allow-list, and names its own home", (t) => {
  const inherited = "JSKIT_TEST_INHERITED_SECRET";
  process.env[inherited] = "from-the-shell";
  t.after(() => { delete process.env[inherited]; });
  const env = codexAppServerHelperCommandBaseEnv({
    OPENAI_API_KEY: "sk-secret",
    CODEX_HOME: "/home/person/.codex",
    PATH: "/usr/bin:/bin",
    SSL_CERT_FILE: "/etc/ssl/cert.pem",
    TMPDIR: "/tmp/run",
    TZ: "",
    LANG: 42
  }, "/runtime/helper-home");
  assert.equal(env.OPENAI_API_KEY, "", "a key the caller passed is cleared");
  assert.equal(env[inherited], "", "a key the shell holds is cleared");
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.equal(env.SSL_CERT_FILE, "/etc/ssl/cert.pem");
  assert.equal(env.TMPDIR, "/tmp/run");
  assert.equal(env.TZ, "", "an empty allowed value is not kept");
  assert.equal(env.LANG, "", "an allowed name whose value is not text is not kept");
  assert.equal(env.CODEX_HOME, "/runtime/helper-home");
  assert.deepEqual(Object.keys(env).filter((name) => env[name] !== "").sort(), ["CODEX_HOME", "PATH", "SSL_CERT_FILE", "TMPDIR"],
    "nothing else keeps a value");
});

test("the history adapter URL is accepted only as loopback, a real port, the exact token and /v2", () => {
  const token = "0f8fad5b-d9cb-469f-a165-70867728950e";
  assert.equal(codexHistoryAdapterUrlIsValid(`http://127.0.0.1:4317/${token}/v2`, token), true);
  assert.equal(codexHistoryAdapterUrlIsValid(`http://127.0.0.1:65535/${token}/v2`, token), true);
  assert.equal(codexHistoryAdapterUrlIsValid(`http://127.0.0.1:1/${token}/v2`, token), true);
  for (const refused of [
    `http://localhost:4317/${token}/v2`,
    `http://10.0.0.1:4317/${token}/v2`,
    `https://127.0.0.1:4317/${token}/v2`,
    `http://127.0.0.1:0/${token}/v2`,
    `http://127.0.0.1:65536/${token}/v2`,
    `http://127.0.0.1/${token}/v2`,
    `http://127.0.0.1:4317/${token}`,
    `http://127.0.0.1:4317/${token}/v1`,
    `http://127.0.0.1:4317/${token}/v2/extra`,
    "http://127.0.0.1:4317/7c9e6679-7425-40de-944b-e07fc1f90ae7/v2"
  ]) {
    assert.equal(codexHistoryAdapterUrlIsValid(refused, token), false, refused);
  }
  assert.equal(codexHistoryAdapterUrlIsValid(null, token), false);
});
