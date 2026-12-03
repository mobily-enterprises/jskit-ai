// The `uploads.nativeSource` interface: where an upload field's files come from inside a phone app. The camera and the
// system photo picker (@capacitor/camera, "Camera"; the picker needs no full library permission), document scanning
// (@capgo/capacitor-document-scanner, "DocumentScanner": VisionKit on iOS, ML Kit on Android) and the document picker
// (@capgo/capacitor-file-picker, "CapgoFilePicker"). Each answers ordinary File objects, so the field validates and
// uploads them exactly as it does a file chosen on the web. A source whose plugin the app has not installed is absent.

import { createTextError } from "../i18n.js";

// The camera plugin's MediaTypeSelection.Photo.
const PHOTOS_ONLY = 0;

/**
 * @typedef {"camera" | "photos" | "scan" | "files"} NativeSourceKind
 * @typedef {object} NativeSource
 * @property {boolean} available
 * @property {ReadonlyArray<NativeSourceKind>} sources The sources this app has, in the order a field offers them.
 * @property {(source: NativeSourceKind, options?: { accept?: ReadonlyArray<string>, multiple?: boolean }) => Promise<File[]>} pick
 *   The files the person chose; none when they cancelled.
 */

/** @type {NativeSource} */
const NO_NATIVE_SOURCE = Object.freeze({
  available: false,
  sources: Object.freeze([]),
  pick: async () => []
});

// readable-check: allow module-state - shared resource: every upload field on the page reads the one native source
let pageNativeSource = NO_NATIVE_SOURCE;

/** Sets the page's native source; inside an app UploadsNativeSourceProvider does it. */
function configureNativeSource(source) {
  pageNativeSource = source || NO_NATIVE_SOURCE;
  return pageNativeSource;
}

/** The page's native source: NO_NATIVE_SOURCE on the web. */
function getNativeSource() {
  return pageNativeSource;
}

/** Whether a plugin's error is the person cancelling, which chooses nothing rather than failing. */
function cancelled(error) {
  return /cancel/iu.test(String(error?.message || error || ""));
}

// What the person reads when a source fails other than by their cancelling (most often a permission they refused).
const FAILED = Object.freeze({
  camera: "jskit.uploads.nativeSource.cameraFailed",
  photos: "jskit.uploads.nativeSource.photosFailed",
  scan: "jskit.uploads.nativeSource.scanFailed",
  files: "jskit.uploads.nativeSource.filesFailed"
});

const extensionOf = (type) => ({ "image/png": "png", "image/heic": "heic", "application/pdf": "pdf" })[type] || "jpg";

/**
 * @param {object} options
 * @param {{ camera: object | null, scanner: object | null, filePicker: object | null }} options.plugins The installed
 *   plugins, each null when the app has not installed it.
 * @param {(path: string) => string} options.fileUrl A native file path as a URL the page can read (Capacitor's convertFileSrc).
 * @param {typeof fetch} options.fetchImpl
 * @param {() => number} options.now
 * @returns {NativeSource}
 */
function createNativeSource({ plugins, fileUrl, fetchImpl, now }) {
  const sources = Object.freeze([
    ...(plugins.camera ? ["camera", "photos"] : []),
    ...(plugins.scanner ? ["scan"] : []),
    ...(plugins.filePicker ? ["files"] : [])
  ]);
  if (!sources.length) return NO_NATIVE_SOURCE;

  /** A file the plugin left at `url` (a page URL or a native path), read into a File. */
  async function fileAt(url, name, fallbackType) {
    const readable = /^(?:https?|blob|data|capacitor):/iu.test(url) ? url : fileUrl(url);
    const blob = await (await fetchImpl(readable)).blob();
    const type = blob.type || fallbackType;
    return new File([blob], name || `file-${now()}.${extensionOf(type)}`, { type });
  }

  const pickers = {
    async camera() {
      const photo = await plugins.camera.takePhoto({ quality: 90, correctOrientation: true });
      return [await fileAt(photo.webPath || photo.uri, `photo-${now()}.jpg`, "image/jpeg")];
    },
    async photos({ multiple }) {
      const { results } = await plugins.camera.chooseFromGallery({ mediaType: PHOTOS_ONLY, allowMultipleSelection: multiple, limit: multiple ? 0 : 1 });
      return Promise.all(results.map((photo, index) => fileAt(photo.webPath || photo.uri, `photo-${now()}-${index + 1}.jpg`, "image/jpeg")));
    },
    async scan({ multiple }) {
      const scanned = await plugins.scanner.scanDocument({ responseType: "imageFilePath", maxNumDocuments: multiple ? 24 : 1 });
      if (scanned.status === "cancel") return [];
      return Promise.all((scanned.scannedImages || []).map((path, index) => fileAt(path, `scan-${now()}-${index + 1}.jpg`, "image/jpeg")));
    },
    async files({ accept, multiple }) {
      const { files } = await plugins.filePicker.pickFiles({ ...(accept.length ? { types: [...accept] } : {}), limit: multiple ? 0 : 1 });
      return Promise.all(files.map((file) => (file.blob
        ? new File([file.blob], file.name, { type: file.mimeType })
        : fileAt(file.path, file.name, file.mimeType))));
    }
  };

  async function pick(source, { accept = [], multiple = false } = {}) {
    if (!sources.includes(source)) return [];
    try {
      return await pickers[source]({ accept, multiple });
    } catch (error) {
      if (cancelled(error)) return [];
      throw createTextError(FAILED[source]);
    }
  }

  return Object.freeze({
    available: true,
    sources,
    pick
  });
}

export { NO_NATIVE_SOURCE, configureNativeSource, createNativeSource, getNativeSource };

