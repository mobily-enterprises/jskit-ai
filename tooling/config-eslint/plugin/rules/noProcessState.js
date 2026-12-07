import { createReporter, moduleDeclarations, ruleMeta } from "../support.js";

// `new Map(…)` and `new Set(…)`. A WeakMap or WeakSet is keyed by objects that die with their request, so it is not one.
const KEYED_COLLECTIONS = new Set(["Map", "Set"]);
// The calls that change a Map, a Set or an array in place.
const MUTATING_METHODS = new Set([
  "set", "add", "delete", "clear",
  "push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin"
]);
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

// "Map" or "Set" for `new Map(…)` or `new Set(…)`, "array" or "object" for a literal, "" for any other value (a frozen
// one included).
function collectionKind(init) {
  if (init?.type === "NewExpression" && init.callee.type === "Identifier" && KEYED_COLLECTIONS.has(init.callee.name)) {
    return init.callee.name;
  }
  if (init?.type === "ArrayExpression") {
    return "array";
  }
  return init?.type === "ObjectExpression" ? "object" : "";
}

// Whether a reference to a collection changes it: a mutating method called on it or on a member of it
// (`tickets.set(…)`, `state.items.push(…)`), a member written, incremented or deleted (`byId[id] = row`), or the
// collection handed to Object.assign as its target.
function mutates(identifier) {
  let top = identifier;
  while (top.parent?.type === "MemberExpression" && top.parent.object === top) {
    top = top.parent;
  }
  const parent = top.parent;
  if (top === identifier) {
    return parent?.type === "CallExpression" && parent.arguments[0] === identifier && parent.callee.type === "MemberExpression" &&
      parent.callee.object.name === "Object" && parent.callee.property.name === "assign";
  }
  if (parent?.type === "CallExpression" && parent.callee === top) {
    return !top.computed && MUTATING_METHODS.has(top.property.name);
  }
  return (parent?.type === "AssignmentExpression" && parent.left === top) || parent?.type === "UpdateExpression" ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete");
}

// Whether a node stands inside a function, so it runs after the module has loaded.
function inFunction(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (FUNCTION_TYPES.has(parent.type)) {
      return true;
    }
  }
  return false;
}

// Whether a function changes the collection a declarator declares, after the module has loaded. A table the module's
// own top-level statements fill while it loads is built from code.
function changedLater(context, declarator) {
  const [variable] = context.sourceCode.getDeclaredVariables(declarator);
  return (variable?.references || []).some((reference) => reference.identifier !== declarator.id &&
    inFunction(reference.identifier) && mutates(reference.identifier));
}

// Every JSKIT app runs as several copies behind a load balancer with no sticky routing, so a collection one copy keeps
// in module scope and fills while it serves requests is state the other copies never see. A module-level Map, Set,
// array or object literal is reported when it is declared with `let` or `var`, or when a function in the module
// changes it; frozen values, tables filled while the module loads, lookup tables nothing changes, and WeakMaps and
// WeakSets are not. A create*/build* factory's own collections are not read: most belong to one call, one child
// process or one boot-time registry, and the code alone cannot tell them from state a later request must find.
const noProcessState = Object.freeze({
  meta: ruleMeta("Disallow server state kept in one process's memory: a module-level Map, Set, array or object that is " +
    "reassignable or that the module changes.", {
    processState: "{{name}} is a module-level {{kind}} kept in this process's memory. Every JSKIT app is multi-instance, with no " +
      "sticky routing, so keep state a later request must find (a ticket, a session, a user's or a token's state) in the database " +
      "or another shared store. Only truly per-process data (a cache built from code, a registry filled at boot, a per-process " +
      "connection pool) stays, with \"// readable-check: allow no-process-state - per-process: <what it is>\" above it."
  }, "multi-instance-state"),
  create(context) {
    const report = createReporter(context, "no-process-state");
    return {
      Program(program) {
        for (const declaration of moduleDeclarations(program)) {
          const statement = declaration.parent.type === "ExportNamedDeclaration" ? declaration.parent : declaration;
          for (const declarator of declaration.declarations) {
            const kind = collectionKind(declarator.init);
            if (!kind || declarator.id.type !== "Identifier" || (declaration.kind === "const" && !changedLater(context, declarator))) {
              continue;
            }
            const site = declaration.declarations.length === 1 ? statement : declarator;
            report(site, "no-process-state", "processState", { name: declarator.id.name, kind });
          }
        }
      }
    };
  }
});

export { noProcessState };
