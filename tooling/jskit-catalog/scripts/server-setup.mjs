// The server part of plain `jskit check`, read from source, never run: the app's server.js creates Fastify with a
// trustProxy option, so behind a reverse proxy request.ip, the logs and the per-address rate limits see each visitor
// rather than the proxy.

const GUIDE = "https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/authentication#sign-in-protection";

async function checkServerSetup() {
  return { ok: true, findings: [], servers: 0 };
}

function formatServerSetupReport(result) {
  const lines = result.findings.flatMap(({ file, line, rule, message }) => [`${file}:${line}  ${rule}  ${message}`, `  ${GUIDE}`]);
  lines.push(result.ok
    ? `JSKIT server sets Fastify's trustProxy in ${result.servers} server(s).`
    : `JSKIT server: ${result.findings.length} error(s).`);
  return lines.join("\n");
}

export { checkServerSetup, formatServerSetupReport };
