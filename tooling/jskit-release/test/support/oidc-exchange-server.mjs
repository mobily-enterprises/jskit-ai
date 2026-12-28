// A stand-in for the two services a trusted publish's OIDC exchange reaches: GitHub Actions' ID-token endpoint (GET
// /id-token?audience=..., authorised by the job's request token) and npm's exchange of that token for one package's
// publish credential (POST /-/npm/v1/oidc/token/exchange/package/<name>, authorised by the ID token). It runs as its
// own process because the fixture runs the release CLI with spawnSync, which blocks the test's own event loop.
// Usage: node oidc-exchange-server.mjs <request log> <names whose trusted publisher npm refuses, comma separated>
// It prints its port once it listens, and logs each request as one JSON line. A file `<request log>.mode`, read at each
// request, makes it answer as a failing service does: "no-id-token" answers the ID-token request with no token, and
// "exchange-unavailable" answers every exchange 503.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const [log, refusedList = ""] = process.argv.slice(2);
const refused = new Set(refusedList.split(",").filter(Boolean));
const REQUEST_TOKEN = "request-token";
const ID_TOKEN = "github-oidc-id-token";

const server = createServer((request, response) => {
  const url = new URL(request.url, "http://localhost");
  const authorization = request.headers.authorization || "";
  appendFileSync(log, JSON.stringify({ method: request.method, path: url.pathname, audience: url.searchParams.get("audience"),
    authorization }) + "\n");
  const answer = (status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const mode = existsSync(`${log}.mode`) ? readFileSync(`${log}.mode`, "utf8").trim() : "";
  if (request.method === "GET" && url.pathname === "/id-token") {
    if (authorization !== `Bearer ${REQUEST_TOKEN}`) return answer(401, { message: "Bad request token" });
    if (mode === "no-id-token") return answer(200, { count: 0 });
    return answer(200, { value: ID_TOKEN });
  }
  const exchange = /^\/-\/npm\/v1\/oidc\/token\/exchange\/package\/(.+)$/u.exec(url.pathname);
  if (request.method === "POST" && exchange) {
    if (authorization !== `Bearer ${ID_TOKEN}`) return answer(401, { message: "Bad ID token" });
    if (mode === "exchange-unavailable") return answer(503, { message: "Service Unavailable" });
    const name = decodeURIComponent(exchange[1]);
    if (refused.has(name)) return answer(404, { message: `No trusted publisher configuration matches ${name}` });
    return answer(201, { token: `publish-credential-for-${name}` });
  }
  return answer(404, { message: "Not found" });
});
server.listen(0, "127.0.0.1", () => process.stdout.write(`${server.address().port}\n`));
