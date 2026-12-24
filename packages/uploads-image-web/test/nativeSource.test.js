import assert from "node:assert/strict";
import test from "node:test";
import { createNativeSource } from "@jskit-ai/uploads-runtime/client";
import { createImageUploadRuntime } from "../src/client/composables/createImageUploadRuntime.js";
import { createManagedImageAssetRuntime } from "../src/client/composables/createManagedImageAssetRuntime.js";

/** An Uppy that enforces the field's restrictions on addFile, as Uppy does, and records the dashboard opening. */
class RestrictingUppy {
  constructor(options) {
    this.options = options;
    this.files = [];
    this.handlers = new Map();
    this.dashboard = { opened: 0, openModal: () => { this.dashboard.opened += 1; }, closeModal() {} };
  }

  use() { return this; }
  on(event, handler) { this.handlers.set(event, handler); return this; }
  getPlugin(name) { return name === "Dashboard" ? this.dashboard : null; }
  destroy() {}

  addFile(file) {
    const { allowedFileTypes, maxFileSize, maxNumberOfFiles } = this.options.restrictions;
    const error = !allowedFileTypes.includes(file.type) ? "type" : file.data.size > maxFileSize ? "size" : this.files.length >= maxNumberOfFiles ? "count" : "";
    if (error) {
      this.handlers.get("restriction-failed")?.(file, new Error(error));
      throw new Error(error);
    }
    this.files.push(file);
  }
}

/** The runtime sets up only in a browser: a window for the test, removed after it. */
function withWindow(t) {
  const had = Object.hasOwn(globalThis, "window");
  const previous = globalThis.window;
  globalThis.window = {};
  t.after(() => {
    if (had) globalThis.window = previous;
    else delete globalThis.window;
  });
}

const plugins = (overrides = {}) => ({ camera: null, scanner: null, filePicker: null, ...overrides });
const read = async (url) => new Response(new Blob([url.includes("big") ? "x".repeat(2048) : "jpeg"], { type: url.endsWith(".png") ? "image/png" : "image/jpeg" }));

function runtimeWith(nativeSource, refused, options = {}) {
  let uppy = null;
  const runtime = createImageUploadRuntime({
    endpoint: "/api/avatar",
    maxUploadBytes: 1024,
    allowedMimeTypes: ["image/jpeg"],
    nativeSource,
    resolveRequestHeaders: async () => ({}),
    onUploadSuccess() {},
    onUploadError() {},
    onRestrictionFailed: ({ error }) => refused.push(error.message),
    ...options,
    dependencies: { UppyClass: class extends RestrictingUppy { constructor(o) { super(o); uppy = this; } }, DashboardPlugin: {}, ImageEditorPlugin: {}, CompressorPlugin: {}, XHRUploadPlugin: {} }
  });
  return { runtime, uppy: () => uppy };
}

test("inside an app the image field offers the phone's sources and checks their files as it checks the web's", async (t) => {
  withWindow(t);
  const nativeSource = createNativeSource({
    plugins: plugins({
      camera: {
        takePhoto: async () => ({ webPath: "capacitor://localhost/_capacitor_file_/tmp/photo.jpg" }),
        chooseFromGallery: async () => ({ results: [{ webPath: "capacitor://localhost/_capacitor_file_/tmp/big.jpg" }] })
      },
      scanner: { scanDocument: async () => ({ status: "cancel" }) }
    }),
    fileUrl: (path) => `capacitor://localhost/_capacitor_file_${path}`,
    fetchImpl: read,
    now: () => 7
  });
  const refused = [];
  const { runtime, uppy } = runtimeWith(nativeSource, refused);
  assert.deepEqual(runtime.nativeSources, ["camera", "photos", "scan"], "no document picker: its plugin is not installed");

  assert.equal(await runtime.pickFrom("camera"), 1);
  assert.deepEqual(uppy().files.map((file) => [file.name, file.type, file.source]), [["photo-7.jpg", "image/jpeg", "native"]]);
  assert.equal(uppy().dashboard.opened, 1, "the same editor and upload follow");

  assert.equal(await runtime.pickFrom("photos"), 0);
  assert.deepEqual(refused, ["size"], "a photo over the field's limit is refused as on the web");
  assert.equal(await runtime.pickFrom("scan"), 0, "a cancelled scan adds nothing");
  assert.equal(uppy().dashboard.opened, 1);
});

test("on the web the field has no native sources, and the document picker reads a picked file's own data", async (t) => {
  withWindow(t);
  assert.deepEqual(runtimeWith(undefined, []).runtime.nativeSources, []);
  const picked = [];
  const nativeSource = createNativeSource({
    plugins: plugins({ filePicker: { pickFiles: async (options) => { picked.push(options); return { files: [{ name: "id.jpg", mimeType: "image/jpeg", size: 4, blob: new Blob(["jpeg"], { type: "image/jpeg" }) }] }; } } }),
    fileUrl: String,
    fetchImpl: read,
    now: () => 1
  });
  const { runtime, uppy } = runtimeWith(nativeSource, []);
  assert.equal(await runtime.pickFrom("files"), 1);
  assert.deepEqual(picked, [{ types: ["image/jpeg"], limit: 1 }], "only the types the field takes, one file");
  assert.equal(uppy().files[0].name, "id.jpg");
  assert.deepEqual(await nativeSource.pick("camera"), [], "a source the app lacks picks nothing");
});

test("a phone source that fails, other than the person cancelling, says so in the person's words", async () => {
  const denied = async () => { throw new Error("User denied access to camera"); };
  const source = createNativeSource({
    plugins: plugins({
      camera: { takePhoto: denied, chooseFromGallery: denied },
      scanner: { scanDocument: async () => { throw new Error("ML Kit module unavailable"); } },
      filePicker: { pickFiles: async () => { throw new Error("Activity result null"); } }
    }),
    fileUrl: (path) => path,
    fetchImpl: read,
    now: () => 1
  });
  await assert.rejects(source.pick("camera"), { message: "The camera didn't open. Allow this app to use it in the device's settings, then try again." });
  await assert.rejects(source.pick("photos"), { message: "Your photos didn't open. Allow this app to use them in the device's settings, then try again." });
  await assert.rejects(source.pick("scan"), { message: "The document scanner didn't open. Try again." });
  await assert.rejects(source.pick("files"), { message: "Your files didn't open. Try again." });
});

test("a managed image, such as an avatar, offers the phone's sources and adds the picked file to its upload", async (t) => {
  withWindow(t);
  const nativeSource = createNativeSource({
    plugins: plugins({ camera: { takePhoto: async () => ({ webPath: "capacitor://localhost/_capacitor_file_/tmp/photo.jpg" }), chooseFromGallery: async () => ({ results: [] }) } }),
    fileUrl: (path) => `capacitor://localhost/_capacitor_file_${path}`,
    fetchImpl: read,
    now: () => 3
  });
  let uppy = null;
  const feedback = [];
  const managed = (uploadEndpoint) => createManagedImageAssetRuntime({
    uploadEndpoint,
    resolveRequestHeaders: async () => ({}),
    onUploadSuccess() {},
    reportFeedback: (event) => feedback.push(event.message),
    messages: { endpointUnavailable: "No upload address." },
    uploadOptions: {
      maxUploadBytes: 1024,
      allowedMimeTypes: ["image/jpeg"],
      nativeSource,
      dependencies: { UppyClass: class extends RestrictingUppy { constructor(o) { super(o); uppy = this; } }, DashboardPlugin: {}, ImageEditorPlugin: {}, CompressorPlugin: {}, XHRUploadPlugin: {} }
    }
  });

  const runtime = managed("/api/settings/profile/avatar");
  assert.deepEqual(runtime.nativeSources, ["camera", "photos"]);
  assert.equal(await runtime.pickFrom("camera"), 1);
  assert.deepEqual(uppy.files.map((file) => [file.name, file.source]), [["photo-3.jpg", "native"]]);
  assert.equal(uppy.dashboard.opened, 1, "the same editor and upload follow");

  assert.equal(await managed("").pickFrom("camera"), 0, "no upload address, nothing picked");
  assert.deepEqual(feedback, ["No upload address."]);
});
