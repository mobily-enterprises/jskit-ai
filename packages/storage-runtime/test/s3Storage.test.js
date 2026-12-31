import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { StorageProvider } from "../src/server/providers/StorageProvider.js";
import { startS3StandIn } from "./support/s3StandIn.js";

const BUCKET = Object.freeze({
  bucket: "jskit-files",
  region: "eu-west-1",
  accessKeyId: "AKIASTANDIN",
  secretAccessKey: `stand-in-secret-${randomUUID()}`
});
const REQUIRED_SETTINGS = Object.freeze([
  "JSKIT_STORAGE_S3_BUCKET",
  "JSKIT_STORAGE_S3_REGION",
  "JSKIT_STORAGE_S3_ACCESS_KEY_ID",
  "JSKIT_STORAGE_S3_SECRET_ACCESS_KEY"
]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function s3Env(endpoint, overrides = {}) {
  return {
    JSKIT_STORAGE_DRIVER: "s3",
    JSKIT_STORAGE_S3_BUCKET: BUCKET.bucket,
    JSKIT_STORAGE_S3_REGION: BUCKET.region,
    JSKIT_STORAGE_S3_ENDPOINT: endpoint,
    JSKIT_STORAGE_S3_ACCESS_KEY_ID: BUCKET.accessKeyId,
    JSKIT_STORAGE_S3_SECRET_ACCESS_KEY: BUCKET.secretAccessKey,
    ...overrides
  };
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

async function startBucket(t, credentials = BUCKET) {
  const standIn = await startS3StandIn(credentials);
  t.after(() => standIn.close());
  return standIn;
}

test("JSKIT_STORAGE_DRIVER=s3 puts, gets, lists and removes objects in the bucket with the configured credentials", async (t) => {
  const bucket = await startBucket(t);
  const storage = await startStorage(t, s3Env(bucket.endpoint));

  await storage.setItemRaw("users/avatars/7/avatar", PNG_BYTES);
  await storage.setItem("notes/today", "ships at noon");
  await storage.setItem("notes/plan", { stage: 4 });

  // Each object sits in the bucket under its key as a path, and every request was signed with the configured
  // credentials: the stand-in answers any other signature 403, as S3 does.
  assert.deepEqual([...bucket.objects.keys()].sort(), ["notes/plan", "notes/today", "users/avatars/7/avatar"]);
  assert.deepEqual(bucket.objects.get("users/avatars/7/avatar"), PNG_BYTES);
  assert.deepEqual(Buffer.from(await storage.getItemRaw("users/avatars/7/avatar")), PNG_BYTES);
  assert.equal(await storage.getItem("notes/today"), "ships at noon");
  assert.deepEqual(await storage.getItem("notes/plan"), { stage: 4 });
  assert.equal(await storage.getItem("notes/missing"), null);
  assert.equal(await storage.hasItem("notes/today"), true);
  assert.equal(await storage.hasItem("notes/missing"), false);
  assert.deepEqual((await storage.getKeys("notes")).sort(), ["notes:plan", "notes:today"]);

  await storage.removeItem("notes/today");
  assert.equal(bucket.objects.has("notes/today"), false);
  assert.equal(await storage.hasItem("notes/today"), false);
  assert.deepEqual(await storage.getKeys("notes"), ["notes:plan"]);
  assert.deepEqual((await storage.getKeys()).sort(), ["notes:plan", "users:avatars:7:avatar"]);
  assert.deepEqual(bucket.requests.filter((request) => request.status === 403 || request.status === 400), []);
});

test("a bucket that refuses the credentials fails the storage call with S3's own error", async (t) => {
  const bucket = await startBucket(t, { ...BUCKET, secretAccessKey: "the-bucket-holds-another-secret" });
  const storage = await startStorage(t, s3Env(bucket.endpoint));

  await assert.rejects(storage.setItemRaw("users/avatars/7/avatar", PNG_BYTES), (error) => {
    assert.match(error.message, /403 Forbidden .*SignatureDoesNotMatch/su);
    assert.equal(error.message.includes(BUCKET.secretAccessKey), false);
    return true;
  });
  assert.equal(bucket.objects.size, 0);
});

test("a missing required S3 setting refuses at startup, naming the setting and no value", async (t) => {
  const bucket = await startBucket(t);

  for (const setting of REQUIRED_SETTINGS) {
    const { runtime } = storageRuntime(s3Env(bucket.endpoint, { [setting]: " " }));
    await assert.rejects(runtime.start(), (error) => {
      assert.equal(error.message, `JSKIT_STORAGE_DRIVER=s3 needs ${setting}, which is not set.`);
      return true;
    });
  }

  const { runtime } = storageRuntime({ JSKIT_STORAGE_DRIVER: "s3", JSKIT_STORAGE_S3_SECRET_ACCESS_KEY: BUCKET.secretAccessKey });
  await assert.rejects(runtime.start(), (error) => {
    assert.equal(
      error.message,
      "JSKIT_STORAGE_DRIVER=s3 needs JSKIT_STORAGE_S3_BUCKET, JSKIT_STORAGE_S3_REGION, JSKIT_STORAGE_S3_ACCESS_KEY_ID, " +
        "which are not set."
    );
    assert.equal(error.message.includes(BUCKET.secretAccessKey), false);
    return true;
  });
  assert.deepEqual(bucket.requests, []);
});

test("without JSKIT_STORAGE_S3_ENDPOINT the bucket is AWS's own in the region, and the mount shows no secret", async (t) => {
  const storage = await startStorage(t, s3Env(""));
  const { driver } = storage.getMount("");

  assert.equal(driver.name, "s3");
  assert.equal(driver.options.endpoint, "https://s3.eu-west-1.amazonaws.com");
  assert.equal(driver.options.bucket, BUCKET.bucket);
  assert.equal(driver.options.region, BUCKET.region);
  assert.equal(driver.options.accessKeyId, BUCKET.accessKeyId);
  assert.equal(driver.options.secretAccessKey, "[redacted]");
  assert.equal(JSON.stringify(storage.getMounts()).includes(BUCKET.secretAccessKey), false);
});

// Objects another application keeps in the same bucket, beside and around JSKIT's prefix.
const NEIGHBOURS = Object.freeze(["mercbot/invoices/1.pdf", "jskit-archive/old", "jskitx", "jskit", "top-level"]);

function seedNeighbours(bucket) {
  for (const key of NEIGHBOURS) {
    bucket.objects.set(key, Buffer.from(`theirs: ${key}`));
  }
}

function assertNeighboursUntouched(bucket) {
  for (const key of NEIGHBOURS) {
    assert.deepEqual(bucket.objects.get(key), Buffer.from(`theirs: ${key}`), key);
  }
}

test("JSKIT_STORAGE_S3_PREFIX puts every object under the prefix on write, read and delete", async (t) => {
  const bucket = await startBucket(t);
  seedNeighbours(bucket);
  // Normalised: no leading slash, exactly one "/" between the prefix and the key.
  const storage = await startStorage(t, s3Env(bucket.endpoint, { JSKIT_STORAGE_S3_PREFIX: " //jskit// " }));

  await storage.setItemRaw("users/avatars/7/avatar", PNG_BYTES);
  await storage.setItem("notes/today", "ships at noon");

  assert.deepEqual(bucket.objects.get("jskit/users/avatars/7/avatar"), PNG_BYTES);
  assert.equal(bucket.objects.get("jskit/notes/today").toString(), "ships at noon");
  assert.equal(bucket.objects.has("users/avatars/7/avatar"), false);
  assert.deepEqual(Buffer.from(await storage.getItemRaw("users/avatars/7/avatar")), PNG_BYTES);
  assert.equal(await storage.getItem("notes/today"), "ships at noon");
  assert.equal(await storage.hasItem("notes/today"), true);
  assert.equal(await storage.getItem("top-level"), null, "an object outside the prefix is not read");
  assert.equal(await storage.hasItem("top-level"), false);

  await storage.removeItem("notes/today");
  assert.equal(bucket.objects.has("jskit/notes/today"), false);
  assertNeighboursUntouched(bucket);
  assert.deepEqual(bucket.requests.filter((request) => !request.path.startsWith(`/${BUCKET.bucket}/jskit/`)), []);
  assert.equal(storage.getMount("").driver.options.prefix, "jskit/");
});

test("with JSKIT_STORAGE_S3_PREFIX a listing asks only for the prefix and never returns or clears another object", async (t) => {
  const bucket = await startBucket(t);
  seedNeighbours(bucket);
  const storage = await startStorage(t, s3Env(bucket.endpoint, { JSKIT_STORAGE_S3_PREFIX: "jskit" }));

  await storage.setItemRaw("users/avatars/7/avatar", PNG_BYTES);
  await storage.setItem("notes/today", "ships at noon");
  await storage.setItem("notes/a&b", "escaped in the listing");

  assert.deepEqual((await storage.getKeys()).sort(), ["notes:a&b", "notes:today", "users:avatars:7:avatar"]);
  assert.deepEqual((await storage.getKeys("notes")).sort(), ["notes:a&b", "notes:today"]);
  const listings = bucket.requests.filter((request) => request.method === "GET" && request.path.includes("?"));
  assert.equal(listings.length, 2, "one listing for each getKeys call");
  for (const listing of listings) {
    const prefix = new URL(listing.path, "http://bucket").searchParams.get("prefix");
    assert.ok(prefix.startsWith("jskit/"), listing.path);
  }

  await storage.clear();
  assert.deepEqual([...bucket.objects.keys()].filter((key) => key.startsWith("jskit/")), []);
  assertNeighboursUntouched(bucket);
});

// The bucket's listing requests: GETs of the bucket itself, with a query.
function listingsOf(bucket) {
  return bucket.requests.filter((request) => request.method === "GET" && request.path.startsWith(`/${BUCKET.bucket}?`));
}

// The bucket's DeleteObjects requests, each with the keys it named.
function deletesOf(bucket) {
  return bucket.requests.filter((request) => request.method === "POST" && request.path === `/${BUCKET.bucket}?delete`);
}

function bulkKeys(count) {
  return Array.from({ length: count }, (_, index) => `bulk/${String(index).padStart(4, "0")}`);
}

test("with JSKIT_STORAGE_S3_PREFIX a listing past 1,000 objects reads every page under the prefix, and clear removes them all", async (t) => {
  const bucket = await startBucket(t);
  seedNeighbours(bucket);
  // Another application's objects that sort before the prefix: a listing of the whole bucket would fill its page with
  // them, so a listing that counts them fails this test.
  for (let index = 0; index < 1000; index += 1) {
    bucket.objects.set(`aaa-theirs/${String(index).padStart(4, "0")}`, Buffer.from("theirs"));
  }
  const ours = bulkKeys(2500);
  for (const key of ours) {
    bucket.objects.set(`jskit/${key}`, Buffer.from(key));
  }
  const storage = await startStorage(t, s3Env(bucket.endpoint, { JSKIT_STORAGE_S3_PREFIX: "jskit" }));
  const expected = ours.map((key) => key.replace("/", ":"));

  // S3 answers 1,000 keys a page: 2,500 keys are three pages, each asked for once.
  assert.deepEqual((await storage.getKeys()).sort(), expected);
  assert.equal(listingsOf(bucket).length, 3, "one request for each page of the listing");
  assert.deepEqual((await storage.getKeys("bulk")).sort(), expected);
  assert.equal(listingsOf(bucket).length, 6, "one request for each page of the listing");
  for (const listing of listingsOf(bucket)) {
    const query = new URL(listing.path, "http://bucket").searchParams;
    assert.equal(query.get("list-type"), "2", listing.path);
    assert.ok(query.get("prefix").startsWith("jskit/"), listing.path);
  }

  await storage.clear();
  assert.deepEqual([...bucket.objects.keys()].filter((key) => key.startsWith("jskit/")), []);
  assert.equal(listingsOf(bucket).length, 9, "clear lists the same three pages");
  const deletes = deletesOf(bucket);
  assert.deepEqual(deletes.map((request) => request.deleted.length), [1000, 1000, 500], "one delete for each page");
  assert.equal(deletes.flatMap((request) => request.deleted).every((key) => key.startsWith("jskit/bulk/")), true);
  assert.equal([...bucket.objects.keys()].filter((key) => key.startsWith("aaa-theirs/")).length, 1000);
  assertNeighboursUntouched(bucket);
});

test("with no JSKIT_STORAGE_S3_PREFIX a listing past 1,000 objects reads every page, and clear removes every object", async (t) => {
  const bucket = await startBucket(t);
  seedNeighbours(bucket);
  const ours = bulkKeys(2500);
  for (const key of ours) {
    bucket.objects.set(key, Buffer.from(key));
  }
  const storage = await startStorage(t, s3Env(bucket.endpoint));
  const expected = ours.map((key) => key.replace("/", ":"));

  assert.deepEqual((await storage.getKeys("bulk")).sort(), expected);
  assert.equal(listingsOf(bucket).length, 3, "one request for each page of the listing");
  assert.equal((await storage.getKeys()).length, 2500 + NEIGHBOURS.length);

  assert.equal(listingsOf(bucket).length, 6, "one request for each page of the listing");

  // Without a prefix the storage owns the whole bucket, so clear removes every object in it.
  await storage.clear();
  assert.deepEqual([...bucket.objects.keys()], []);
  assert.equal(listingsOf(bucket).length, 9, "clear lists the same three pages");
  assert.deepEqual(deletesOf(bucket).map((request) => request.deleted.length), [1000, 1000, 505]);
});

test("a clear whose objects S3 does not delete refuses, naming each such key", async (t) => {
  const bucket = await startBucket(t);
  for (const key of ["jskit/notes/a&b", "jskit/notes/kept", "jskit/notes/gone"]) {
    bucket.objects.set(key, Buffer.from(key));
  }
  bucket.undeletable.add("jskit/notes/a&b");
  bucket.undeletable.add("jskit/notes/kept");
  const storage = await startStorage(t, s3Env(bucket.endpoint, { JSKIT_STORAGE_S3_PREFIX: "jskit" }));

  await assert.rejects(storage.clear(), (error) => {
    assert.match(error.message, /S3 did not delete jskit\/notes\/a&b \(AccessDenied\), jskit\/notes\/kept \(AccessDenied\)\.$/u);
    return true;
  });
  assert.deepEqual([...bucket.objects.keys()].sort(), ["jskit/notes/a&b", "jskit/notes/kept"]);
});

test("a clear past 1,000 objects deletes every batch before it refuses, naming each key S3 did not delete", async (t) => {
  const bucket = await startBucket(t);
  const ours = bulkKeys(2500).map((key) => `jskit/${key}`);
  for (const key of ours) {
    bucket.objects.set(key, Buffer.from(key));
  }
  // One key S3 keeps in the first batch of 1,000 and one in the last.
  const [kept, alsoKept] = [ours[0], ours[2400]];
  bucket.undeletable.add(kept);
  bucket.undeletable.add(alsoKept);
  const storage = await startStorage(t, s3Env(bucket.endpoint, { JSKIT_STORAGE_S3_PREFIX: "jskit" }));

  await assert.rejects(storage.clear(), (error) => {
    assert.match(error.message, new RegExp(`S3 did not delete ${kept} \\(AccessDenied\\), ${alsoKept} \\(AccessDenied\\)\\.$`, "u"));
    return true;
  });
  assert.deepEqual(deletesOf(bucket).map((request) => request.deleted.length), [1000, 1000, 500], "every batch is sent");
  assert.deepEqual([...bucket.objects.keys()].sort(), [kept, alsoKept].sort());
});

test("with JSKIT_STORAGE_S3_PREFIX a key with a . or .. segment refuses before any request", async (t) => {
  const bucket = await startBucket(t);
  seedNeighbours(bucket);
  const storage = await startStorage(t, s3Env(bucket.endpoint, { JSKIT_STORAGE_S3_PREFIX: "jskit" }));

  for (const key of ["../mercbot/invoices/1.pdf", "notes/../../top-level", "./x", "%2e%2e/top-level", "a/%2E/b"]) {
    await assert.rejects(storage.getItemRaw(key), /JSKIT_STORAGE_S3_PREFIX/u, key);
    await assert.rejects(storage.setItemRaw(key, PNG_BYTES), /JSKIT_STORAGE_S3_PREFIX/u, key);
    await assert.rejects(storage.removeItem(key), /JSKIT_STORAGE_S3_PREFIX/u, key);
  }
  assert.deepEqual(bucket.requests, []);
  assertNeighboursUntouched(bucket);
});

test("a JSKIT_STORAGE_S3_PREFIX with a . or .. segment refuses at startup", async (t) => {
  const bucket = await startBucket(t);
  const { runtime } = storageRuntime(s3Env(bucket.endpoint, { JSKIT_STORAGE_S3_PREFIX: "jskit/../mercbot" }));

  await assert.rejects(runtime.start(), {
    message: 'JSKIT_STORAGE_S3_PREFIX is "jskit/../mercbot": its parts cannot be "." or "..". Set it to a folder ' +
      "name such as jskit."
  });
});

test("with no JSKIT_STORAGE_S3_PREFIX, or one of only slashes, keys sit at the bucket's root as before", async (t) => {
  for (const prefix of [undefined, "", " / "]) {
    const bucket = await startBucket(t);
    seedNeighbours(bucket);
    const storage = await startStorage(t, s3Env(bucket.endpoint, { JSKIT_STORAGE_S3_PREFIX: prefix }));

    await storage.setItemRaw("users/avatars/7/avatar", PNG_BYTES);
    assert.deepEqual(bucket.objects.get("users/avatars/7/avatar"), PNG_BYTES, String(prefix));
    assert.equal((await storage.getItem("top-level")).toString(), "theirs: top-level", String(prefix));
    assert.deepEqual(
      (await storage.getKeys()).sort(),
      [...NEIGHBOURS.map((key) => key.replaceAll("/", ":")), "users:avatars:7:avatar"].sort(),
      String(prefix)
    );
    assert.equal(storage.getMount("").driver.options.prefix, undefined, String(prefix));
  }
});
