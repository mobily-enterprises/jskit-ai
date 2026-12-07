import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { StorageProvider } from "../src/server/providers/StorageProvider.js";

const S3_SETTINGS = Object.freeze({
  JSKIT_STORAGE_DRIVER: "s3",
  JSKIT_STORAGE_S3_BUCKET: "jskit-files",
  JSKIT_STORAGE_S3_REGION: "eu-west-1",
  JSKIT_STORAGE_S3_ACCESS_KEY_ID: "AKIASTANDIN",
  JSKIT_STORAGE_S3_SECRET_ACCESS_KEY: "stand-in-secret"
});

function refusal(environment, reason) {
  return `${reason} With APP_ENV=${environment}, runtime.storage keeps uploads, profile pictures and mobile ` +
    "live-update bundles in a folder on each machine, so a file one instance saved is missing on the others. Set " +
    "JSKIT_STORAGE_DRIVER=s3 with JSKIT_STORAGE_S3_BUCKET, JSKIT_STORAGE_S3_REGION, JSKIT_STORAGE_S3_ACCESS_KEY_ID and " +
    "JSKIT_STORAGE_S3_SECRET_ACCESS_KEY, or, when JSKIT_STORAGE_FS_BASE_PATH is a folder every instance shares or " +
    "the app runs as one instance only, set JSKIT_STORAGE_DRIVER=fs and JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK=true.";
}

async function storageFolder(t) {
  const folder = await mkdtemp(path.join(tmpdir(), "jskit-storage-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

// runtime.storage as an application's features receive it: StorageProvider in a capability runtime over this env.
function storageRuntime(env) {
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
    inputs: { "runtime.app-root": process.cwd(), "runtime.env": env },
    providers: [StorageProvider, consumer]
  });
  return { runtime, received };
}

async function startStorage(t, env) {
  const { runtime, received } = storageRuntime(env);
  await runtime.start();
  t.after(() => runtime.shutdown());
  return received.storage;
}

for (const environment of ["staging", "production"]) {
  test(`APP_ENV=${environment} with no JSKIT_STORAGE_DRIVER refuses to start, naming s3 and the fs acknowledgement`, async (t) => {
    const folder = await storageFolder(t);
    const { runtime } = storageRuntime({ APP_ENV: environment, JSKIT_STORAGE_FS_BASE_PATH: folder });

    await assert.rejects(runtime.start(), (error) => {
      assert.equal(error.message, refusal(environment, "JSKIT_STORAGE_DRIVER is not set."));
      return true;
    });
  });

  test(`APP_ENV=${environment} with no JSKIT_STORAGE_DRIVER refuses even with the acknowledgement`, async (t) => {
    const folder = await storageFolder(t);
    const { runtime } = storageRuntime({
      APP_ENV: environment,
      JSKIT_STORAGE_FS_BASE_PATH: folder,
      JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK: "true"
    });

    await assert.rejects(runtime.start(), (error) => {
      assert.equal(error.message, refusal(environment, "JSKIT_STORAGE_DRIVER is not set."));
      return true;
    });
  });

  test(`APP_ENV=${environment} with JSKIT_STORAGE_DRIVER=fs and no acknowledgement refuses to start`, async (t) => {
    const folder = await storageFolder(t);
    for (const ack of [undefined, "", "1", "yes", "false"]) {
      const { runtime } = storageRuntime({
        APP_ENV: environment,
        JSKIT_STORAGE_DRIVER: "fs",
        JSKIT_STORAGE_FS_BASE_PATH: folder,
        JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK: ack
      });
      const reason = ack
        ? `JSKIT_STORAGE_DRIVER is fs and JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK is "${ack}", not true.`
        : "JSKIT_STORAGE_DRIVER is fs and JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK is not set.";
      await assert.rejects(runtime.start(), (error) => {
        assert.equal(error.message, refusal(environment, reason), String(ack));
        return true;
      });
    }
  });

  test(`APP_ENV=${environment} with JSKIT_STORAGE_DRIVER=fs and the acknowledgement starts and keeps files in the folder`, async (t) => {
    const folder = await storageFolder(t);
    const storage = await startStorage(t, {
      APP_ENV: environment,
      JSKIT_STORAGE_DRIVER: "fs",
      JSKIT_STORAGE_FS_BASE_PATH: folder,
      JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK: "true"
    });

    await storage.setItemRaw("users/avatars/7/avatar", Buffer.from("ok"));
    assert.equal(storage.getMount("").driver.name, "fs");
    assert.equal(Buffer.from(await storage.getItemRaw("users/avatars/7/avatar")).toString(), "ok");
  });

  test(`APP_ENV=${environment} with the s3 settings starts on the s3 driver`, async (t) => {
    const storage = await startStorage(t, { APP_ENV: environment, ...S3_SETTINGS });

    assert.equal(storage.getMount("").driver.name, "s3");
  });
}

for (const environment of ["development", "test"]) {
  test(`APP_ENV=${environment} with no JSKIT_STORAGE_DRIVER keeps the fs default with no acknowledgement`, async (t) => {
    const folder = await storageFolder(t);
    const storage = await startStorage(t, { APP_ENV: environment, JSKIT_STORAGE_FS_BASE_PATH: folder });

    await storage.setItemRaw("notes/today", Buffer.from("ok"));
    assert.equal(storage.getMount("").driver.name, "fs");
    assert.equal(Buffer.from(await storage.getItemRaw("notes/today")).toString(), "ok");
  });
}
