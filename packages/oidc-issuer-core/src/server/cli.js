import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { systemClock } from "./clock.js";
import { resolveHubConfig } from "./config.js";
import { describeImport, importAccounts } from "./importAccounts.js";
import { runPreviewIdentityCommand } from "./previewIdentity.js";
import { createSigningKeyStore } from "./signingKeys.js";

const USAGE = `Usage:
  jskit-oidc-issuer keys rotate
  jskit-oidc-issuer import-accounts --in <file> [--apply]
  jskit-oidc-issuer preview-identity [--protocol <id>] [--local-hostname <pattern>]...

Run from the hub application's folder; it reads the same .env and database settings.
preview-identity answers one request on stdin: --protocol names the preview host's
protocol id, and each --local-hostname a regular expression for a hostname, besides
loopback, that the host serves the hub on.`;

/** The preview host's protocol id and hostnames, from `--protocol` and `--local-hostname` arguments. */
function previewIdentityHost(args) {
  const host = { localHostnames: [] };
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]];
    if (!value) throw new Error(USAGE);
    if (flag === "--protocol") host.protocol = value;
    else if (flag === "--local-hostname") host.localHostnames.push(new RegExp(value, "u"));
    else throw new Error(USAGE);
  }
  return host;
}

/**
 * `jskit-oidc-issuer`'s commands. Answers the process's exit code: 0 done, 1 usage or a missing file, 2 an import
 * with conflicts.
 * @param {readonly string[]} argv The arguments after the command's name.
 * @param {object} io
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} io.env The environment, read after `loadDotEnv`.
 * @param {string} io.cwd The hub application's folder.
 * @param {() => void} io.loadDotEnv Loads the hub application's .env into `env`.
 * @param {<T>(work: (knex: import("knex").Knex) => Promise<T>) => Promise<T>} io.withKnex Runs `work` on the hub's database.
 * @param {(line: string) => void} io.log
 * @param {(line: string) => void} io.error
 */
async function runOidcIssuerCli(argv, { env, cwd, loadDotEnv, withKnex, log, error }) {
  const [command, ...rest] = argv;
  if (command === "preview-identity") {
    return runPreviewIdentityCommand({ ...previewIdentityHost(rest), env });
  }
  loadDotEnv();
  if (command === "keys" && rest[0] === "rotate") {
    const config = resolveHubConfig(env, { appRoot: cwd });
    const kid = await withKnex((knex) => createSigningKeyStore({ knex, secret: config.secret, now: systemClock }).rotate());
    log(`New signing key ${kid} is active. The previous key keeps verifying for two hours. Every running hub serves the new key from its next protocol request.`);
    return 0;
  }
  if (command === "import-accounts") {
    const inIndex = rest.indexOf("--in");
    const file = inIndex >= 0 ? rest[inIndex + 1] : "";
    if (!file || !existsSync(path.resolve(cwd, file))) {
      error("Name the exported accounts file with --in <file>.");
      return 1;
    }
    const apply = rest.includes("--apply");
    const result = await withKnex((knex) => importAccounts({ knex, text: readFileSync(path.resolve(cwd, file), "utf8"), apply }));
    log(describeImport(result, { apply }));
    return result.conflicts.length > 0 ? 2 : 0;
  }
  error(USAGE);
  return 1;
}

export { USAGE, runOidcIssuerCli };
