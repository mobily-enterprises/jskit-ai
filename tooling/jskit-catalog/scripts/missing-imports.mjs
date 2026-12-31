import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "@babel/parser";
import { appSourceFiles } from "./data-access-files.mjs";
import { fileExists, toPosixPath } from "./files.mjs";
import { formatSkipped, lintSkipped } from "./lint-ignores.mjs";

// `jskit check`'s import part, which `jskit update` also runs after its install: every static import and re-export of
// an @jskit-ai/* specifier in the app's own source (the files data-access-files.mjs lists, but what the app's ESLint
// config ignores outside server source, as lint-ignores.mjs reads it) is resolved against the installed package as Node
// resolves it, through its package.json "exports" with Node's conditions, and each name it imports must be among the
// exports of the module it reaches. Node refuses to load a module whose import it cannot link ("does not provide an
// export named"), which no lint sees: the name is the package's, and only its installed release says what it exports.
//
// Modules are parsed, never run: their export declarations are read with @babel/parser, following `export * from`
// across files and packages. Linking them for real (node:vm's SourceTextModule) would need every module they import,
// third-party and CommonJS ones too, linked as Node links them; the export declarations alone say what a module
// exports. A name behind an `export * from` a CommonJS module, or one that does not resolve, is not judged, as only
// running that module would tell its names: such a name is counted, never reported.

const SCOPE = "@jskit-ai/";
// A package name, its subpath, and a query or fragment Vite reads off before it resolves the file (?raw, ?url, ?inline,
// ?worker, #...), which the package's "exports" never names.
const SPECIFIER = /^(@jskit-ai\/[^/?#]+)(\/[^?#]*)?([?#].*)?$/u;
const BARE_SPECIFIER = /^((?:@[^/]+\/)?[^/]+)(\/.*)?$/u;
// The conditions Node matches for an import, in the exports map's own order of keys.
const NODE_CONDITIONS = new Set(["node", "import", "module-sync", "default"]);
// The conditions TypeScript matches for an import's declarations.
const TYPE_CONDITIONS = new Set(["types", "node", "import", "default"]);
const TYPESCRIPT_FILE = /\.[cm]?ts$/u;
const VUE_FILE = /\.vue$/u;
const VUE_SCRIPT = /(<script\b([^>]*)>)([\s\S]*?)<\/script>/gu;
const TYPESCRIPT_LANG = /\blang\s*=\s*["']tsx?["']/u;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const blank = (text) => text.replace(/[^\n]/gu, " ");
const nameOf = (node) => (node.type === "StringLiteral" ? node.value : node.name);

/** A source's code, parsed as a module where it is one; null when it does not parse. */
function parseCode(code, { typescript = false, sourceType = "module" } = {}) {
  try {
    return parse(code, { sourceType, errorRecovery: true, plugins: typescript ? ["typescript"] : [] }).program;
  } catch {
    return null;
  }
}

// The code of an app file Node or Vite reads: a Vue component's <script> blocks, each with what comes before it blanked,
// so lines hold; any other file whole.
function appScripts(file, source) {
  if (!VUE_FILE.test(file)) return [{ code: source, typescript: TYPESCRIPT_FILE.test(file) }];
  return [...source.matchAll(VUE_SCRIPT)].map((match) => ({
    code: blank(source.slice(0, match.index + match[1].length)) + match[3],
    typescript: TYPESCRIPT_LANG.test(match[2])
  }));
}

// The static imports and re-exports of @jskit-ai/* specifiers in a module, each { specifier, line, names }, every name
// { name, line } that reaches Node: no type-only import or specifier, which TypeScript erases.
function jskitImports(program) {
  const imports = [];
  for (const node of program.body) {
    const reexport = (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source;
    if (node.type !== "ImportDeclaration" && !reexport) continue;
    if (!node.source.value.startsWith(SCOPE) || node.importKind === "type" || node.exportKind === "type") continue;
    const names = [];
    for (const specifier of node.specifiers || []) {
      if (specifier.importKind === "type" || specifier.exportKind === "type") continue;
      const line = specifier.loc.start.line;
      if (specifier.type === "ImportSpecifier") names.push({ name: nameOf(specifier.imported), line });
      else if (specifier.type === "ImportDefaultSpecifier") names.push({ name: "default", line });
      else if (specifier.type === "ExportSpecifier") names.push({ name: nameOf(specifier.local), line });
    }
    imports.push({ specifier: node.source.value, line: node.source.loc.start.line, names });
  }
  return imports;
}

// The names a binding pattern declares.
function patternNames(pattern) {
  if (!pattern) return [];
  if (pattern.type === "Identifier") return [pattern.name];
  if (pattern.type === "ObjectPattern") {
    return pattern.properties.flatMap((property) => patternNames(property.type === "RestElement" ? property.argument : property.value));
  }
  if (pattern.type === "ArrayPattern") return pattern.elements.flatMap(patternNames);
  if (pattern.type === "AssignmentPattern") return patternNames(pattern.left);
  if (pattern.type === "RestElement") return patternNames(pattern.argument);
  return [];
}

function declarationNames(declaration) {
  if (declaration.type === "VariableDeclaration") return declaration.declarations.flatMap(({ id }) => patternNames(id));
  if (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration" ||
    declaration.type === "TSEnumDeclaration") return declaration.id ? [declaration.id.name] : [];
  return [];
}

// A parsed module's own export names and the specifiers of its `export * from`; null when it has an export the
// declarations cannot name (TypeScript's `export =`).
function moduleExports(program) {
  const names = new Set();
  const stars = [];
  for (const node of program.body) {
    if (node.type === "TSExportAssignment") return null;
    if (node.exportKind === "type") continue;
    if (node.type === "ExportDefaultDeclaration") names.add("default");
    else if (node.type === "ExportAllDeclaration") {
      if (node.exported) names.add(nameOf(node.exported));
      else stars.push(node.source.value);
    } else if (node.type === "ExportNamedDeclaration") {
      if (node.declaration) for (const name of declarationNames(node.declaration)) names.add(name);
      for (const specifier of node.specifiers) {
        if (specifier.exportKind !== "type") names.add(nameOf(specifier.exported));
      }
    }
  }
  return { names, stars };
}

// The target an exports map entry gives under these conditions: a string, null when the entry excludes it, undefined
// when no condition matches.
function conditionalTarget(target, match, conditions) {
  if (typeof target === "string") return match === null ? target : target.replaceAll("*", match);
  if (Array.isArray(target)) {
    for (const entry of target) {
      const resolved = conditionalTarget(entry, match, conditions);
      if (typeof resolved === "string") return resolved;
    }
    return null;
  }
  if (isObject(target)) {
    for (const [condition, entry] of Object.entries(target)) {
      if (!conditions.has(condition)) continue;
      const resolved = conditionalTarget(entry, match, conditions);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  }
  return null;
}

// What a package's "exports" gives a subpath ("." or "./x"), as Node's PACKAGE_EXPORTS_RESOLVE reads it: the target
// ("./src/x.js"), null when it exports no such subpath, or undefined when the package has no "exports" or an entry this
// check does not read, whose subpaths it does not judge.
function exportsTarget(exportsField, subpath, conditions = NODE_CONDITIONS) {
  if (exportsField === undefined) return undefined;
  const sugar = typeof exportsField === "string" || Array.isArray(exportsField) ||
    (isObject(exportsField) && !Object.keys(exportsField).some((key) => key.startsWith(".")));
  const map = sugar ? { ".": exportsField } : exportsField;
  if (!isObject(map)) return undefined;
  let target;
  if (Object.hasOwn(map, subpath) && !subpath.includes("*")) {
    target = conditionalTarget(map[subpath], null, conditions);
  } else {
    // The pattern with the longest prefix before its "*", then the longest key, as Node's PATTERN_KEY_COMPARE orders them.
    let best = null;
    for (const key of Object.keys(map)) {
      const star = key.indexOf("*");
      if (star < 0 || key.indexOf("*", star + 1) >= 0) continue;
      const base = key.slice(0, star);
      const trailer = key.slice(star + 1);
      if (!subpath.startsWith(base) || subpath === base || !subpath.endsWith(trailer) || subpath.length < key.length) continue;
      if (!best || base.length > best.base.length || (base.length === best.base.length && key.length > best.key.length)) {
        best = { key, base, match: subpath.slice(base.length, subpath.length - trailer.length) };
      }
    }
    target = best ? conditionalTarget(map[best.key], best.match, conditions) : null;
  }
  if (typeof target !== "string") return null;
  return target.startsWith("./") && !target.split("/").includes("..") ? target : undefined;
}

function createState(root) {
  return { root, packages: new Map(), types: new Map(), modules: new Map(), exports: new Map(), declarations: new Map() };
}

function cached(map, key, load) {
  if (!map.has(key)) map.set(key, load());
  return map.get(key);
}

const readJson = async (file) => {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
};

// The package a bare name resolves to from a directory, as Node looks it up in each node_modules above it:
// { directory, manifest }, or null when none is installed there.
function installedPackage(state, fromDirectory, name) {
  return cached(state.packages, `${fromDirectory}\0${name}`, async () => {
    for (let directory = fromDirectory; ; directory = path.dirname(directory)) {
      const candidate = path.join(directory, "node_modules", name);
      const manifest = await readJson(path.join(candidate, "package.json"));
      if (manifest) return { directory: candidate, manifest };
      if (path.dirname(directory) === directory) return null;
    }
  });
}

// The "type" of the package.json nearest a file, which says whether its .js files are ES modules.
function packageType(state, directory) {
  return cached(state.types, directory, async () => {
    const manifest = await readJson(path.join(directory, "package.json"));
    if (manifest) return manifest.type;
    return path.dirname(directory) === directory ? undefined : packageType(state, path.dirname(directory));
  });
}

// The file a specifier in a module resolves to, or null when this check does not resolve it: a builtin, a #import, a
// package without "exports", a file that is not there.
async function resolveSpecifier(state, fromDirectory, specifier) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const file = path.resolve(fromDirectory, specifier);
    return await fileExists(file) ? file : null;
  }
  const bare = specifier.includes(":") || specifier.startsWith("#") ? null : BARE_SPECIFIER.exec(specifier);
  if (!bare) return null;
  const installed = await installedPackage(state, fromDirectory, bare[1]);
  const target = installed && exportsTarget(installed.manifest.exports, bare[2] ? `.${bare[2]}` : ".");
  if (!target) return null;
  const file = path.join(installed.directory, target);
  return await fileExists(file) ? file : null;
}

// A module's own exports (moduleExports), parsed once; null for a module whose exports only running it would tell: a
// CommonJS one, or one that does not parse. A JSON module exports only its default.
function readModule(state, file) {
  return cached(state.modules, file, async () => {
    const extension = path.extname(file);
    if (extension === ".json") return { names: new Set(["default"]), stars: [] };
    if (extension !== ".js" && extension !== ".mjs") return null;
    const module = extension === ".mjs" || await packageType(state, path.dirname(file)) === "module";
    const program = parseCode(await readFile(file, "utf8"), { sourceType: module ? "module" : "unambiguous" });
    // A .js file outside a "type": "module" package is an ES module when it has module syntax, as Node detects it.
    return program && program.sourceType === "module" ? moduleExports(program) : null;
  });
}

// Every name a module exports, its own and those its `export * from` modules give (never their default), with
// `unknown` when one of them is a module whose exports only running it would tell.
function exportedNames(state, file) {
  return cached(state.exports, file, async () => {
    const names = new Set();
    let unknown = false;
    const visited = new Set();
    const visit = async (current, own) => {
      if (visited.has(current)) return;
      visited.add(current);
      const module = await readModule(state, current);
      if (!module) {
        unknown = true;
        return;
      }
      for (const name of module.names) if (own || name !== "default") names.add(name);
      for (const specifier of module.stars) {
        const target = await resolveSpecifier(state, path.dirname(current), specifier);
        if (target) await visit(target, false);
        else unknown = true;
      }
    };
    await visit(file, true);
    return { names, unknown };
  });
}

// Whether the TypeScript declarations of an import's subpath name it: a type a TypeScript file imports without `type`,
// which TypeScript erases as it never reaches a value.
async function declaresName(state, installed, subpath, file, name) {
  const declared = exportsTarget(installed.manifest.exports, subpath, TYPE_CONDITIONS);
  const candidates = [
    declared && /\.d\.[cm]?ts$/u.test(declared) ? path.join(installed.directory, declared) : null,
    file.replace(/\.(m?)js$/u, ".d.$1ts")
  ].filter((candidate) => candidate && candidate !== file);
  for (const candidate of candidates) {
    const text = await cached(state.declarations, candidate, () => readFile(candidate, "utf8").catch(() => ""));
    if (new RegExp(`(?<![\\w$])${name.replace(/[$]/gu, "\\$")}(?![\\w$])`, "u").test(text)) return true;
  }
  return false;
}

// The fix every finding gives: the package's own account of what replaced the export, or the release line before it.
function changelogFix(state, installed) {
  const changelog = path.relative(state.root, path.join(installed.directory, "CHANGELOG.md"));
  const shown = changelog.startsWith("..") ? path.join(installed.directory, "CHANGELOG.md") : changelog;
  return `${toPosixPath(shown)} names what replaced it: import that instead, or stay on the earlier release line, which ` +
    "exports it.";
}

/**
 * Checks every static import and re-export of an @jskit-ai/* specifier in the app's own source against the installed
 * packages, never running them.
 * @param {{ projectRoot: string }} options
 * @returns {Promise<{ ok: boolean, findings: { file: string, line: number, rule: string, message: string }[],
 *   files: number, imports: number, modules: number, unknown: number, unread: string[], skipped: string[] }>} the
 *   findings (imports/missing-export, imports/missing-subpath); the app files that import a JSKIT package, the names
 *   judged, the modules read, the names not judged (behind a CommonJS or unresolved module), the app files that do not
 *   parse, and the paths skipped as the app's ESLint config ignores them
 */
async function checkMissingImports({ projectRoot }) {
  const root = path.resolve(projectRoot);
  const state = createState(root);
  const candidates = [];
  for (const file of await appSourceFiles(root)) {
    const source = await readFile(path.join(root, file), "utf8");
    if (source.includes(SCOPE)) candidates.push({ file, source });
  }
  const { skipped, paths } = candidates.length > 0
    ? await lintSkipped(root, candidates.map(({ file }) => file))
    : { skipped: new Set(), paths: [] };
  const findings = [];
  const unread = [];
  let files = 0;
  let imports = 0;
  let unknown = 0;
  for (const { file, source } of candidates.filter(({ file: name }) => !skipped.has(name))) {
    const directory = path.dirname(path.join(root, file));
    let read = false;
    for (const { code, typescript } of appScripts(file, source)) {
      const program = parseCode(code, { typescript, sourceType: "unambiguous" });
      if (!program) {
        unread.push(file);
        continue;
      }
      for (const { specifier, line, names } of jskitImports(program)) {
        read = true;
        const [, packageName, rest, query] = SPECIFIER.exec(specifier) || [];
        // A package that is not installed fails the JSKIT graph check, or is not the app's to load.
        const installed = packageName && await installedPackage(state, directory, packageName);
        if (!installed) continue;
        const subpath = rest ? `.${rest}` : ".";
        const release = `the installed ${installed.manifest.name} ${installed.manifest.version}`;
        const target = exportsTarget(installed.manifest.exports, subpath);
        if (target === undefined) {
          unknown += names.length;
          continue;
        }
        if (target === null) {
          findings.push({ file, line, rule: "imports/missing-subpath", message: `${specifier} is not exported by ${release} ` +
            `(its package.json "exports" has no "${subpath}"), so the app fails at load (ERR_PACKAGE_PATH_NOT_EXPORTED). ` +
            changelogFix(state, installed) });
          continue;
        }
        const absolute = path.join(installed.directory, target);
        if (!await fileExists(absolute)) {
          findings.push({ file, line, rule: "imports/missing-subpath", message: `${specifier} resolves to ${target}, which ` +
            `${release} does not have, so the app fails at load (ERR_MODULE_NOT_FOUND). Reinstall it with npm ci.` });
          continue;
        }
        // With a query, Vite's plugin, not the module, says what the import gives (?raw and ?url: a default string).
        if (names.length < 1 || query) continue;
        const exported = await exportedNames(state, absolute);
        for (const { name, line: nameLine } of names) {
          if (exported.names.has(name)) {
            imports += 1;
          } else if (exported.unknown) {
            unknown += 1;
          } else if (!(typescript && await declaresName(state, installed, subpath, absolute, name))) {
            imports += 1;
            findings.push({ file, line: nameLine, rule: "imports/missing-export", message: `${name} is not exported by ` +
              `${specifier} in ${release}, so the app fails at load ("does not provide an export named '${name}'"). ` +
              changelogFix(state, installed) });
          }
        }
      }
    }
    if (read) files += 1;
  }
  findings.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
  return {
    ok: findings.length < 1,
    findings,
    files,
    imports,
    modules: state.modules.size,
    unknown,
    unread: [...new Set(unread)],
    skipped: paths
  };
}

/** A finding as a line: its file and line, rule and message. */
const formatMissingImportFinding = ({ file, line, rule, message }) => `${file}:${line}  ${rule}  ${message}`;

function formatMissingImportsReport(result) {
  const lines = result.findings.map(formatMissingImportFinding);
  if (result.unread.length > 0) {
    lines.push(`Not read, as they do not parse (lint names the error) (${result.unread.length}):`,
      ...result.unread.map((file) => `  ${file}`));
  }
  lines.push(...formatSkipped(result.skipped));
  const unknown = result.unknown > 0
    ? `; ${result.unknown} name(s) behind a CommonJS or unresolved module, which only running it would tell, not judged`
    : "";
  lines.push(result.ok
    ? `JSKIT imports: every name ${result.files} app file(s) import from @jskit-ai packages is exported by the installed ` +
      `release (${result.imports} name(s), ${result.modules} module(s) read, none run${unknown}).`
    : `JSKIT imports: ${result.findings.length} error(s). The installed @jskit-ai packages no longer export what these ` +
      `imports name, and Node refuses to load a module whose imports it cannot link${unknown}.`);
  return lines.join("\n");
}

export { checkMissingImports, formatMissingImportFinding, formatMissingImportsReport };
