import { CLIENT_GUIDE_URL, compactText, createReporter, ruleMeta, unwrapChain } from "../support.js";
import { calleeName, isServerPathLiteral, joinsServerPath } from "../serverPaths.js";

// A server path ("/api/...") is resolved by http-web: its HTTP client takes it as a request's path, and serverUrl,
// signedUrl and frameUrl turn it into an address. Handed to the browser as it is, the path names the page's own site,
// which inside a Capacitor app is the app, not the server. This rule reports a server path written in the code that
// goes to the browser directly: navigating to it (location.assign, location.replace, window.open, assigning
// location, href, src or action), resolving it with new URL, giving it to setAttribute, or joining it to an
// address by hand (`${origin}/api/...`, origin + "/api/...").

const ADDRESS_PROPERTIES = new Set(["href", "src", "action", "location", "poster", "formAction"]);
const NAVIGATIONS = new Set(["assign", "replace", "open"]);
const ADDRESS_ATTRIBUTES = new Set(["href", "src", "action", "poster", "formaction", "data"]);

// Where a server path goes when the browser is handed it, as words for the message; "" when it goes to code that
// resolves it (a request, serverUrl, a constant, an argument).
function browserUse(node) {
  const parent = node.parent;
  if (parent?.type === "BinaryExpression" && parent.operator === "+" && parent.right === node) {
    return "joined to an address by hand";
  }
  if (parent?.type === "AssignmentExpression" && parent.right === node) {
    const target = unwrapChain(parent.left);
    if (target.type === "Identifier" && target.name === "location") {
      return "assigned to location";
    }
    if (target.type === "MemberExpression" && !target.computed && ADDRESS_PROPERTIES.has(target.property.name)) {
      return `assigned to ${target.property.name}`;
    }
    return "";
  }
  if (parent?.type === "NewExpression" && parent.arguments[0] === node && parent.callee.type === "Identifier" &&
    parent.callee.name === "URL") {
    return "resolved with new URL";
  }
  if (parent?.type === "CallExpression" && parent.arguments.includes(node)) {
    const name = calleeName(parent);
    if (NAVIGATIONS.has(name) && parent.arguments[0] === node) {
      return `given to ${name}()`;
    }
    const attribute = parent.arguments[0];
    if (name === "setAttribute" && parent.arguments[1] === node && attribute?.type === "Literal" &&
      ADDRESS_ATTRIBUTES.has(String(attribute.value).toLowerCase())) {
      return `set as ${attribute.value}`;
    }
  }
  return "";
}

const noServerPathString = Object.freeze({
  meta: ruleMeta("Report a server path handed to the browser instead of to http-web, which resolves it.", {
    browserPath: "{{path}} is {{use}}: the browser resolves it against the page's site, which inside an app is the app, not the server. Pass it to serverUrl() (or signedUrl() where the browser fetches it without credentials), or request it with http-web's HTTP client."
  }, "server-paths", CLIENT_GUIDE_URL),
  create(context) {
    const sourceCode = context.sourceCode;
    const report = createReporter(context, "no-server-path-string");

    function check(node) {
      const use = joinsServerPath(node) ? "joined to an address by hand" : isServerPathLiteral(node) ? browserUse(node) : "";
      if (use) {
        report(node, "no-server-path-string", "browserPath", { path: compactText(sourceCode, node), use });
      }
    }

    return {
      Literal: check,
      TemplateLiteral: check
    };
  }
});

export { noServerPathString };
