import { CLIENT_GUIDE_URL, createReporter, ruleMeta } from "../support.js";

// Client code reaches the application's server through http-web: its HTTP client for requests, openEventStream and
// openWebSocket for streams, signedUrl for an address. The browser's own network objects send the page's cookies on
// the web only: inside a Capacitor app the page is on another site, sends no cookie, and carries no app token, so a
// raw call works in the browser and fails on the phone. This rule reports the browser's network globals wherever
// client code reaches them: `fetch`, `EventSource`, `WebSocket`, `XMLHttpRequest`, the same names read from
// `globalThis`, `window` or `self`, and `navigator.sendBeacon`. The helpers that wrap them are exempt in JSKIT's own
// lint configuration; any other code that reaches something other than the app's server (a file on the device, the
// page's own address) carries a `readable-check: allow no-raw-network - platform object: ...` exception.

const NETWORK_GLOBALS = new Set(["fetch", "EventSource", "WebSocket", "XMLHttpRequest"]);
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self"]);
const HELPERS = Object.freeze({
  fetch: "getHttpWebClient().request(path) from @jskit-ai/http-web/client",
  EventSource: "openEventStream(path) from @jskit-ai/http-web/client",
  WebSocket: "openWebSocket(path) from @jskit-ai/http-web/client",
  XMLHttpRequest: "getHttpWebClient().request(path) from @jskit-ai/http-web/client",
  sendBeacon: "getHttpWebClient().request(path, { method: \"POST\", keepalive: true }) from @jskit-ai/http-web/client"
});

// The references in a module to a global name that nothing in the module declares: those ESLint resolved to a
// configured global, and those it left unresolved.
function globalReferences(globalScope, names) {
  const references = globalScope.through.filter((reference) => names.has(reference.identifier.name));
  for (const name of names) {
    const variable = globalScope.set.get(name);
    if (variable && variable.defs.length === 0) {
      references.push(...variable.references);
    }
  }
  return references;
}

const noRawNetwork = Object.freeze({
  meta: ruleMeta("Report the browser's network globals in client code, which reach the server on the web only.", {
    rawNetwork: "{{name}} reaches the server on the web only: inside an app the page is on another site, with no cookie and no token. Use {{helper}}."
  }, "network-calls", CLIENT_GUIDE_URL),
  create(context) {
    const sourceCode = context.sourceCode;
    const report = createReporter(context, "no-raw-network");
    const globalNames = new Set([...NETWORK_GLOBALS, ...GLOBAL_OBJECTS, "navigator"]);

    function reportName(node, name) {
      report(node, "no-raw-network", "rawNetwork", { name, helper: HELPERS[name] });
    }

    return {
      "Program:exit"(program) {
        for (const reference of globalReferences(sourceCode.getScope(program), globalNames)) {
          const identifier = reference.identifier;
          const parent = identifier.parent;
          // `typeof fetch` asks whether it exists; it reaches nothing.
          if (parent?.type === "UnaryExpression" && parent.operator === "typeof") {
            continue;
          }
          if (NETWORK_GLOBALS.has(identifier.name)) {
            reportName(identifier, identifier.name);
            continue;
          }
          const member = parent?.type === "MemberExpression" && parent.object === identifier && !parent.computed ? parent : null;
          if (!member) {
            continue;
          }
          const property = member.property.name;
          if (GLOBAL_OBJECTS.has(identifier.name) && NETWORK_GLOBALS.has(property)) {
            reportName(member, property);
            continue;
          }
          // navigator.sendBeacon, and window.navigator.sendBeacon.
          const navigatorMember = identifier.name === "navigator" ? member
            : GLOBAL_OBJECTS.has(identifier.name) && property === "navigator" && member.parent?.type === "MemberExpression" &&
              member.parent.object === member && !member.parent.computed ? member.parent : null;
          const beacon = identifier.name === "navigator" ? property === "sendBeacon" : navigatorMember?.property.name === "sendBeacon";
          if (beacon) {
            reportName(navigatorMember, "sendBeacon");
          }
        }
      }
    };
  }
});

export { noRawNetwork };
