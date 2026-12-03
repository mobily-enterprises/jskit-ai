import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import { noServiceWorker } from "../plugin/rules/noServiceWorker.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({ languageOptions: { ecmaVersion: "latest", sourceType: "module" } });
const APP_FILE = fileURLToPath(new URL("./fixtures/native-app/src/offline.js", import.meta.url));
const PUSH_WEB_FILE = path.resolve(fileURLToPath(new URL("../../../packages/push-web/src/client/native/pushDevice.js", import.meta.url)));
const REGISTER = "export const install = () => navigator.serviceWorker.register(\"/sw.js\");";

tester.run("jskit/no-service-worker", noServiceWorker, {
  valid: [
    { code: REGISTER, filename: PUSH_WEB_FILE },
    { code: "export const ready = () => navigator.serviceWorker.ready;", filename: APP_FILE },
    { code: "export const add = (registry, item) => registry.register(item);", filename: APP_FILE }
  ],
  invalid: [
    { code: REGISTER, filename: APP_FILE, errors: [{ messageId: "serviceWorker" }] },
    { code: "export const install = () => window.navigator?.serviceWorker?.register(\"/offline.js\");", filename: APP_FILE, errors: [{ messageId: "serviceWorker" }] }
  ]
});
