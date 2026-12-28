import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { StorageProvider } from "../src/server/providers/StorageProvider.js";

test("StorageProvider provides the configured storage instance directly", async () => {
  let storage;
  const consumer = defineProvider({
    id: "test.storage.consumer",
    requires: { value: "runtime.storage" },
    setup({ value }) {
      storage = value;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: {
      "runtime.app-root": process.cwd(),
      "runtime.env": { JSKIT_STORAGE_DRIVER: "memory" }
    },
    providers: [StorageProvider, consumer]
  });

  await runtime.start();
  assert.equal(typeof storage.setItemRaw, "function");
  assert.equal(typeof storage.getItemRaw, "function");
  await storage.setItemRaw("tests/storage-runtime", Buffer.from("ok"));
  assert.equal(Buffer.from(await storage.getItemRaw("tests/storage-runtime")).toString(), "ok");
  await runtime.shutdown();
});

function storageRuntime(env, appRoot = process.cwd()) {
  const received = {};
  const consumer = defineProvider({
    id: "test.storage.consumer",
    requires: { storage: "runtime.storage" },
    setup({ storage }) {
      received.storage = storage;
      return {};
    }
  });
  const runtime = createCapabilityRuntime({
    inputs: { "runtime.app-root": appRoot, "runtime.env": env },
    providers: [StorageProvider, consumer]
  });
  return { runtime, received };
}

test("an unsupported JSKIT_STORAGE_DRIVER refuses at startup, naming the drivers it supports", async () => {
  const { runtime } = storageRuntime({ APP_ENV: "test", JSKIT_STORAGE_DRIVER: " Azure-Blob " });

  await assert.rejects(runtime.start(), {
    message: 'Unsupported JSKIT_STORAGE_DRIVER "azure-blob". Supported: fs, memory, s3.'
  });
});

test("JSKIT_STORAGE_DRIVER is read without regard to case or surrounding spaces", async (t) => {
  const { runtime, received } = storageRuntime({ APP_ENV: "test", JSKIT_STORAGE_DRIVER: " MeMoRy " });
  await runtime.start();
  t.after(() => runtime.shutdown());

  assert.equal(received.storage.getMount("").driver.name, "memory");
});

test("with no JSKIT_STORAGE_FS_BASE_PATH the fs driver keeps files in data/storage under the app root", async (t) => {
  const appRoot = await mkdtemp(path.join(tmpdir(), "jskit-storage-app-"));
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  const { runtime, received } = storageRuntime({ APP_ENV: "test" }, appRoot);
  await runtime.start();
  t.after(() => runtime.shutdown());

  await received.storage.setItemRaw("notes/today", Buffer.from("ships at noon"));
  assert.equal(received.storage.getMount("").driver.name, "fs");
  assert.equal(await readFile(path.join(appRoot, "data", "storage", "notes", "today"), "utf8"), "ships at noon");
});
