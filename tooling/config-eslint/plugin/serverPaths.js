// What the client network rules read as an address on the application's own server: a string or a template whose text
// starts with `/api`, the prefix every JSKIT route serves under.

const SERVER_PATH = /^\/api(?:[/?#]|$)/u;

// http-web's helpers that turn a server path into an address that works on the web and inside an app.
const SERVER_ADDRESS_HELPERS = new Set(["serverUrl", "signedUrl", "frameUrl"]);

// Whether a node is a server path written in the code: "/api/...", or `/api/${id}` (its first text).
function isServerPathLiteral(node) {
  if (node?.type === "Literal" && typeof node.value === "string") {
    return SERVER_PATH.test(node.value);
  }
  return node?.type === "TemplateLiteral" && SERVER_PATH.test(node.quasis[0]?.value.cooked || "");
}

// Whether a template literal writes a server path after an expression, joining it to an address by hand:
// `${origin}/api/...`.
function joinsServerPath(node) {
  return node?.type === "TemplateLiteral" &&
    node.quasis.some((quasi, index) => index > 0 && SERVER_PATH.test(quasi.value.cooked || ""));
}

// The name a call's callee ends in: `serverUrl` for `serverUrl(...)` and `http.serverUrl(...)`.
function calleeName(call) {
  const callee = call?.callee?.type === "ChainExpression" ? call.callee.expression : call?.callee;
  if (callee?.type === "Identifier") {
    return callee.name;
  }
  return callee?.type === "MemberExpression" && !callee.computed ? callee.property.name : "";
}

export { SERVER_ADDRESS_HELPERS, SERVER_PATH, calleeName, isServerPathLiteral, joinsServerPath };
