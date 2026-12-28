import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserOAuthLaunchClient } from "../src/client/runtime/oauthLaunchClient.js";

test("the browser launch client sends the page to the trimmed provider URL", async () => {
  const assigned = [];
  const client = createBrowserOAuthLaunchClient({ location: { assign: (url) => assigned.push(url) } });

  assert.equal(await client.open({ url: "  https://accounts.example.test/authorize?x=1  " }), true);
  assert.deepEqual(assigned, ["https://accounts.example.test/authorize?x=1"]);
});

test("the browser launch client refuses an empty URL and a page without a location", async () => {
  const assigned = [];
  const client = createBrowserOAuthLaunchClient({ location: { assign: (url) => assigned.push(url) } });
  await assert.rejects(client.open({ url: "   " }), { name: "Error", message: "OAuth launch URL is required." });
  await assert.rejects(client.open(), { message: "OAuth launch URL is required." });
  assert.deepEqual(assigned, []);

  await assert.rejects(createBrowserOAuthLaunchClient({ location: null }).open({ url: "https://accounts.example.test/" }), {
    message: "Browser location.assign() is unavailable for OAuth launch."
  });
});
