import assert from "node:assert/strict";
import test from "node:test";
import { createI18n } from "vue-i18n";
import { setJskitI18n } from "@jskit-ai/kernel/client";
import { useAttachmentDropTarget } from "../src/client/conversation/attachmentFiles.js";
import { itemBytesLabel, itemPercent, itemStatusLabel } from "../src/client/conversation/attachmentQueueItems.js";
import { attachmentUploadResult, buildQueueRow, createReceiptCleanup, updateRowProgress } from "../src/client/conversation/attachmentUploadRows.js";

const LOCAL_FILE_PASTE = "Copied local files cannot be pasted from this browser. Drop the file or use Attach files.";

/** A clipboard as the browser hands it to a paste: its types, each type's text, and its file items. */
function pasteEvent({ types = [], data = {}, files = [] } = {}) {
  return {
    prevented: false,
    preventDefault() { this.prevented = true; },
    clipboardData: {
      types,
      getData: (type) => data[type] ?? "",
      items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
      files: []
    }
  };
}

const dragEvent = (types = ["Files"]) => ({ dataTransfer: { types, items: [], files: [], dropEffect: "none" } });

function dropTarget() {
  const uploads = [];
  const errors = [];
  const target = useAttachmentDropTarget({
    uploadFiles: async (files) => { uploads.push(files.map((file) => file.name)); return files; },
    reportAttachmentError: (error) => { errors.push(error); return error; }
  });
  return { target, uploads, errors };
}

test("pasting copied local files, which the browser cannot read, says to drop or attach them instead", async () => {
  for (const clipboard of [
    { types: ["x-special/gnome-copied-files"], data: { "x-special/gnome-copied-files": "copy\nfile:///home/ana/plan.pdf" } },
    { types: ["text/uri-list"], data: { "text/uri-list": "file:///home/ana/plan.pdf" } },
    { types: ["text/plain"], data: { "text/plain": "file:///home/ana/plan.pdf" } },
    { types: ["Files"] }
  ]) {
    const { target, uploads, errors } = dropTarget();
    assert.deepEqual(await target.handlePaste(pasteEvent(clipboard)), []);
    assert.deepEqual(errors, [LOCAL_FILE_PASTE], `a paste of ${clipboard.types[0]} is refused with the reason`);
    assert.deepEqual(uploads, []);
  }
  const { target, errors } = dropTarget();
  await target.handlePaste(pasteEvent({ types: ["text/plain"], data: { "text/plain": "Berth 7 at noon" } }));
  assert.deepEqual(errors, [], "pasted text is no file and no refusal");
});

test("a pasted file is uploaded, and the paste is kept from the message box only when it carries no text", async () => {
  const photo = { name: "photo.png", size: 10 };
  const { target, uploads } = dropTarget();
  const fileOnly = pasteEvent({ types: ["Files"], files: [photo] });
  await target.handlePaste(fileOnly);
  assert.equal(fileOnly.prevented, true, "a file alone is not also pasted into the message box");
  const withText = pasteEvent({ types: ["Files", "text/plain"], data: { "text/plain": "photo.png" }, files: [photo] });
  await target.handlePaste(withText);
  assert.equal(withText.prevented, false, "the clipboard's text still reaches the message box");
  assert.deepEqual(uploads, [["photo.png"], ["photo.png"]]);
});

test("the drop zone stays active across nested enters until the drag leaves it, and ignores drags without files", async () => {
  const { target, uploads } = dropTarget();
  const enter = dragEvent();
  target.handleDragEnter(enter);
  assert.equal(enter.dataTransfer.dropEffect, "copy");
  target.handleDragEnter(dragEvent());
  target.handleDragLeave();
  assert.equal(target.dragActive.value, true, "leaving a child of the zone keeps it active");
  target.handleDragLeave();
  assert.equal(target.dragActive.value, false);
  target.handleDragLeave();
  target.handleDragEnter(dragEvent());
  assert.equal(target.dragActive.value, true, "an extra leave never counts below zero");
  target.handleDragLeave();
  target.handleDragEnter(dragEvent(["text/plain"]));
  assert.equal(target.dragActive.value, false, "a drag of text is not a drop of files");

  target.handleDragEnter(dragEvent());
  const file = { name: "manifest.csv", size: 4 };
  await target.handleDrop({ dataTransfer: { items: [{ kind: "file", getAsFile: () => file }], files: [] } });
  assert.equal(target.dragActive.value, false, "a drop ends the drag");
  assert.deepEqual(uploads, [["manifest.csv"]]);
});

test("each queue item shows its exact percent and status, failures naming the stage that failed", () => {
  for (const [item, percent] of [
    [{ phase: "ready", bytesSent: 0, size: 10 }, 100],
    [{ phase: "delivering", progress: 10 }, 100],
    [{ phase: "queued", bytesSent: 5, size: 10 }, 0],
    [{ phase: "uploading", bytesSent: 25, size: 100 }, 25],
    [{ phase: "uploading", progress: 42.6 }, 43],
    [{ phase: "uploading", percent: 140 }, 100],
    [{ phase: "uploading", bytesSent: 0, size: 100 }, null],
    [{ phase: "preparing" }, null]
  ]) {
    assert.equal(itemPercent(item), percent, `${JSON.stringify(item)} shows ${percent}`);
  }
  for (const [item, label] of [
    [{ phase: "failed", failureStage: "preparing" }, "Preparation failed"],
    [{ phase: "failed", failureStage: "handoff" }, "Sending failed"],
    [{ phase: "failed", failureStage: "upload" }, "Upload failed"],
    [{ phase: "failed" }, "Upload failed"],
    [{ status: "delivering" }, "Sending to Codex"],
    [{ phase: "cancelled" }, "Cancelled"],
    [{ phase: "unknown" }, "Queued"],
    [{}, "Queued"]
  ]) {
    assert.equal(itemStatusLabel(item), label);
  }
});

test("an item's sizes are in the app's language once it has one, and in fixed English digits until then", (t) => {
  const item = { phase: "uploading", bytesSent: 1536, size: 3 * 1024 * 1024 };
  assert.equal(itemBytesLabel(item), "1.5 KB / 3.0 MB · 0%");
  setJskitI18n(createI18n({ legacy: false, locale: "de", messages: { de: {} } }));
  t.after(() => setJskitI18n(null));
  assert.equal(itemBytesLabel(item), "1,5 KB / 3,0 MB · 0%");
  assert.equal(itemBytesLabel({ phase: "uploading", bytesSent: 0, size: 900 }), "0 B / 900 B");
  assert.equal(itemBytesLabel({ phase: "uploading", bytesSent: 0, size: 1048575 }), "0 B / 1,0 MB",
    "A size that rounds to 1024 KB reads in MB");
});

test("upload progress reads bytes, loaded of total, a fraction or a percent, clamped to the file", () => {
  const row = () => buildQueueRow({ currentSessionId: "s1", file: { name: "plan.pdf", size: 200 }, phase: "uploading" });
  for (const [progress, total, bytesSent, percent] of [
    [50, undefined, 50, 25],
    [{ loaded: 100, total: 400 }, undefined, 100, 25],
    [{ progress: 0.5 }, undefined, 100, 50],
    [{ progress: 30 }, undefined, 60, 30],
    [{ percent: 150 }, undefined, 200, 100],
    [{ bytesSent: 900 }, undefined, 200, 100],
    [{ uploadedBytes: 20 }, 40, 20, 50]
  ]) {
    const current = row();
    updateRowProgress(current, progress, total);
    assert.deepEqual([current.bytesSent, current.progress], [bytesSent, percent], `progress ${JSON.stringify(progress)}`);
  }
  const current = row();
  updateRowProgress(current, { percent: 60 });
  updateRowProgress(current, { percent: 40 });
  assert.equal(current.progress, 60, "progress never moves back");
  const queued = buildQueueRow({ currentSessionId: "s1", file: { name: "plan.pdf", size: 200 } });
  updateRowProgress(queued, 100);
  assert.deepEqual([queued.bytesSent, queued.progress], [0, null], "only an uploading row takes progress");
});

test("an application's upload may return a promise, or a promise with abort() or cancel(), and each cancels its own way", async () => {
  const cancelled = [];
  const plain = Promise.resolve({ attachmentId: "a" });
  assert.equal(attachmentUploadResult(plain).promise, plain);
  assert.equal(attachmentUploadResult(plain).cancel, null);
  const cancellable = Object.assign(Promise.resolve({ attachmentId: "b" }), { cancel: () => cancelled.push("promise.cancel") });
  attachmentUploadResult(cancellable).cancel();
  const aborting = { promise: Promise.resolve({ attachmentId: "c" }), abort: () => cancelled.push("abort"), cancel: () => cancelled.push("unused") };
  const abortResult = attachmentUploadResult(aborting);
  abortResult.cancel();
  assert.equal(abortResult.promise, aborting.promise);
  attachmentUploadResult({ promise: Promise.resolve({}), cancel: () => cancelled.push("cancel") }).cancel();
  assert.equal(attachmentUploadResult({ promise: Promise.resolve({}) }).cancel, null);
  assert.deepEqual(cancelled, ["promise.cancel", "abort", "cancel"]);
  assert.deepEqual(await attachmentUploadResult({ attachmentId: "d" }).promise, { attachmentId: "d" }, "a receipt itself is the upload's result");
});

test("an unsent upload is deleted once per receipt, and a failed deletion is reported and may be tried again", async () => {
  const deletions = [];
  const reports = [];
  let answer = { ok: true };
  const cleanup = createReceiptCleanup({
    deletesUnsentUploads: true,
    deleteAttachment: async (sessionId, attachmentId) => { deletions.push(`${sessionId}:${attachmentId}`); return answer; },
    reportAttachmentError: (error, fallback) => { reports.push([error.message, fallback]); return error.message; }
  });
  const [first, second] = [cleanup.cleanupReceipt("s1", { attachmentId: "a" }), cleanup.cleanupReceipt("s1", { attachmentId: "a" })];
  assert.equal(first, second, "a deletion under way is shared");
  assert.equal(await first, true);
  assert.equal(await cleanup.cleanupReceipt("s1", { attachmentId: "a" }), false, "a deleted receipt is not deleted again");
  assert.equal(await cleanup.cleanupReceipt("s2", { attachmentId: "a" }), true, "another session's receipt is its own");
  assert.equal(await cleanup.cleanupReceipt("s1", { attachmentId: " " }), false);

  answer = { ok: false, error: "The file is still being scanned." };
  assert.equal(await cleanup.cleanupReceipt("s1", { attachmentId: "b" }), false);
  assert.deepEqual(reports, [["The file is still being scanned.", "Attachment cleanup failed."]]);
  answer = { ok: false };
  await cleanup.cleanupReceipt("s1", { attachmentId: "b" });
  assert.deepEqual(reports[1], ["Attachment cleanup failed.", "Attachment cleanup failed."], "a refusal without its reason says the cleanup failed");
  answer = { ok: true };
  assert.equal(await cleanup.cleanupReceipt("s1", { attachmentId: "b" }), true, "a failed deletion is tried again");
  await cleanup.waitForAttachmentCleanup();
  assert.deepEqual(deletions, ["s1:a", "s2:a", "s1:b", "s1:b", "s1:b"]);

  const keeping = createReceiptCleanup({ deletesUnsentUploads: false, deleteAttachment: async () => assert.fail("no deletion"),
    reportAttachmentError: () => "" });
  assert.equal(await keeping.cleanupReceipt("s1", { attachmentId: "a" }), false, "an app that keeps unsent uploads deletes none");
});
