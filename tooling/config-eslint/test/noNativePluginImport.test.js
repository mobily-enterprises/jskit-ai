import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import { noNativePluginImport } from "../plugin/rules/noNativePluginImport.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({ languageOptions: { ecmaVersion: "latest", sourceType: "module" } });
const APP_FILE = fileURLToPath(new URL("./fixtures/native-app/src/camera.js", import.meta.url));
const JSKIT_FILE = path.resolve(fileURLToPath(new URL("../../../packages/mobile-capacitor/src/client/native/appShell.js", import.meta.url)));
const error = (plugin) => ({ messageId: "nativePlugin", data: { plugin } });

tester.run("jskit/no-native-plugin-import", noNativePluginImport, {
  valid: [
    { code: "import { Camera } from \"@capacitor/camera\";\nexport { Camera };", filename: JSKIT_FILE },
    { code: "import { useMobile } from \"@jskit-ai/mobile-capacitor/client\";\nexport { useMobile };", filename: APP_FILE },
    { code: "import capacitorConfig from \"./capacitor.config.js\";\nexport { capacitorConfig };", filename: APP_FILE },
    {
      code: "// readable-check: allow no-native-plugin-import - platform object: the app's own Bluetooth scale, which no JSKIT interface wraps\nimport { BleClient } from \"@capacitor-community/bluetooth-le\";\nexport { BleClient };",
      filename: APP_FILE
    }
  ],
  invalid: [
    { code: "import { Camera } from \"@capacitor/camera\";\nexport { Camera };", filename: APP_FILE, errors: [error("@capacitor/camera")] },
    { code: "import { Capacitor } from \"@capacitor/core\";\nexport { Capacitor };", filename: APP_FILE, errors: [error("@capacitor/core")] },
    { code: "export const load = () => import(\"@capgo/capacitor-native-biometric\");", filename: APP_FILE, errors: [error("@capgo/capacitor-native-biometric")] },
    { code: "export { AppShortcuts } from \"@capawesome/capacitor-app-shortcuts\";", filename: APP_FILE, errors: [error("@capawesome/capacitor-app-shortcuts")] },
    { code: "export * from \"@capacitor-mlkit/document-scanner\";", filename: APP_FILE, errors: [error("@capacitor-mlkit/document-scanner")] },
    { code: "import { WidgetsBridgePlugin } from \"capacitor-widget-bridge\";\nexport { WidgetsBridgePlugin };", filename: APP_FILE, errors: [error("capacitor-widget-bridge")] }
  ]
});
