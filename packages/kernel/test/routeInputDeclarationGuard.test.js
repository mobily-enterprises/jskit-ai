import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";

// The kernel builds a route's `request.input` from the sections it declares (`body`, `query`, `params`), so a handler
// that reads `request.input.params` on a route that declares none reads nothing: with no section declared there is no
// `request.input` at all, and every request answers 500 (push-core's device removal did). This guard reads every route
// file's source: a handler passed to `register(method, path, options, handler)` reads only the sections its options
// declare, and a read elsewhere in a file that registers routes (a helper closure building a handler's input) needs its
// section declared somewhere in that file. A read through `request.input?.` is left alone: it expects no input.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PACKAGES_ROOT = path.join(REPO_ROOT, "packages");
const SOURCE_SCOPE = /\/src\/server\/|\/templates\/src\/local-package\/server\//u;
const SECTIONS = new Set(["body", "query", "params"]);

async function listSourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listSourceFiles(absolute)));
    else if (/\.m?js$/u.test(entry.name) && !/\.test\.m?js$/u.test(entry.name) && SOURCE_SCOPE.test(absolute.split(path.sep).join("/"))) files.push(absolute);
  }
  return files;
}

function walk(node, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc") continue;
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit));
    else if (value && typeof value.type === "string") walk(value, visit);
  }
}

const isMember = (node) => node?.type === "MemberExpression" || node?.type === "OptionalMemberExpression";
const keyName = (property) => property.key?.name ?? property.key?.value;

/** The sections a route's options declare, or null when they come from something this guard cannot read. */
function declaredSections(options, objects) {
  if (!options) return new Set();
  const value = options.type === "Identifier" ? objects.get(options.name) : options;
  if (!value) return null;
  const branches = value.type === "ConditionalExpression" ? [value.consequent, value.alternate]
    : value.type === "LogicalExpression" ? [value.right]
      // A route contract builder, `createJsonApiResourceRouteContract({ body, ... })`, keeps the sections it is given.
      : value.type === "CallExpression" && value.arguments[0]?.type === "ObjectExpression" ? [value.arguments[0]]
        : [value];
  const sections = new Set();
  for (const branch of branches) {
    if (branch.type !== "ObjectExpression") return null;
    for (const property of branch.properties) {
      if (property.type === "ObjectProperty") sections.add(keyName(property));
      else {
        const spread = declaredSections(property.argument, objects);
        if (spread === null) return null;
        spread.forEach((section) => sections.add(section));
      }
    }
  }
  return sections;
}

/** Each `<name>.input.<section>` read in `node`, without `?.` after `input`, with its line. */
function inputReads(node) {
  const reads = [];
  walk(node, (each) => {
    if (isMember(each) && !each.optional && !each.computed && SECTIONS.has(each.property.name) && isMember(each.object)
      && !each.object.computed && each.object.property.name === "input") {
      reads.push({ section: each.property.name, line: each.loc.start.line, node: each });
    }
  });
  return reads;
}

/**
 * A route's registration: `router.register(method, path, options, handler)` or `register(method, path, handler)`, or
 * a package's own `route(method, path, options, handler)` passing them on unchanged (crud-core's).
 */
function isRouteCall(node) {
  if (node.type !== "CallExpression" || !/Function/u.test(node.arguments.at(-1)?.type || "")) return false;
  const name = isMember(node.callee) ? node.callee.property.name : node.callee.name;
  return node.arguments.length === 4 ? ["register", "route"].includes(name) : node.arguments.length === 3 && name === "register";
}

async function violationsIn(absolutePath) {
  const source = await readFile(absolutePath, "utf8");
  if (!/\.input\.(body|query|params)\b/u.test(source) || !/\.register\(/u.test(source)) return [];
  const ast = parse(source, { sourceType: "module", plugins: ["importAttributes"] });
  const objects = new Map();
  const keys = new Set();
  walk(ast, (node) => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) objects.set(node.id.name, node.init);
    if (node.type === "ObjectProperty") keys.add(keyName(node));
  });
  const relative = path.relative(REPO_ROOT, absolutePath);
  const checked = new Set();
  const violations = [];
  walk(ast, (node) => {
    if (!isRouteCall(node)) return;
    const handler = node.arguments.at(-1);
    const declared = declaredSections(node.arguments.length === 4 ? node.arguments[2] : null, objects);
    for (const read of inputReads(handler)) {
      checked.add(read.node);
      if (declared !== null && !declared.has(read.section) && !declared.has("input")) {
        violations.push(`${relative}:${read.line} reads request.input.${read.section}, which its route does not declare`);
      }
    }
  });
  for (const read of inputReads(ast)) {
    if (!checked.has(read.node) && !keys.has(read.section)) {
      violations.push(`${relative}:${read.line} reads request.input.${read.section}, which no route in the file declares`);
    }
  }
  return violations;
}

test("route handlers read only the request.input sections their routes declare", async () => {
  const violations = [];
  for (const file of await listSourceFiles(PACKAGES_ROOT)) violations.push(...(await violationsIn(file)));
  assert.deepEqual(violations, [], `A route reads an input section it does not declare:\n${violations.join("\n")}`);
});
