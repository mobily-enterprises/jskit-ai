import assert from "node:assert/strict";
import { test } from "node:test";
import { codexHistoryAdapterUrlIsValid } from "../src/server/conversation/codexProcess.js";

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
