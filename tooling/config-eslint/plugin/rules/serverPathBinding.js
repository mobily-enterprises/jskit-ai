import { CLIENT_GUIDE_URL, compactText, createReporter, ruleMeta } from "../support.js";
import { SERVER_ADDRESS_HELPERS, SERVER_PATH, calleeName, isServerPathLiteral } from "../serverPaths.js";

// An element's src, href, action, poster or data names an address the browser loads by itself, with the page's
// cookies on the web only and nothing at all inside a Capacitor app, whose page is on another site. A server path in
// one of them goes through serverUrl() (a public address), or signedUrl() / frameUrl() (one the browser loads without
// the page's credentials). This rule reports a template attribute that names a server path any other way: written as
// it is (src="/api/..."), or bound to an expression that holds a server path outside those helpers.

const ADDRESS_ATTRIBUTES = new Set(["src", "href", "action", "poster", "data", "formaction", "srcset"]);

// The attribute's name, plain (`src`) or bound (`:src`, `v-bind:src`); "" for another directive.
function addressName(attribute) {
  if (!attribute.directive) {
    return attribute.key.rawName || attribute.key.name;
  }
  const argument = attribute.key.argument;
  return attribute.key.name.name === "bind" && argument?.type === "VIdentifier" ? argument.rawName || argument.name : "";
}

const serverPathBinding = Object.freeze({
  meta: ruleMeta("Report a template address attribute that names a server path outside serverUrl(), signedUrl() or frameUrl().", {
    plainPath: "{{name}}=\"{{path}}\" names a server path the browser loads as it is: inside an app it reaches the app, not the server. Bind it to serverUrl('{{path}}'), or signedUrl() / frameUrl() when the server checks who asks.",
    boundPath: ":{{name}} holds {{path}} outside serverUrl(), signedUrl() or frameUrl(): inside an app the browser loads it from the app, not the server. Wrap the path in one of them."
  }, "server-addresses-in-templates", CLIENT_GUIDE_URL),
  create(context) {
    const sourceCode = context.sourceCode;
    const report = createReporter(context, "server-path-binding");
    if (!sourceCode.ast.templateBody) {
      return {};
    }
    const visitorKeys = sourceCode.visitorKeys;

    // The first server path in a bound expression that no address helper wraps, or null.
    function unwrappedPath(expression) {
      let found = null;
      function visit(node, wrapped) {
        if (found || !node || typeof node.type !== "string") {
          return;
        }
        if (!wrapped && isServerPathLiteral(node)) {
          found = node;
          return;
        }
        const inside = wrapped || (node.type === "CallExpression" && SERVER_ADDRESS_HELPERS.has(calleeName(node)));
        for (const key of visitorKeys[node.type] || []) {
          const value = node[key];
          for (const child of Array.isArray(value) ? value : [value]) {
            visit(child, inside);
          }
        }
      }
      visit(expression, false);
      return found;
    }

    return sourceCode.parserServices.defineTemplateBodyVisitor({
      VAttribute(attribute) {
        const name = addressName(attribute).toLowerCase();
        if (!ADDRESS_ATTRIBUTES.has(name)) {
          return;
        }
        if (!attribute.directive) {
          const value = attribute.value?.value || "";
          if (SERVER_PATH.test(value)) {
            report(attribute, "server-path-binding", "plainPath", { name, path: value });
          }
          return;
        }
        const expression = attribute.value?.expression;
        const path = expression ? unwrappedPath(expression) : null;
        if (path) {
          report(attribute, "server-path-binding", "boundPath", { name, path: compactText(sourceCode, path) });
        }
      }
    });
  }
});

export { serverPathBinding };
