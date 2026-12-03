import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import { noServerPathString } from "../plugin/rules/noServerPathString.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({ languageOptions: { ecmaVersion: "latest", sourceType: "module" } });
const error = (path, use) => ({ messageId: "browserPath", data: { path, use } });

tester.run("jskit/no-server-path-string", noServerPathString, {
  valid: [
    // A request's path, a constant, a list's endpoint: http-web resolves them.
    "import { getHttpWebClient } from \"@jskit-ai/http-web/client\";\nexport const remove = (id) => getHttpWebClient().request(`/api/items/${id}`, { method: \"DELETE\" });",
    "export const PATHS = Object.freeze({ ITEMS: \"/api/items\" });",
    // Through serverUrl, then to the browser.
    "import { serverUrl } from \"@jskit-ai/http-web/client\";\nexport const download = (id) => window.location.assign(serverUrl(`/api/invoices/${id}/pdf`));",
    // A page path, and a path that only starts with api.
    "export const go = () => window.location.assign(\"/settings\");",
    "export const go = () => window.location.assign(\"/apiary\");",
    "// readable-check: allow no-server-path-string - platform object: the server's OAuth start redirects this page to the provider\nexport const link = (provider) => window.location.assign(`/api/oauth/${provider}/start`);"
  ],
  invalid: [
    { code: "export const link = (provider) => window.location.assign(`/api/oauth/${provider}/start`);", errors: [error("`/api/oauth/${provider}/start`", "given to assign()")] },
    { code: "export const open = () => window.open(\"/api/report\");", errors: [error("\"/api/report\"", "given to open()")] },
    { code: "export function show(image, id) {\n  image.src = `/api/photos/${id}`;\n}", errors: [error("`/api/photos/${id}`", "assigned to src")] },
    { code: "export function leave() {\n  window.location = \"/api/logout\";\n}", errors: [error("\"/api/logout\"", "assigned to location")] },
    { code: "export const address = () => new URL(\"/api/items\", window.location.origin);", errors: [error("\"/api/items\"", "resolved with new URL")] },
    { code: "export const show = (link) => link.setAttribute(\"href\", \"/api/export\");", errors: [error("\"/api/export\"", "set as href")] },
    { code: "export const address = (origin, id) => `${origin}/api/items/${id}`;", errors: [error("`${origin}/api/items/${id}`", "joined to an address by hand")] },
    { code: "export const address = (origin) => origin + \"/api/items\";", errors: [error("\"/api/items\"", "joined to an address by hand")] }
  ]
});
