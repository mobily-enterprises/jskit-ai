import assert from "node:assert/strict";
import test from "node:test";
import { UploadsNativeSourceProvider } from "../src/client/UploadsNativeSourceProvider.js";
import { NO_NATIVE_SOURCE, configureNativeSource, createNativeSource, getNativeSource } from "../src/client/native/nativeSource.js";

const NOW = 1_767_000_000_000;

// The device's files: each readable URL answers its bytes with the type the device gives it ("" when it gives none).
function deviceFiles(files) {
  const read = [];
  return {
    read,
    fileUrl: (path) => `capacitor://localhost/_capacitor_file_${path}`,
    fetchImpl: async (url) => {
      read.push(url);
      if (!Object.hasOwn(files, url)) throw new Error(`No file at ${url}`);
      const { bytes, type } = files[url];
      return new Response(new Blob([bytes], { type }));
    }
  };
}

async function describeFiles(files) {
  return Promise.all(files.map(async (file) => ({ name: file.name, type: file.type, text: await file.text() })));
}

test("a scan's images are read through fileUrl from the paths the scanner answers, named in order", async () => {
  const device = deviceFiles({
    "capacitor://localhost/_capacitor_file_/scans/1.jpg": { bytes: "page one", type: "image/jpeg" },
    "capacitor://localhost/_capacitor_file_/scans/2.jpg": { bytes: "page two", type: "" }
  });
  const asked = [];
  const source = createNativeSource({
    plugins: {
      camera: null,
      filePicker: null,
      scanner: { scanDocument: async (options) => { asked.push(options); return { status: "success", scannedImages: ["/scans/1.jpg", "/scans/2.jpg"] }; } }
    },
    fileUrl: device.fileUrl,
    fetchImpl: device.fetchImpl,
    now: () => NOW
  });

  assert.deepEqual(source.sources, ["scan"]);
  assert.deepEqual(await describeFiles(await source.pick("scan", { multiple: true })), [
    { name: `scan-${NOW}-1.jpg`, type: "image/jpeg", text: "page one" },
    { name: `scan-${NOW}-2.jpg`, type: "image/jpeg", text: "page two" }
  ]);
  assert.deepEqual(asked, [{ responseType: "imageFilePath", maxNumDocuments: 24 }]);
  assert.deepEqual(device.read, ["capacitor://localhost/_capacitor_file_/scans/1.jpg", "capacitor://localhost/_capacitor_file_/scans/2.jpg"]);
});

test("a picked file without a blob is read from its path, and one with no name is named by its type", async () => {
  const device = deviceFiles({
    "capacitor://localhost/_capacitor_file_/docs/contract.pdf": { bytes: "contract", type: "" },
    "capacitor://localhost/_capacitor_file_/docs/a": { bytes: "png", type: "image/png" },
    "capacitor://localhost/_capacitor_file_/docs/b": { bytes: "heic", type: "image/heic" },
    "capacitor://localhost/_capacitor_file_/docs/c": { bytes: "pdf", type: "application/pdf" },
    "capacitor://localhost/_capacitor_file_/docs/d": { bytes: "gif", type: "image/gif" },
    "https://cdn.example.com/remote.png": { bytes: "remote", type: "image/png" }
  });
  const asked = [];
  const picked = [
    { path: "/docs/contract.pdf", name: "contract.pdf", mimeType: "application/pdf" },
    { path: "/docs/a", name: "", mimeType: "image/png" },
    { path: "/docs/b", name: "", mimeType: "image/heic" },
    { path: "/docs/c", name: "", mimeType: "application/pdf" },
    { path: "/docs/d", name: "", mimeType: "image/gif" },
    { path: "https://cdn.example.com/remote.png", name: "remote.png", mimeType: "image/png" },
    { blob: new Blob(["inline"], { type: "text/plain" }), name: "notes.txt", mimeType: "text/plain" }
  ];
  const source = createNativeSource({
    plugins: { camera: null, scanner: null, filePicker: { pickFiles: async (options) => { asked.push(options); return { files: picked }; } } },
    fileUrl: device.fileUrl,
    fetchImpl: device.fetchImpl,
    now: () => NOW
  });

  assert.deepEqual(await describeFiles(await source.pick("files", { accept: ["application/pdf", "image/*"], multiple: true })), [
    { name: "contract.pdf", type: "application/pdf", text: "contract" },
    { name: `file-${NOW}.png`, type: "image/png", text: "png" },
    { name: `file-${NOW}.heic`, type: "image/heic", text: "heic" },
    { name: `file-${NOW}.pdf`, type: "application/pdf", text: "pdf" },
    { name: `file-${NOW}.jpg`, type: "image/gif", text: "gif" },
    { name: "remote.png", type: "image/png", text: "remote" },
    { name: "notes.txt", type: "text/plain", text: "inline" }
  ]);
  assert.deepEqual(asked, [{ types: ["application/pdf", "image/*"], limit: 0 }]);
  assert.equal(device.read.includes("https://cdn.example.com/remote.png"), true, "a page URL is read as it is");
  await source.pick("files");
  assert.deepEqual(asked[1], { limit: 1 }, "no accept list asks for every type, one file");
});

test("a cancelled pick chooses nothing, another failure is refused with the source's text, and a source the app lacks answers nothing", async () => {
  const failures = {
    takePhoto: new Error("User cancelled photos app"),
    chooseFromGallery: new Error("Access to the photo library was denied"),
    scanDocument: "CANCEL",
    pickFiles: new Error("pickFiles failed: no activity")
  };
  const fail = (name) => async () => { throw failures[name]; };
  const source = createNativeSource({
    plugins: {
      camera: { takePhoto: fail("takePhoto"), chooseFromGallery: fail("chooseFromGallery") },
      scanner: { scanDocument: fail("scanDocument") },
      filePicker: { pickFiles: fail("pickFiles") }
    },
    fileUrl: (path) => path,
    fetchImpl: async () => { throw new Error("nothing is read"); },
    now: () => NOW
  });

  assert.deepEqual(source.sources, ["camera", "photos", "scan", "files"]);
  assert.deepEqual(await source.pick("camera"), []);
  assert.deepEqual(await source.pick("scan"), []);
  await assert.rejects(source.pick("photos"), {
    message: "Your photos didn't open. Allow this app to use them in the device's settings, then try again.",
    messageCode: "uploads.nativeSource.photosFailed"
  });
  await assert.rejects(source.pick("files"), { message: "Your files didn't open. Try again.", messageCode: "uploads.nativeSource.filesFailed" });

  const cameraOnly = createNativeSource({
    plugins: { camera: { takePhoto: fail("takePhoto") }, scanner: null, filePicker: null },
    fileUrl: (path) => path,
    fetchImpl: async () => { throw new Error("nothing is read"); },
    now: () => NOW
  });
  assert.deepEqual(cameraOnly.sources, ["camera", "photos"]);
  assert.deepEqual(await cameraOnly.pick("scan"), []);
  assert.equal(createNativeSource({ plugins: { camera: null, scanner: null, filePicker: null }, fileUrl: String, fetchImpl: fetch, now: Date.now }), NO_NATIVE_SOURCE);
});

test("the provider gives the page the phone's sources only inside a native app, from the plugins it names", () => {
  configureNativeSource(null);
  const asked = [];
  const mobile = (native, installed) => ({
    appShell: { native },
    nativePlugin: (name) => { asked.push(name); return installed.includes(name) ? {} : null; },
    fileUrl: (path) => path
  });

  for (const capabilities of [{ mobile: null }, { mobile: mobile(false, ["Camera", "DocumentScanner", "CapgoFilePicker"]) }]) {
    assert.deepEqual(UploadsNativeSourceProvider.setup(capabilities), {});
    assert.equal(getNativeSource(), NO_NATIVE_SOURCE, "the web has no phone sources");
  }
  assert.deepEqual(asked, [], "the web asks for no plugin");

  UploadsNativeSourceProvider.setup({ mobile: mobile(true, ["Camera", "CapgoFilePicker"]) });
  assert.deepEqual(asked, ["Camera", "DocumentScanner", "CapgoFilePicker"]);
  assert.equal(getNativeSource().available, true);
  assert.deepEqual(getNativeSource().sources, ["camera", "photos", "files"]);

  UploadsNativeSourceProvider.setup({ mobile: mobile(true, []) });
  assert.equal(getNativeSource(), NO_NATIVE_SOURCE, "an app with none of the plugins has no phone sources");
});
