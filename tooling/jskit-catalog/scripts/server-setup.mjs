import { readFile } from "node:fs/promises";
import path from "node:path";
import { nextCodeOffset, objectArgument, objectKeys, readSourceFile } from "./data-access-source.mjs";

// The server part of plain `jskit check`, read from source, never run: the app's server.js creates Fastify with a
// trustProxy option, so behind a reverse proxy request.ip, the logs and the per-address rate limits see each visitor
// rather than the proxy. The foundation patterns pass `trustProxy: resolveTrustedProxies(runtimeEnv)`; a trustProxy the
// app sets another way is the app's choice. Only a Fastify call whose options are known to lack one is reported: options
// passed as a variable, or spread into the literal, are not something a source read can see into.
// It also names each file server.js sends with reply.sendFile() itself (any `<name>.sendFile(` call but that of the
// object createWebBuildResponses() returned): the kernel's web build responses keep content-hashed files for good and
// compress them, which a hand-made send left at max-age=0 and uncompressed in most apps. How the running server
// answers is checked by every local browser run (web-build-serving.mjs); this source read reaches the apps that run none.
// Both are errors.

const GUIDE = "https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/authentication#sign-in-protection";
const WEB_BUILD_GUIDE = "https://mobily-enterprises.github.io/jskit-ai/guide/framework/speed-pass#serving-the-build";
const WEB_BUILD_RULE = "server/web-build-cache";
const WEB_BUILD_MESSAGE = "server.js sends a file with reply.sendFile(), so browsers fetch the build's content-hashed " +
  "files again on every load, uncompressed. Send each file of the web build with the sendFile(reply, path) of " +
  "createWebBuildResponses({ distRoot }) from @jskit-ai/kernel/server/http, and the page with its " +
  "sendDocument(reply, document). A server that already sends its build as browsers should keep it says why on the line " +
  "before the call, `// readable-check: allow server/web-build-cache - <reason>`; every local browser run still checks " +
  "what it sends.";
// The exception for one reply.sendFile() call, on the line before it, with its reason.
const WEB_BUILD_EXCUSE = new RegExp(String.raw`readable-check: allow ${WEB_BUILD_RULE} - \S`, "u");
const SERVER_FILE = "server.js";
const RULE = "server/trust-proxy";
const MESSAGE = "Fastify is created without trustProxy, so behind a reverse proxy every request comes from the proxy: " +
  "request.ip, the logs and the per-address rate limits see one visitor. Pass `trustProxy: resolveTrustedProxies(runtimeEnv)` " +
  "from @jskit-ai/kernel/server/http.";

const IDENTIFIER = String.raw`[A-Za-z_$][\w$]*`;
const FROM_FASTIFY = String.raw`\s*from\s*["']fastify["']`;

// The names server.js gives Fastify's factory: its default import, its `fastify` or `default` named import, or require().
function fastifyNames(code) {
  const names = new Set();
  for (const match of code.matchAll(new RegExp(String.raw`\bimport\s+(${IDENTIFIER})\s*(?:,\s*\{[^}]*\})?${FROM_FASTIFY}`, "gu"))) {
    names.add(match[1]);
  }
  for (const match of code.matchAll(new RegExp(String.raw`\bimport\s+(?:${IDENTIFIER}\s*,\s*)?\{([^}]*)\}${FROM_FASTIFY}`, "gu"))) {
    for (const specifier of match[1].split(",")) {
      const named = new RegExp(String.raw`^\s*(fastify|default)(?:\s+as\s+(${IDENTIFIER}))?\s*$`, "u").exec(specifier);
      if (named) names.add(named[2] || named[1]);
    }
  }
  for (const match of code.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+(${IDENTIFIER})\s*=\s*require\(\s*["']fastify["']\s*\)`, "gu"))) {
    names.add(match[1]);
  }
  names.delete("default");
  return names;
}

// Each Fastify call in server.js, by whether its options set trustProxy ("set"), are known to lack it ("missing"), or
// cannot be read from source ("unread": a variable, or a literal that spreads or computes keys).
function fastifyCalls({ code, masked, position }) {
  const calls = [];
  for (const name of fastifyNames(code)) {
    for (const match of masked.matchAll(new RegExp(String.raw`(?<![\w$.])${name.replace(/\$/gu, "\\$")}\s*\(`, "gu"))) {
      if (/function\s*\*?\s*$/u.test(masked.slice(Math.max(0, match.index - 20), match.index))) continue;
      const options = objectArgument(masked, match.index, match[0].length);
      let status;
      if (options) {
        const { keys, partial } = objectKeys(masked, options.start, options.end);
        status = keys.some(({ key }) => key === "trustProxy") ? "set" : partial ? "unread" : "missing";
      } else {
        status = masked[nextCodeOffset(masked, match.index + match[0].length)] === ")" ? "missing" : "unread";
      }
      calls.push({ line: position(match.index).line, status });
    }
  }
  return calls.sort((left, right) => left.line - right.line);
}

// Each `<name>.sendFile(` call in server.js but those of a name it gives createWebBuildResponses()'s answer, and those
// the line before excuses with a reason (WEB_BUILD_EXCUSE).
function sendFileCalls({ source, masked, position }) {
  const lines = source.split("\n");
  const webBuilds = new Set([...masked.matchAll(new RegExp(
    String.raw`\b(?:const|let|var)\s+(${IDENTIFIER})\s*=\s*createWebBuildResponses\s*\(`, "gu"))].map((match) => match[1]));
  return [...masked.matchAll(new RegExp(String.raw`(?:(${IDENTIFIER})|[)\]])\s*\??\.\s*sendFile\s*\(`, "gu"))]
    .filter((match) => !webBuilds.has(match[1]))
    .map((match) => position(match.index).line)
    .filter((line) => !WEB_BUILD_EXCUSE.test(lines[line - 2] || ""))
    .map((line) => ({ file: SERVER_FILE, line, rule: WEB_BUILD_RULE, message: WEB_BUILD_MESSAGE, guide: WEB_BUILD_GUIDE }));
}

async function checkServerSetup({ projectRoot }) {
  let source;
  try {
    source = await readFile(path.join(path.resolve(projectRoot), SERVER_FILE), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, findings: [], servers: 0, unread: 0 };
    throw error;
  }
  const read = readSourceFile(source);
  const calls = fastifyCalls(read);
  const findings = [
    ...calls.filter(({ status }) => status === "missing")
      .map(({ line }) => ({ file: SERVER_FILE, line, rule: RULE, message: MESSAGE, guide: GUIDE })),
    ...sendFileCalls(read)
  ].sort((left, right) => left.line - right.line);
  const count = (wanted) => calls.filter(({ status }) => status === wanted).length;
  return { ok: findings.length < 1, findings, servers: count("set"), unread: count("unread") };
}

function formatServerSetupReport(result) {
  const lines = result.findings.flatMap(({ file, line, rule, message, guide }) => [`${file}:${line}  ${rule}  ${message}`, `  ${guide}`]);
  const unread = result.unread ? ` (and creates ${result.unread} whose options it reads from elsewhere)` : "";
  lines.push(result.ok
    ? `JSKIT server sets Fastify's trustProxy in ${result.servers} server(s)${unread}.`
    : `JSKIT server: ${result.findings.length} error(s). server.js creates Fastify with a trustProxy option, so each ` +
      "visitor behind the app's proxies keeps its own address, and sends its web build through " +
      "createWebBuildResponses(), so browsers keep its content-hashed files and get them compressed.");
  return lines.join("\n");
}

export { checkServerSetup, formatServerSetupReport };
