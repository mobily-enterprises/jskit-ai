import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { MANIFEST_FILE, ZIP_FILE } from "./mobile-build.mjs";

// `jskit mobile-bundle`: the app's live bundles on its server (@jskit-ai/mobile-live-updates-core). keygen makes the
// bundle key; publish sends what `jskit build --mobile` wrote; withdraw, pin, unpin, pause, resume and status manage a
// channel. Every call but keygen goes to --server with the service key in JSKIT_SERVICE_KEY, acting as --as, whom the
// app's mobile-live-updates.authorize must let manage bundles.

const USAGE = [
  "jskit mobile-bundle keygen",
  "jskit mobile-bundle publish --channel <channel> --server <url> --as <user> [--root <path>]",
  "jskit mobile-bundle withdraw <version> --channel <channel> --server <url> --as <user>",
  "jskit mobile-bundle pin <channel> <version> --server <url> --as <user>",
  "jskit mobile-bundle unpin|pause|resume|status <channel> --server <url> --as <user>",
  "",
  "keygen prints a new bundle key: MOBILE_BUNDLE_SIGNING_KEY, a build secret for jskit build --mobile, never in Git,",
  "and MOBILE_BUNDLE_PUBLIC_KEY, for the server's environment and the app's config.mobile.liveUpdate.publicKey. A",
  "channel is production, beta or another short lowercase name."
].join("\n");

const OPTION_NAMES = new Set(["channel", "server", "as", "root"]);

function parseOptions(args) {
  const options = {};
  const positionals = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = String(args[index]);
    if (!argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }
    const name = argument.slice(2);
    if (!OPTION_NAMES.has(name)) throw new Error(`Unknown argument: ${argument}\n\n${USAGE}`);
    const value = args[index + 1];
    if (!value || String(value).startsWith("--")) throw new Error(`--${name} needs a value.\n\n${USAGE}`);
    options[name] = String(value);
    index += 1;
  }
  return { options, positionals };
}

function requireOptions(options, names) {
  for (const name of names) {
    if (!options[name]) throw new Error(`--${name} is required.\n\n${USAGE}`);
  }
}

/** A new bundle key: ECDSA P-256, the private half as PKCS#8 DER and the public half as SPKI DER, both base64. */
function generateBundleKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    signingKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64")
  };
}

/**
 * `jskit mobile-bundle`.
 * @param {string[]} argv The arguments after `mobile-bundle`.
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch, write?: (text: string) => void }} [io]
 * @returns {Promise<number>} The exit code.
 */
async function runMobileBundle(argv, { env = process.env, fetchImpl = globalThis.fetch, write = (text) => process.stdout.write(text) } = {}) {
  const [subcommand, ...args] = argv;
  if (subcommand === "keygen") {
    const { signingKey, publicKey } = generateBundleKey();
    write(`MOBILE_BUNDLE_SIGNING_KEY=${signingKey}\nMOBILE_BUNDLE_PUBLIC_KEY=${publicKey}\n\n` +
      "Keep the signing key as a build secret; it is shown once. Set the public key on the server and in the app's " +
      "config.mobile.liveUpdate.publicKey before the store build that should accept these bundles.\n");
    return 0;
  }
  const { options, positionals } = parseOptions(args);
  const call = async (method, apiPath, body) => {
    requireOptions(options, ["server", "as"]);
    const key = String(env.JSKIT_SERVICE_KEY || "").trim();
    if (!key) throw new Error("Set JSKIT_SERVICE_KEY to a service key of the app (local auth's service keys).");
    const url = new URL(apiPath, options.server);
    if (method === "GET") for (const [name, value] of Object.entries(body)) url.searchParams.set(name, value);
    const response = await fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${key}`, "act-as-user": options.as, ...(method === "GET" ? {} : { "content-type": "application/json" }) },
      ...(method === "GET" ? {} : { body: JSON.stringify(body) })
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`The server refused (${response.status}): ${answer.error || answer.message || answer.code || "no reason given"}.`);
    return answer;
  };
  const channelState = (answer) => `${answer.channel}: ${answer.pinnedVersion ? `pinned to ${answer.pinnedVersion}` : "newest bundle"}${answer.paused ? ", paused" : ""}.\n`;

  if (subcommand === "publish") {
    requireOptions(options, ["channel"]);
    const root = path.resolve(options.root || ".");
    const { manifest, signature } = JSON.parse(await readFile(path.join(root, MANIFEST_FILE), "utf8"));
    if (!signature) throw new Error(`${MANIFEST_FILE} is unsigned: build with MOBILE_BUNDLE_SIGNING_KEY set, then publish.`);
    const zip = (await readFile(path.join(root, ZIP_FILE))).toString("base64");
    const answer = await call("POST", "/api/mobile/bundles", { channel: options.channel, manifest, signature, zip });
    write(`Published ${answer.version} on ${answer.channel}.\n`);
    return 0;
  }
  if (subcommand === "withdraw") {
    requireOptions(options, ["channel"]);
    if (positionals.length !== 1) throw new Error(`withdraw takes the version.\n\n${USAGE}`);
    await call("POST", "/api/mobile/bundles/withdraw", { channel: options.channel, version: positionals[0] });
    write(`Withdrew ${positionals[0]} on ${options.channel}: devices running it move back on their next check.\n`);
    return 0;
  }
  if (subcommand === "pin") {
    if (positionals.length !== 2) throw new Error(`pin takes the channel and the version.\n\n${USAGE}`);
    write(channelState(await call("POST", "/api/mobile/bundles/pin", { channel: positionals[0], version: positionals[1] })));
    return 0;
  }
  if (["unpin", "pause", "resume", "status"].includes(subcommand)) {
    if (positionals.length !== 1) throw new Error(`${subcommand} takes the channel.\n\n${USAGE}`);
    const channel = positionals[0];
    if (subcommand === "status") {
      const answer = await call("GET", "/api/mobile/bundles/status", { channel });
      write(channelState(answer));
      for (const bundle of answer.bundles) {
        const range = `native ${bundle.minNativeVersion}${bundle.maxNativeVersion ? ` to ${bundle.maxNativeVersion}` : " and up"}`;
        write(`  ${bundle.version}  ${bundle.status}  ${range}  applied ${bundle.applied}, failed ${bundle.failures}\n`);
      }
      if (answer.next) write("  (older bundles not shown)\n");
      return 0;
    }
    const answer = subcommand === "unpin"
      ? await call("POST", "/api/mobile/bundles/unpin", { channel })
      : await call("POST", "/api/mobile/bundles/pause", { channel, paused: subcommand === "pause" });
    write(channelState(answer));
    return 0;
  }
  write(`${USAGE}\n`);
  return subcommand === "help" || subcommand === "--help" ? 0 : 1;
}

export { generateBundleKey, runMobileBundle };
