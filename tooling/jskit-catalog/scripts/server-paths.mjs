import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

// The server-paths part of plain `jskit check`: the client network rules the linter applies to modules and Vue
// components, applied to the files it cannot read, the app's HTML pages (index.html and any other) and the Markdown
// sources its pages render. Each finding names the place:
// - client/server-path-binding: an address attribute (src, href, action, poster, data, formaction, srcset) or a
//   Markdown link or image naming a server path (`/api...`), which inside an app reaches the app, not the server;
// - client/no-raw-network: an inline script reaching fetch, EventSource, WebSocket, XMLHttpRequest or sendBeacon;
// - client/no-service-worker: an inline script registering a service worker, which replaces push-web's;
// - client/no-native-plugin-import: an inline script importing a device plugin.
// An exception is the linter's: `<!-- readable-check: allow <rule> - <reason> -->` on the line before.

const GUIDE = "https://mobily-enterprises.github.io/jskit-ai/guide/framework/client-features";
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", ".jskit", ".vite", "dist", "build", "coverage", "android", "ios",
  "test", "tests", "test-results", "playwright-report"]);
const PAGE_FILE = /\.(?:html|md)$/u;
const SERVER_PATH = String.raw`/api(?:[/?#"'\s)]|$)`;

const RULES = Object.freeze([
  {
    rule: "server-path-binding",
    // An attribute whose value starts with a server path, or a srcset with one in a later candidate (after a comma).
    pattern: new RegExp(String.raw`\b(?:(?:src|href|action|poster|data|formaction|srcset)\s*=\s*["']?|srcset\s*=\s*(?:"[^"]*,\s*|'[^']*,\s*))${SERVER_PATH}`, "giu"),
    markdown: new RegExp(String.raw`\]\(\s*<?${SERVER_PATH}`, "gu"),
    message: "names a server path the browser loads as it is: inside an app it reaches the app, not the server. Give " +
      "the page its address from code, through serverUrl(), or signedUrl() / frameUrl() when the server checks who asks.",
    section: "server-addresses-in-templates"
  },
  {
    rule: "no-raw-network",
    pattern: /(?<![\w$.])(?:(?:globalThis|window|self)\.)?(?:fetch\s*\(|new\s+(?:EventSource|WebSocket|XMLHttpRequest)\b)|\bnavigator\.sendBeacon\b/gu,
    script: true,
    message: "reaches the server with the browser's own network object, signed in on the web only: inside an app the " +
      "page is on another site, with no cookie and no token. Move the script into a module that uses http-web.",
    section: "network-calls"
  },
  {
    rule: "no-service-worker",
    pattern: /\bserviceWorker\s*\.\s*register\s*\(/gu,
    script: true,
    message: "registers a service worker, replacing the one push-web registers to show notifications; inside an app " +
      "none runs. Add what the worker must do to push-web's worker.",
    section: "service-workers"
  },
  {
    rule: "no-native-plugin-import",
    pattern: /["'](?:@capacitor\/|@capgo\/|@capawesome\/|@capacitor-mlkit\/|capacitor-widget-bridge)[^"']*["']/gu,
    script: true,
    message: "imports a device plugin directly. Resolve the JSKIT interface that wraps it instead, which works on the web too.",
    section: "device-plugins"
  }
]);

// The HTML pages and Markdown sources under one tree, outside dependencies, builds, native projects and tests.
async function pageFiles(root, directory = root, files = []) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return files;
    throw error;
  }
  for (const entry of entries) {
    const next = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) await pageFiles(root, next, files);
    } else if (entry.isFile() && PAGE_FILE.test(entry.name) && !/^(?:README|CHANGELOG|AGENTS|CLAUDE|LICENSE)\b/iu.test(entry.name)) {
      files.push(next);
    }
  }
  return files;
}

// Where an app's pages come from: index.html at its root, and its src and public trees and each local package's src.
async function sourceFiles(root) {
  const files = [];
  try {
    await readFile(path.join(root, "index.html"));
    files.push(path.join(root, "index.html"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const trees = [path.join(root, "src"), path.join(root, "public")];
  for (const entry of await readdir(path.join(root, "packages"), { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) trees.push(path.join(root, "packages", entry.name, "src"));
  }
  for (const tree of trees) await pageFiles(tree, tree, files);
  return files;
}

// The ranges of a page's inline scripts' code: what a <script> element holds, or a Markdown file's ```js blocks never
// (a code sample is no script).
function scriptRanges(text) {
  const ranges = [];
  for (const match of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)) {
    const start = match.index + match[0].indexOf(">") + 1;
    ranges.push([start, start + match[1].length]);
  }
  return ranges;
}

// A Markdown file's fenced code blocks, whose text is a sample, never a page's address.
function fencedRanges(text) {
  return [...text.matchAll(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gmu)].map((match) => [match.index, match.index + match[0].length]);
}

const inside = (ranges, offset) => ranges.some(([start, end]) => offset >= start && offset < end);

function pageFindings(file, text) {
  const markdown = file.endsWith(".md");
  const scripts = scriptRanges(text);
  const samples = markdown ? fencedRanges(text) : [];
  const lineStarts = [0];
  for (const match of text.matchAll(/\n/gu)) lineStarts.push(match.index + 1);
  const lineOf = (offset) => {
    let line = 0;
    while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) line += 1;
    return line + 1;
  };
  const lines = text.split("\n");
  const findings = [];
  for (const { rule, pattern, markdown: markdownPattern, script, message, section } of RULES) {
    const patterns = markdown && markdownPattern ? [pattern, markdownPattern] : [pattern];
    for (const current of patterns) {
      for (const match of text.matchAll(current)) {
        if (inside(samples, match.index) || (script && !inside(scripts, match.index))) continue;
        const line = lineOf(match.index);
        if ((lines[line - 2] || "").includes(`readable-check: allow ${rule} - `)) continue;
        findings.push({ line, rule: `client/${rule}`, message: `${match[0].trim()} ${message}`, guide: `${GUIDE}#${section}` });
      }
    }
  }
  return findings;
}

/**
 * Checks the app's HTML pages and Markdown sources for what the client network rules refuse in code.
 * @param {{ projectRoot: string }} options
 * @returns {Promise<{ ok: boolean, findings: { file: string, line: number, rule: string, message: string, guide: string }[], pages: number }>}
 */
async function checkServerPaths({ projectRoot }) {
  const root = path.resolve(projectRoot);
  const files = (await sourceFiles(root)).sort();
  const findings = [];
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    for (const finding of pageFindings(file, await readFile(file, "utf8"))) findings.push({ file: relative, ...finding });
  }
  findings.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
  return { ok: findings.length < 1, findings, pages: files.length };
}

function formatServerPathsReport(result) {
  const lines = result.findings.flatMap(({ file, line, rule, message, guide }) => [`${file}:${line}  ${rule}  ${message}`, `  ${guide}`]);
  lines.push(result.ok
    ? `JSKIT pages name no server path and reach no server outside http-web in ${result.pages} HTML and Markdown file(s).`
    : `JSKIT pages: ${result.findings.length} error(s). An HTML page or Markdown source reaches the server around ` +
      "http-web, which inside an app reaches the app instead.");
  return lines.join("\n");
}

export { checkServerPaths, formatServerPathsReport };
