// How the app's own server sends its web build, asked of the server a local browser run started (browser-test-servers.mjs)
// once it is ready, so the answers are the real server's for the production build the run made: its page, `/`, asks the
// browser to revalidate it on every load (no-cache, no-store, or max-age=0 with must-revalidate), and each
// content-hashed file under /assets/ that the page names is kept for a year, immutable, and, when it is text over 1 KB,
// sent compressed with brotli or gzip to a browser that accepts them. A server whose `/` answers no page sends no web
// build, and is not checked.
//
// A format change reaches the apps in two releases. In this one, both checks of how an app sends its build, this one
// and jskit check's server/web-build-cache (server-setup.mjs), report what they find as a warning and let the run go
// on, so the apps and starters still sending files with reply.sendFile() move to createWebBuildResponses() first. The
// next JSKIT release sets WEB_BUILD_SERVING_FAILS to true, and both fail from then on.
const WEB_BUILD_SERVING_FAILS = false;
const WEB_BUILD_SERVING_WARNING = "warns in this JSKIT release and fails from the next one";

const GUIDE = "https://mobily-enterprises.github.io/jskit-ai/guide/framework/speed-pass#serving-the-build";
const FIX = "Send the build with createWebBuildResponses({ distRoot }) from @jskit-ai/kernel/server/http: its " +
  "sendFile(reply, path) for each file of dist/, and its sendDocument(reply, document) for the page.";
const HASHED_ASSET = /^\/assets\/(?:.+\/)?[^/]+-[\w-]{8}\.[a-z0-9]+$/u;
const COMPRESSIBLE = /\.(?:css|js|json|map|mjs|svg|txt|wasm|xml)$/u;
const MIN_COMPRESSED_BYTES = 1024;
const YEAR_SECONDS = 365 * 24 * 60 * 60;
const ACCEPT_ENCODING = "br, gzip";
const TIMEOUT_MS = 10_000;

/** Cache-Control's directives, by lower-case name, each with its value or "". */
function directives(cacheControl) {
  return new Map(String(cacheControl || "").split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [name, value = ""] = entry.split("=");
    return [name.trim().toLowerCase(), value.trim().replace(/^"|"$/gu, "")];
  }));
}

const quoted = (cacheControl) => (cacheControl ? `"${cacheControl}"` : "missing");

function pageFinding(cacheControl) {
  const policy = directives(cacheControl);
  if (policy.has("no-cache") || policy.has("no-store")) return null;
  if (policy.get("max-age") === "0" && policy.has("must-revalidate")) return null;
  return {
    path: "/",
    rule: "page-revalidated",
    problem: `Cache-Control is ${quoted(cacheControl)}, so a browser may show a page that names an earlier build's ` +
      "files; the page is sent with \"no-cache\", which asks on every load whether a new build replaced it."
  };
}

/** The content-hashed files under /assets/ that the page names, by path, in the order it names them. */
function hashedFiles(page, baseUrl) {
  const files = new Set();
  for (const [, reference] of page.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/giu)) {
    const url = new URL(reference, baseUrl);
    if (url.origin === new URL(baseUrl).origin && HASHED_ASSET.test(url.pathname)) files.add(url.pathname);
  }
  return [...files];
}

async function fileFindings(baseUrl, file) {
  const response = await fetch(new URL(file, baseUrl), {
    headers: { "accept-encoding": ACCEPT_ENCODING },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  // Fetch decodes the body, so its size is the file's own.
  const size = (await response.arrayBuffer()).byteLength;
  if (!response.ok) return [{ path: file, rule: "kept-for-good", problem: `answers ${response.status}, though the page names it.` }];
  const findings = [];
  const cacheControl = response.headers.get("cache-control");
  const policy = directives(cacheControl);
  if (!(Number(policy.get("max-age")) >= YEAR_SECONDS && policy.has("immutable"))) {
    findings.push({
      path: file,
      rule: "kept-for-good",
      problem: `Cache-Control is ${quoted(cacheControl)}, so every page load asks for it again; a content-hashed file ` +
        "never changes under its name, and is sent with \"public, max-age=31536000, immutable\"."
    });
  }
  const encoding = response.headers.get("content-encoding");
  if (COMPRESSIBLE.test(file) && size >= MIN_COMPRESSED_BYTES && !["br", "gzip"].includes(String(encoding))) {
    findings.push({
      path: file,
      rule: "compressed",
      problem: `sent uncompressed (${size} bytes) to a browser that accepts ${ACCEPT_ENCODING}; text is sent compressed.`
    });
  }
  return findings;
}

/**
 * Asks the server at `baseUrl` for its page and the content-hashed files the page names, as a browser that accepts
 * brotli and gzip would.
 * @param {{ baseUrl: string }} options
 * @returns {Promise<{ checked: boolean, files: number, findings: { path: string, rule: string, problem: string }[] }>}
 *   whether `/` answered a page to check, how many hashed files it named, and what the server sends wrong
 */
async function checkWebBuildServing({ baseUrl }) {
  const response = await fetch(new URL("/", baseUrl), {
    headers: { accept: "text/html", "accept-encoding": ACCEPT_ENCODING },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const page = await response.text();
  if (!response.ok || !/^text\/html\b/iu.test(String(response.headers.get("content-type")))) {
    return { checked: false, files: 0, findings: [] };
  }
  const files = hashedFiles(page, baseUrl);
  const findings = [pageFinding(response.headers.get("cache-control"))].filter(Boolean);
  for (const file of files) findings.push(...await fileFindings(baseUrl, file));
  return { checked: true, files: files.length, findings };
}

function formatWebBuildServingReport(result) {
  if (!result.checked) return "The server answers no page at /, so it sends no web build to check.";
  if (result.findings.length < 1) {
    return `The server sends its web build as browsers should keep it: ${result.files} content-hashed file(s) kept for ` +
      "good and compressed, the page revalidated on every load.";
  }
  return [...result.findings.map(({ path, problem }) => `${path}: ${problem}`), FIX, `  ${GUIDE}`].join("\n");
}

export { WEB_BUILD_SERVING_FAILS, WEB_BUILD_SERVING_WARNING, checkWebBuildServing, formatWebBuildServingReport };
