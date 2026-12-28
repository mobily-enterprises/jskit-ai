import assert from "node:assert/strict";
import test from "node:test";
import {
  createUploadStorageService,
  detectCommonMimeTypeFromBuffer,
  normalizeStorageKey
} from "../src/server/storage/createUploadStorageService.js";

function createStorageDouble() {
  const values = new Map();
  return {
    async getItemRaw(key) {
      return values.has(key) ? values.get(key) : null;
    },
    async setItemRaw(key, value) {
      values.set(key, value);
    },
    async removeItem(key) {
      values.delete(key);
    }
  };
}

test("normalizeStorageKey blocks unsafe paths", () => {
  assert.equal(normalizeStorageKey("uploads/test"), "uploads/test");
  assert.equal(normalizeStorageKey("/uploads/test"), "");
  assert.equal(normalizeStorageKey("../uploads/test"), "");
});

test("detectCommonMimeTypeFromBuffer recognizes common image types", () => {
  assert.equal(detectCommonMimeTypeFromBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xdb])), "image/jpeg");
  assert.equal(
    detectCommonMimeTypeFromBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    "image/png"
  );
  // RIFF, the file's size, then WEBP.
  assert.equal(detectCommonMimeTypeFromBuffer(Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "latin1")), "image/webp");
});

test("detectCommonMimeTypeFromBuffer answers application/octet-stream for what it does not recognise", () => {
  for (const unknown of [
    Buffer.from([0xff, 0xd8, 0xff]),
    Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]),
    Buffer.from("%PDF-1.7"),
    "\xff\xd8\xff\xdb"
  ]) {
    assert.equal(detectCommonMimeTypeFromBuffer(unknown), "application/octet-stream", JSON.stringify(unknown));
  }
});

test("saveFile refuses an unsafe or missing storage key and a buffer that is not a Buffer, storing nothing", async () => {
  const written = [];
  const service = createUploadStorageService({ storage: { ...createStorageDouble(), setItemRaw: async (key) => written.push(key) } });
  for (const storageKey of ["", "  ", "/etc/passwd", "uploads/../secret"]) {
    await assert.rejects(service.saveFile({ storageKey, buffer: Buffer.from("x") }), {
      name: "TypeError",
      message: "Upload storage key is required."
    }, storageKey);
  }
  for (const buffer of ["bytes", new Uint8Array([1, 2]), null]) {
    await assert.rejects(service.saveFile({ storageKey: "uploads/face.png", buffer }), {
      name: "TypeError",
      message: "Upload buffer must be a Buffer instance."
    });
  }
  assert.deepEqual(written, []);
});

test("createUploadStorageService saves, reads, and deletes raw bytes", async () => {
  const storage = createStorageDouble();
  const service = createUploadStorageService({ storage });
  const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const saved = await service.saveFile({
    storageKey: "uploads/images/face.png",
    buffer: payload
  });
  assert.equal(saved.storageKey, "uploads/images/face.png");

  const loaded = await service.readFile(saved.storageKey);
  assert.equal(loaded?.mimeType, "image/png");
  assert.equal(loaded?.buffer?.toString("hex"), payload.toString("hex"));

  await service.deleteFile(saved.storageKey);
  assert.equal(await service.readFile(saved.storageKey), null);
});
