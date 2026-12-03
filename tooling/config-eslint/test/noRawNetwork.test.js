import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import { noRawNetwork } from "../plugin/rules/noRawNetwork.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({ languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: { window: "readonly", navigator: "readonly" } } });
const HELPERS = Object.freeze({
  fetch: "getHttpWebClient().request(path) from @jskit-ai/http-web/client",
  EventSource: "openEventStream(path) from @jskit-ai/http-web/client",
  WebSocket: "openWebSocket(path) from @jskit-ai/http-web/client",
  XMLHttpRequest: "getHttpWebClient().request(path) from @jskit-ai/http-web/client",
  sendBeacon: "getHttpWebClient().request(path, { method: \"POST\", keepalive: true }) from @jskit-ai/http-web/client"
});
const error = (name) => ({ messageId: "rawNetwork", data: { name, helper: HELPERS[name] } });

tester.run("jskit/no-raw-network", noRawNetwork, {
  valid: [
    // http-web's helpers.
    "import { getHttpWebClient, openEventStream } from \"@jskit-ai/http-web/client\";\nexport async function load(id) {\n  openEventStream(`/api/imports/${id}/events`);\n  return getHttpWebClient().request(`/api/imports/${id}`);\n}",
    // A collaborator named fetch, received or declared, is no global.
    "export function createLoader({ fetch }) {\n  return () => fetch(\"/api/items\");\n}",
    "const fetch = (path) => path;\nexport const load = () => fetch(\"/api/items\");",
    // Asking whether it exists reaches nothing.
    "export const canStream = typeof EventSource === \"function\";",
    // Another member of window or navigator.
    "export const width = window.innerWidth + navigator.language.length;",
    // The exception, as JSKIT's helpers carry it.
    "// readable-check: allow no-raw-network - platform object: the browser's EventSource every stream opens\nexport const open = (url) => new EventSource(url);"
  ],
  invalid: [
    {
      // The whole message: the helper http-web exports, and the guide section that explains it.
      code: "export const load = () => fetch(\"/api/items\");",
      errors: [{
        message: "fetch reaches the server on the web only: inside an app the page is on another site, with no cookie and no token. " +
          "Use getHttpWebClient().request(path) from @jskit-ai/http-web/client. " +
          "See https://mobily-enterprises.github.io/jskit-ai/guide/framework/client-features#network-calls"
      }]
    },
    { code: "export function open(url) {\n  return [new EventSource(url), new WebSocket(url), new XMLHttpRequest()];\n}", errors: [error("EventSource"), error("WebSocket"), error("XMLHttpRequest")] },
    { code: "export function createLoader({ request = globalThis.fetch } = {}) {\n  return request;\n}", errors: [error("fetch")] },
    { code: "export const open = (url) => new window.WebSocket(url);", errors: [error("WebSocket")] },
    { code: "export const leave = () => navigator.sendBeacon(\"/api/visits\");", errors: [error("sendBeacon")] },
    { code: "export const leave = () => window.navigator.sendBeacon(\"/api/visits\");", errors: [error("sendBeacon")] },
    {
      // A reason prefix names what is true of the code; an exception for another rule excuses nothing here.
      code: "// readable-check: allow module-state - shared resource: one stream\nexport const open = (url) => new EventSource(url);",
      errors: [error("EventSource")]
    }
  ]
});
