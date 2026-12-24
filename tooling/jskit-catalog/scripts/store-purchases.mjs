import { readFile } from "node:fs/promises";
import path from "node:path";

const USAGE = [
  "jskit store-purchases reconcile --source app_store|google_play --report <file> --server <url> --as <user>",
  "                                --from <YYYY-MM-DD> --before <YYYY-MM-DD> [--environment production|sandbox]",
  "",
  "Sends a financial report downloaded from App Store Connect (Financial Reports) or the Play Console (earnings report)",
  "to the app's server (https, or plain http to localhost, 127.0.0.1 or [::1]), which matches it with its store",
  "purchase ledger. The service key is read from JSKIT_SERVICE_KEY; --as names the user it acts as, whom the app's",
  "authorize must let reconcile. It prints how many rows were reconciled and each difference, and exits 1 when there",
  "is any."
].join("\n");

function parseReconcileArgs(args) {
  const options = { environment: "production" };
  const names = new Set(["source", "report", "server", "as", "from", "before", "environment"]);
  for (let index = 0; index < args.length; index += 1) {
    const name = String(args[index]).replace(/^--/u, "");
    if (!names.has(name)) throw new Error(`Unknown argument: ${args[index]}\n\n${USAGE}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`--${name} needs a value.\n\n${USAGE}`);
    options[name] = value;
    index += 1;
  }
  for (const name of ["source", "report", "server", "as", "from", "before"]) {
    if (!options[name]) throw new Error(`--${name} is required.\n\n${USAGE}`);
  }
  if (!["app_store", "google_play"].includes(options.source)) throw new Error(`--source is app_store or google_play.\n\n${USAGE}`);
  if (!["production", "sandbox"].includes(options.environment)) {
    throw new Error(`--environment is production or sandbox.\n\n${USAGE}`);
  }
  // The server is sent the service key, which acts as any user, and the financial report: plain http only on this machine.
  let server;
  try {
    server = new URL(options.server);
  } catch {
    throw new Error(`--server is a URL, such as https://app.example.com.\n\n${USAGE}`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(server.hostname);
  if (server.protocol !== "https:" && !(server.protocol === "http:" && local)) {
    throw new Error(`--server is https, as it is sent the service key; plain http only to localhost, 127.0.0.1 or [::1].\n\n${USAGE}`);
  }
  return options;
}

/**
 * `jskit store-purchases reconcile`: one report sent to the app's server, its answer printed.
 * @param {string[]} argv The arguments after `store-purchases`.
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch, write?: (text: string) => void }} [io]
 * @returns {Promise<number>} The exit code.
 */
async function runStorePurchases(argv, { env = process.env, fetchImpl = globalThis.fetch, write = (text) => process.stdout.write(text) } = {}) {
  const [subcommand, ...args] = argv;
  if (subcommand !== "reconcile") {
    write(`${USAGE}\n`);
    return subcommand === "help" || subcommand === "--help" ? 0 : 1;
  }
  const options = parseReconcileArgs(args);
  const key = String(env.JSKIT_SERVICE_KEY || "").trim();
  if (!key) throw new Error("Set JSKIT_SERVICE_KEY to a service key of the app (local auth's service keys).");
  const report = await readFile(path.resolve(options.report), "utf8");
  const response = await fetchImpl(new URL("/api/store-purchases/reconcile", options.server), {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "act-as-user": options.as, "content-type": "application/json" },
    body: JSON.stringify({
      source: options.source,
      environment: options.environment,
      reportName: path.basename(options.report),
      report,
      from: options.from,
      before: options.before
    })
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`The server refused the report (${response.status}): ${answer.error || answer.message || answer.code || "no reason given"}.`);
  write(`Reconciled ${answer.reconciled} ledger row(s) from ${path.basename(options.report)}.\n`);
  for (const difference of answer.differences || []) {
    const detail = difference.ledger !== undefined ? ` (ledger ${difference.ledger}, report ${difference.report ?? "-"})` : "";
    write(`  ${difference.kind}: ${difference.reference}${detail}\n`);
  }
  return (answer.differences || []).length ? 1 : 0;
}

export { runStorePurchases };
