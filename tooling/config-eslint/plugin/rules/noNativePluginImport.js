import { CLIENT_GUIDE_URL, createReporter, ruleMeta } from "../support.js";
import { isJskitPackageFile } from "../packageSources.js";

// Each device capability has one JSKIT interface, registered as a client service (mobile.secureStore,
// uploads.nativeSource, push.device and the rest), which loads its plugin lazily, maps its answers to JSKIT's shapes and
// answers "unavailable" on the web. An application that imports a Capacitor plugin itself skips that: the page breaks
// on the web, the answers differ by plugin version, and the plugin's native code stays linked when the feature goes.
// This rule reports an import of a device plugin (`@capacitor/*`, `@capgo/*`, `@capawesome/*`, `@capacitor-mlkit/*`,
// `capacitor-widget-bridge`) outside JSKIT's own packages: static, dynamic, or re-exported.

const NATIVE_PLUGIN = /^(?:@capacitor\/|@capgo\/|@capawesome\/|@capacitor-mlkit\/|capacitor-widget-bridge(?:\/|$))/u;

const noNativePluginImport = Object.freeze({
  meta: ruleMeta("Report a device plugin imported outside JSKIT's packages, which wrap each one behind an interface.", {
    nativePlugin: "This imports {{plugin}} directly. Resolve the JSKIT interface that wraps it instead (mobile.secureStore, uploads.nativeSource, push.device, storePurchases.device, mobile.sharedStore and the rest), which works on the web too."
  }, "device-plugins", CLIENT_GUIDE_URL),
  create(context) {
    if (isJskitPackageFile(context.filename)) {
      return {};
    }
    const report = createReporter(context, "no-native-plugin-import");
    function check(source) {
      if (source?.type === "Literal" && typeof source.value === "string" && NATIVE_PLUGIN.test(source.value)) {
        report(source, "no-native-plugin-import", "nativePlugin", { plugin: source.value });
      }
    }
    return {
      ImportDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source)
    };
  }
});

export { noNativePluginImport };
