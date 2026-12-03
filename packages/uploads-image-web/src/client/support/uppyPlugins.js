// A plugin's name finds nothing once the Uppy instance has removed it, or when dashboardOptions gave it another id.

/** @param {import("../types.js").ImageUppy} uppy */
function closeDashboard(uppy) {
  const dashboard = uppy.getPlugin("Dashboard");
  if (dashboard) {
    dashboard.closeModal();
  }
}

/** @param {import("../types.js").ImageUppy} uppy */
function stopImageEditor(uppy) {
  const imageEditor = uppy.getPlugin("ImageEditor");
  if (imageEditor) {
    imageEditor.stop();
  }
}

/**
 * Adds files a native source answered (the camera, the photo picker, a scan, the document picker) to the field's
 * Uppy, which checks them against the field's restrictions as it checks a file chosen on the web. Answers how many it
 * took: one refused (too large, the wrong type, one too many) is reported through "restriction-failed".
 * @param {import("../types.js").ImageUppy} uppy
 * @param {ReadonlyArray<File>} files
 */
function addNativeFiles(uppy, files) {
  let added = 0;
  for (const file of files) {
    try {
      uppy.addFile({ name: file.name, type: file.type, data: file, source: "native" });
      added += 1;
    } catch {
      // Uppy has emitted "restriction-failed" for it, which the field shows.
    }
  }
  return added;
}

export { addNativeFiles, closeDashboard, stopImageEditor };
