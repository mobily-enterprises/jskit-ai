import { readFile } from "node:fs/promises";
import path from "node:path";
import { nextCodeOffset, objectArgument, objectKeys, readSourceFile } from "./data-access-source.mjs";

// The server part of plain `jskit check`, read from source, never run: the app's server.js creates Fastify with a
// trustProxy option, so behind a reverse proxy request.ip, the logs and the per-address rate limits see each visitor
// rather than the proxy. The foundation patterns pass `trustProxy: resolveTrustedProxies(runtimeEnv)`; a trustProxy the
// app sets another way is the app's choice. Only a Fastify call whose options are known to lack one is reported: options
// passed as a variable, or spread into the literal, are not something a source read can see into.

const GUIDE = "https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/authentication#sign-in-protection";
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

async function checkServerSetup({ projectRoot }) {
  let source;
  try {
    source = await readFile(path.join(path.resolve(projectRoot), SERVER_FILE), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, findings: [], servers: 0, unread: 0 };
    throw error;
  }
  const calls = fastifyCalls(readSourceFile(source));
  const findings = calls.filter(({ status }) => status === "missing")
    .map(({ line }) => ({ file: SERVER_FILE, line, rule: RULE, message: MESSAGE }));
  const count = (wanted) => calls.filter(({ status }) => status === wanted).length;
  return { ok: findings.length < 1, findings, servers: count("set"), unread: count("unread") };
}

function formatServerSetupReport(result) {
  const lines = result.findings.flatMap(({ file, line, rule, message }) => [`${file}:${line}  ${rule}  ${message}`, `  ${GUIDE}`]);
  const unread = result.unread ? ` (and creates ${result.unread} whose options it reads from elsewhere)` : "";
  lines.push(result.ok
    ? `JSKIT server sets Fastify's trustProxy in ${result.servers} server(s)${unread}.`
    : `JSKIT server: ${result.findings.length} error(s). server.js creates Fastify with a trustProxy option, so each ` +
      "visitor behind the app's proxies keeps its own address.");
  return lines.join("\n");
}

export { checkServerSetup, formatServerSetupReport };
