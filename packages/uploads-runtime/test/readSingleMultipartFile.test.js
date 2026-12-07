import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import Fastify from "fastify";
import { readSingleMultipartFile } from "../src/server/multipart/readSingleMultipartFile.js";
import { registerMultipartSupport } from "../src/server/multipart/registerMultipartSupport.js";
import { readUploadBuffer } from "../src/server/policy/uploadPolicy.js";

test("readSingleMultipartFile normalizes file parts and forwards size limits", async () => {
  let receivedOptions = null;
  const request = {
    async file(options) {
      receivedOptions = options;
      return {
        fieldname: "avatar",
        filename: " face.png ",
        mimetype: " IMAGE/PNG ",
        encoding: " 7BIT ",
        file: Readable.from([Buffer.from("png")]),
        fields: {
          uploadDimension: {
            value: "256"
          }
        }
      };
    }
  };

  const filePart = await readSingleMultipartFile(request, {
    fieldName: "avatar",
    required: true,
    label: "Avatar",
    maxBytes: 5 * 1024 * 1024
  });

  assert.deepEqual(receivedOptions, {
    throwFileSizeLimit: true,
    limits: {
      files: 1,
      fileSize: 5 * 1024 * 1024
    }
  });
  assert.equal(filePart?.fieldName, "avatar");
  assert.equal(filePart?.fileName, "face.png");
  assert.equal(filePart?.mimeType, "image/png");
  assert.equal(filePart?.encoding, "7bit");
  assert.equal(filePart?.fields?.uploadDimension?.value, "256");
});

test("readSingleMultipartFile rejects missing required files", async () => {
  const request = {
    async file() {
      return null;
    }
  };

  await assert.rejects(
    () =>
      readSingleMultipartFile(request, {
        fieldName: "avatar",
        required: true,
        fieldErrorKey: "avatar",
        label: "Avatar"
      }),
    (error) => {
      assert.equal(error?.message, "Validation failed.");
      assert.equal(error?.details?.fieldErrors?.avatar, "Avatar file is required.");
      return true;
    }
  );
});

test("readSingleMultipartFile maps multipart size errors to validation errors", async () => {
  const request = {
    async file() {
      const error = new Error("request file too large");
      error.code = "FST_REQ_FILE_TOO_LARGE";
      throw error;
    }
  };

  await assert.rejects(
    () =>
      readSingleMultipartFile(request, {
        fieldName: "avatar",
        fieldErrorKey: "avatar",
        label: "Avatar",
        maxBytes: 5 * 1024 * 1024
      }),
    (error) => {
      assert.equal(error?.message, "Validation failed.");
      assert.equal(error?.details?.fieldErrors?.avatar, "Avatar file is too large. Maximum allowed size is 5MB.");
      return true;
    }
  );
});

test("readSingleMultipartFile rejects unexpected field names", async () => {
  let resumeCount = 0;
  const request = {
    async file() {
      return {
        fieldname: "document",
        filename: "face.png",
        mimetype: "image/png",
        encoding: "7bit",
        file: {
          resume() {
            resumeCount += 1;
          }
        },
        fields: {}
      };
    }
  };

  await assert.rejects(
    () =>
      readSingleMultipartFile(request, {
        fieldName: "avatar",
        fieldErrorKey: "avatar",
        label: "Avatar"
      }),
    (error) => {
      assert.equal(error?.message, "Validation failed.");
      assert.equal(error?.details?.fieldErrors?.avatar, 'Avatar field "document" is not allowed.');
      return true;
    }
  );

  assert.equal(resumeCount, 1);
});

test("a file larger than maxBytes is refused through real Fastify multipart, never saved cut short", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await registerMultipartSupport(app);
  const maxBytes = 1024 * 1024;
  app.post("/upload", async (request, reply) => {
    const filePart = await readSingleMultipartFile(request, { fieldName: "file", required: true, label: "File", maxBytes });
    try {
      const buffer = await readUploadBuffer(filePart.stream, { maxBytes, fieldName: "file", label: "File" });
      return { savedBytes: buffer.length };
    } catch (error) {
      return reply.code(400).send({ fieldErrors: error.details?.fieldErrors });
    }
  });
  const send = (size) => app.inject({
    method: "POST",
    url: "/upload",
    headers: { "content-type": "multipart/form-data; boundary=jskit-upload" },
    payload: Buffer.concat([
      Buffer.from('--jskit-upload\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n'),
      Buffer.alloc(size, 7),
      Buffer.from("\r\n--jskit-upload--\r\n")
    ])
  });

  const tooLarge = await send(maxBytes + 10);
  assert.equal(tooLarge.statusCode, 400, tooLarge.body);
  assert.equal(tooLarge.json().fieldErrors.file, "File file is too large. Maximum allowed size is 1MB.");

  const exact = await send(maxBytes);
  assert.equal(exact.statusCode, 200, exact.body);
  assert.deepEqual(exact.json(), { savedBytes: maxBytes });
});
