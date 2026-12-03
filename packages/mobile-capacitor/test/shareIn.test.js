import assert from "node:assert/strict";
import test from "node:test";
import { createShareIn } from "../src/client/native/shareIn.js";
import { createShareInbox } from "../src/client/runtime/shareIn.js";

/** @capgo/capacitor-share-target as the bridge gives it; `share` delivers an event as the plugin does. */
function fakeShareTarget() {
  let listener = null;
  return {
    plugin: {
      async addListener(event, handler) {
        assert.equal(event, "shareReceived");
        listener = handler;
        return { remove: async () => { listener = null; } };
      }
    },
    share: (event) => listener(event),
    listening: () => listener !== null
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a share arrives as files the app can upload, waits for the app's page and is taken once", async () => {
  const target = fakeShareTarget();
  const read = [];
  const shareIn = createShareIn({
    plugin: target.plugin,
    fileUrl: (path) => `capacitor://localhost/_capacitor_file_${path}`,
    fetchImpl: async (url) => {
      read.push(url);
      return new Response(new Blob(["%PDF-1.7"], { type: "application/pdf" }));
    },
    logger: { warn() {} }
  });
  const opened = [];
  const inbox = createShareInbox({ shareIn, router: { push: (path) => opened.push(path) }, path: "/uploads/shared" });
  const heard = [];
  inbox.onShare((shared) => heard.push(shared.title));
  await settle();

  target.share({ title: "Invoice", texts: ["From Mail"], files: [{ uri: "/data/user/0/app/cache/invoice.pdf", name: "invoice.pdf", mimeType: "application/pdf" }] });
  await settle();
  assert.deepEqual(read, ["capacitor://localhost/_capacitor_file_/data/user/0/app/cache/invoice.pdf"]);
  assert.deepEqual(opened, ["/uploads/shared"], "the app's page for shared content opens");
  assert.deepEqual(heard, ["Invoice"]);
  const shared = inbox.takeShared();
  assert.deepEqual([shared.title, shared.texts, shared.files.map((file) => [file.name, file.type, file.size])], ["Invoice", ["From Mail"], [["invoice.pdf", "application/pdf", 8]]]);
  assert.equal(inbox.takeShared(), null, "taken once");
  inbox.stop();
  await settle();
  assert.equal(target.listening(), false);
});

test("without the plugin there is no share-in, and without a page the share waits for the app to ask", async () => {
  const none = createShareIn({ plugin: null, fileUrl: String, fetchImpl: fetch, logger: { warn() {} } });
  assert.equal(none.available, false);
  const target = fakeShareTarget();
  const shareIn = createShareIn({ plugin: target.plugin, fileUrl: String, fetchImpl: async () => new Response(new Blob(["x"])), logger: { warn() {} } });
  const opened = [];
  const inbox = createShareInbox({ shareIn, router: { push: (path) => opened.push(path) }, path: "" });
  await settle();
  target.share({ title: "", texts: ["https://example.com"], files: [] });
  await settle();
  assert.deepEqual(opened, []);
  assert.deepEqual(inbox.takeShared().texts, ["https://example.com"]);
});
