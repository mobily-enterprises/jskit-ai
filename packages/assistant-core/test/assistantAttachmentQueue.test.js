import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import { useAssistantAttachments } from "../src/client/conversation/useAssistantAttachments.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * An application's upload and deletion, as a storage service answers them: each upload waits until the test
 * answers it, with its receipt or its refusal.
 */
function storage() {
  const uploads = [];
  const deleted = [];
  return {
    uploads,
    deleted,
    started: () => uploads.map((upload) => upload.file.name),
    uploadAttachment(sessionId, file, { signal }) {
      let resolve;
      let reject;
      const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
      const upload = { sessionId, file, signal, reject,
        accept: (attachmentId = `stored-${file.name}`) => resolve({ attachmentId, fileName: file.name, size: file.size }) };
      uploads.push(upload);
      return promise;
    },
    deleteAttachment: async (sessionId, attachmentId) => { deleted.push(`${sessionId}:${attachmentId}`); return { ok: true }; }
  };
}

const file = (name, size = 100) => ({ name, size });
const phases = (queue) => queue.queueItems.value.map((item) => `${item.fileName}:${item.phase}${item.failureStage ? `/${item.failureStage}` : ""}`);

test("the queue uploads two files at a time, starting the next as one finishes, and each ends ready to send", async (t) => {
  const store = storage();
  const queue = useAssistantAttachments({ sessionId: "s1", ...store });
  t.after(() => queue.disposeAttachments());

  const single = queue.uploadFiles([file("one.txt")]);
  await settle();
  assert.deepEqual(store.started(), ["one.txt"]);
  store.uploads[0].accept();
  assert.deepEqual((await single).map((receipt) => receipt.attachmentId), ["stored-one.txt"]);

  const many = queue.uploadFiles([file("a.txt"), file("b.txt"), file("c.txt"), file("d.txt")]);
  await settle();
  assert.deepEqual(store.started(), ["one.txt", "a.txt", "b.txt"], "no more than two uploads at once");
  assert.deepEqual(phases(queue), ["one.txt:ready", "a.txt:uploading", "b.txt:uploading", "c.txt:queued", "d.txt:queued"]);
  assert.equal(queue.canSubmit.value, false, "a message waits for its files");
  store.uploads[2].accept();
  await settle();
  assert.deepEqual(store.started(), ["one.txt", "a.txt", "b.txt", "c.txt"], "a finished upload lets the next start");
  store.uploads[1].accept();
  await settle();
  store.uploads[3].accept();
  store.uploads[4].accept();
  assert.deepEqual((await many).map((receipt) => receipt.attachmentId), ["stored-a.txt", "stored-b.txt", "stored-c.txt", "stored-d.txt"]);
  assert.deepEqual(phases(queue), ["one.txt:ready", "a.txt:ready", "b.txt:ready", "c.txt:ready", "d.txt:ready"]);
  assert.equal(queue.canSubmit.value, true);
});

test("a cancelled upload stops its transfer, deletes a late receipt, and Retry uploads it again", async (t) => {
  const store = storage();
  const queue = useAssistantAttachments({ sessionId: "s1", ...store });
  t.after(() => queue.disposeAttachments());
  const uploaded = queue.uploadFiles([file("plan.pdf")]);
  await settle();
  const [row] = queue.queueItems.value;
  assert.equal(queue.cancelAttachment(row), true);
  assert.equal(store.uploads[0].signal.aborted, true, "the transfer is told to stop");
  assert.deepEqual(phases(queue), ["plan.pdf:cancelled"]);
  assert.deepEqual(await uploaded, []);
  store.uploads[0].accept("late-plan");
  await settle();
  assert.deepEqual(store.deleted, ["s1:late-plan"], "a receipt that arrives after the cancel is deleted");
  assert.deepEqual(queue.attachments.value, []);
  assert.equal(queue.cancelAttachment(row), false, "a cancelled file cannot be cancelled again");

  const retried = queue.retryAttachment(row);
  await settle();
  assert.deepEqual(phases(queue), ["plan.pdf:uploading"]);
  store.uploads[1].accept();
  assert.equal((await retried).attachmentId, "stored-plan.pdf");
  assert.deepEqual(phases(queue), ["plan.pdf:ready"]);
});

test("a refused upload fails at its upload stage with the refusal's words, and Retry sends it again", async (t) => {
  const store = storage();
  const queue = useAssistantAttachments({ sessionId: "s1", ...store });
  t.after(() => queue.disposeAttachments());
  const uploaded = queue.uploadFiles([file("crew.csv")]);
  await settle();
  store.uploads[0].reject(new Error("The storage is full."));
  assert.deepEqual(await uploaded, []);
  assert.deepEqual(phases(queue), ["crew.csv:failed/upload"]);
  assert.equal(queue.queueItems.value[0].error, "The storage is full.");
  assert.equal(queue.status.value, "The storage is full.");
  assert.equal(queue.canSubmit.value, false, "a failed file holds the message until it is retried or removed");

  const retried = queue.retryAttachment(queue.queueItems.value[0]);
  await settle();
  assert.equal(queue.queueItems.value[0].error, "");
  store.uploads[1].accept();
  assert.equal((await retried).attachmentId, "stored-crew.csv");
  assert.deepEqual(phases(queue), ["crew.csv:ready"]);
});

test("a receipt the conversation could not take fails at its handoff, and Retry hands the same receipt over again", async (t) => {
  const store = storage();
  const handoffs = [];
  let refuse = true;
  const queue = useAssistantAttachments({ sessionId: "s1", ...store, onUploaded: async (receipts) => {
    handoffs.push(receipts.map((receipt) => receipt.attachmentId));
    if (refuse) throw new Error("Codex could not take the file.");
    return { accepted: true };
  } });
  t.after(() => queue.disposeAttachments());
  const uploaded = queue.uploadFiles([file("photo.png")]);
  await settle();
  store.uploads[0].accept();
  assert.deepEqual(await uploaded, []);
  assert.deepEqual(phases(queue), ["photo.png:failed/handoff"]);
  assert.equal(queue.queueItems.value[0].error, "Codex could not take the file.");
  assert.deepEqual(queue.attachments.value, [], "a receipt not handed over is not sent with the message");

  refuse = false;
  const retried = await queue.retryAttachment(queue.queueItems.value[0]);
  assert.equal(retried.attachmentId, "stored-photo.png");
  assert.equal(store.uploads.length, 1, "the file is not uploaded again");
  assert.deepEqual(handoffs, [["stored-photo.png"], ["stored-photo.png"]]);
  assert.deepEqual(phases(queue), [], "an accepted handoff leaves the queue");
  assert.deepEqual(store.deleted, []);
});

test("a prepared file shows as preparing, then uploads; a cancelled or failed preparation says so", async (t) => {
  const store = storage();
  const queue = useAssistantAttachments({ sessionId: "s1", ...store });
  t.after(() => queue.disposeAttachments());
  let produce;
  const prepared = queue.uploadFileProducer({ fileName: "Screenshot", produce: () => new Promise((resolve) => { produce = resolve; }) });
  await settle();
  assert.deepEqual(phases(queue), ["Screenshot:preparing"]);
  produce(file("screenshot.png"));
  await settle();
  assert.deepEqual(phases(queue), ["screenshot.png:uploading"]);
  store.uploads[0].accept();
  assert.equal((await prepared).attachmentId, "stored-screenshot.png");

  const aborted = queue.uploadFileProducer({ produce: () => Promise.reject(Object.assign(new Error("stopped"), { name: "AbortError" })) });
  assert.equal(await aborted, null);
  const empty = queue.uploadFileProducer({ fileName: "Recording", produce: async () => null });
  assert.equal(await empty, null);
  const broken = queue.uploadFileProducer({ fileName: "Scan", produce: async () => { throw new Error("The scanner is offline."); } });
  assert.equal(await broken, null);
  assert.deepEqual(phases(queue), ["screenshot.png:ready", "Preparing attachment…:cancelled", "Recording:failed/preparing", "Scan:failed/preparing"]);
  assert.deepEqual(queue.queueItems.value.slice(1).map((item) => item.error),
    ["", "The prepared attachment did not produce a file.", "The scanner is offline."]);
  assert.equal(await queue.uploadFileProducer({ produce: "not a producer" }), null);
  assert.equal(queue.queueItems.value.length, 4);
});

test("a new session abandons the last one's files and deletes their uploads; a sent message keeps its files stored", async (t) => {
  const store = storage();
  const sessionId = ref("s1");
  const queue = useAssistantAttachments({ sessionId, ...store });
  t.after(() => queue.disposeAttachments());
  const first = queue.uploadFiles([file("ready.txt"), file("busy.txt")]);
  await settle();
  store.uploads[0].accept();
  await settle();
  sessionId.value = "s2";
  assert.deepEqual(await first, []);
  assert.equal(store.uploads[1].signal.aborted, true, "the upload under way stops");
  store.uploads[1].accept();
  await settle();
  await queue.waitForAttachmentCleanup();
  assert.deepEqual(store.deleted, ["s1:stored-ready.txt", "s1:stored-busy.txt"], "a receipt that arrives after the switch is deleted too");
  assert.deepEqual(phases(queue), []);

  const second = queue.uploadFiles([file("sent.txt"), file("kept.txt")]);
  await settle();
  store.uploads[2].accept();
  store.uploads[3].accept();
  await second;
  assert.deepEqual(store.uploads.slice(2).map((upload) => upload.sessionId), ["s2", "s2"]);
  const sent = queue.clearAttachments({ attachmentIds: ["stored-sent.txt"] });
  assert.deepEqual(sent.map((receipt) => receipt.attachmentId), ["stored-sent.txt"]);
  assert.deepEqual(phases(queue), ["kept.txt:ready"], "only the sent file leaves the queue");
  await queue.clearAttachments({ accepted: false });
  await queue.waitForAttachmentCleanup();
  assert.deepEqual(store.deleted.slice(2), ["s2:stored-kept.txt"], "a message that was not sent deletes its unsent uploads");
  assert.deepEqual(phases(queue), []);
});
