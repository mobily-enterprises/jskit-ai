import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { configureNativeSource, createNativeSource } from "./native/nativeSource.js";

/**
 * Inside a phone app, gives every upload field on the page the phone's own sources: the camera, the photo picker,
 * document scanning and the document picker, as far as the app installed their plugins. On the web it does nothing.
 */
const UploadsNativeSourceProvider = defineProvider({
  id: "uploads.native-source",
  optional: {
    mobile: "client.mobile"
  },
  /**
   * @param {{ mobile: { appShell: { native: boolean }, nativePlugin: <T>(name: string) => T | null, fileUrl: (path: string) => string } | null }} capabilities
   */
  setup({ mobile }) {
    if (mobile?.appShell?.native !== true) return {};
    configureNativeSource(createNativeSource({
      plugins: {
        camera: mobile.nativePlugin("Camera"),
        scanner: mobile.nativePlugin("DocumentScanner"),
        filePicker: mobile.nativePlugin("CapgoFilePicker")
      },
      fileUrl: mobile.fileUrl,
      // readable-check: allow no-raw-network - platform object: it reads a file the phone's plugin left on the device (mobile.fileUrl), never the server
      fetchImpl: (url) => globalThis.fetch(url),
      now: () => Date.now()
    }));
    return {};
  }
});

export { UploadsNativeSourceProvider };
