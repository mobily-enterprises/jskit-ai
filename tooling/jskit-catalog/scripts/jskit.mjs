#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  canonicalLocale,
  checkTranslations,
  exportTranslations,
  formatCheckReport,
  formatExportSummary
} from "./i18n.mjs";
import { formatAgentsBlockWrite, writeAgentsBlock } from "./agents-block.mjs";
import { runBuild } from "./mobile-build.mjs";
import { runMobileBundle } from "./mobile-bundle.mjs";
import { runStorePurchases } from "./store-purchases.mjs";
import { serveBrowserTestTarget } from "./browser-test-server.mjs";
import { runTestBounds } from "./browser-test-times.mjs";
import { checkMaterial3, formatMaterial3Report } from "./material3.mjs";
import { packageNix } from "./package-nix.mjs";
import { CATALOG_PATH, runProjectCheck } from "./project-check.mjs";
import { updateProject } from "./project-packages.mjs";
import { formatRedundantReleaseManifests } from "./project-manifests.mjs";
import { runTests } from "./testing/command.mjs";
import { runMigrationHistory } from "./testing/databases.mjs";
import { runVerify, runVerifyPass } from "./verify.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const I18N_SUBCOMMANDS = new Set(["export", "check"]);

function usage() {
  return [
    "Usage:",
    "  jskit update [--root <path>] [--no-install] [--next-line] [--manifest <path> ...]",
    "  jskit add <package> ... [--root <path>] [--no-install] [--next-line]",
    "  jskit check [--root <path>] [--manifest <path> ...]",
    "  jskit check m3 [<path> ...] [--root <path>]",
    "  jskit agents [--root <path>]",
    "  jskit i18n export <locale> [--root <path>]",
    "  jskit i18n check <locale> [--root <path>]",
    "  jskit package nix [--root <path>]",
    "  jskit build --mobile [--root <path>] [--build-number <n>]",
    "  jskit mobile-bundle keygen|publish|withdraw|pin|unpin|pause|resume|status ...",
    "  jskit store-purchases reconcile --source app_store|google_play --report <file> --server <url> --as <user> --from <date> --before <date>",
    "  jskit test [node options] [files or globs]",
    "  jskit test --list [node options] [files or globs]",
    "  jskit test-bounds record --browser --reason <why> [times file]",
    "  jskit migration-history",
    "  jskit verify [args for the last part]",
    "  jskit verify --list [files]",
    "  jskit verify-pass [--commit <name>=<sha> ...]",
    "  jskit browser-test-server [host] [port] [workers]",
    "",
    "Commands:",
    "  update       Set the root's @jskit-ai/jskit-catalog to this published catalog's exact version and every other",
    "               @jskit-ai/* entry, in the root and in each module its npm workspaces or its jskitRelease.manifests",
    "               name, to this catalog's version of the package, run npm install, and write this catalog's JSKIT",
    "               block in AGENTS.md (jskit agents).",
    "  add          Put each named JSKIT package the root's package.json declares in no dependency field in its",
    "               dependencies at this catalog's exact version, then align, install and check as update does. Run",
    "               the app's own jskit (npx jskit add) so that the versions are its installed catalog's.",
    "               An app stays on its JSKIT line, the major of its @jskit-ai/jskit-catalog version (major.minor for",
    "               0.x), since a release that breaks apps starts a new line: when this catalog is on a later line,",
    "               update and add change nothing and run the latest published catalog of the app's line with the same",
    "               arguments instead; with --next-line they move the app to this catalog's line and, after the",
    "               install, print each package that moved line with the Breaking entries of its CHANGELOG.md since",
    "               the app's version. They refuse a catalog on an earlier line than the app's.",
    "  check        Fail when manifests or package-lock.json contain stale, mixed, or private singleton JSKIT stacks",
    "               (a root without @jskit-ai/jskit-catalog, or a root or module @jskit-ai/* entry that is not this",
    "               catalog's exact version of the package, or a package it does not list, each naming its file and",
    "               npm run jskit:update), or when the app's own source imports from an @jskit-ai/* package a name the",
    "               installed release does not export (imports/missing-export) or a subpath its package.json exports",
    "               does not have (imports/missing-subpath), which Node refuses at load: it reads each static import and",
    "               re-export, follows export * from across files and packages, never runs a module, and leaves alone a",
    "               name behind a CommonJS or unresolved module; update runs the same part after its install and puts",
    "               the previous install back when it fails. It fails when application source breaks a rule of the",
    "               JSKIT Material 3 guide: a navigation rule (nav/*),",
    "               such as history or window.location navigation, a hand-built in-app path, a back control other than",
    "               the shell's Up arrow, an inner page without a declared parent or a main-navigation page that",
    "               declares one, a visual rule (m3/*), such as a raw colour, an MDI icon, an outlined card or a",
    "               fixed button height, or a rule for using components (ui/*), such as a prop a JSKIT component",
    "               no longer has. It also fails when",
    "               a package script runs tests outside the machine's test budget (test/*): node --test instead of",
    "               jskit test, a fixed test concurrency or worker count, a Vitest config whose workers do not come",
    "               from testConcurrency() of @jskit-ai/jskit-catalog/test-budget, or a Playwright config whose",
    "               workers do not come from browserTestWorkers() of @jskit-ai/jskit-catalog/browser-tests (half the",
    "               budget, as each worker drives a browser and often its own app server). A Playwright",
    "               config with a webServer uses browserTestConfig() of @jskit-ai/jskit-catalog/browser-tests (one",
    "               production-build server and database per worker), never a development server, and every one",
    "               has a globalTimeout; one built by browserTestConfig() keeps its time reporter and global teardown",
    "               beside any of its own, in every case it chooses (test/playwright-time-reporter). It fails when",
    "               test-time-bounds.json bounds a file that does not exist (test/time-bound-stale), or adds or raises",
    "               a bound, since where the checkout's work began (its merge base with origin/HEAD or origin/main, or",
    "               HEAD's parent on that branch), without a reason of its own (test/time-bound-reason). It fails on the",
    "               app's test sources (test/*): a test file that waits a fixed",
    "               time (waitForTimeout, a setTimeout promise, an awaited sleep; not a timer racing another wait in",
    "               Promise.race, nor a poll loop's interval) without `// jskit-test: fixed-wait - <what the window",
    "               proves, or the latency the stand-in simulates>` on the line before, a test script, runner config",
    "               or test file that names the test database itself, a script that gives jskit test the files node's",
    "               default pattern selects anyway (so npm test -- <file> would run them all), a CI workflow whose",
    "               TEST_DB_NAME or BROWSER_TEST_DB_NAME is its DB_NAME, and a root Vite",
    "               config whose dts writes a generated file into src. It fails when two table resources",
    "               (defineTableResource) of the app and its installed JSKIT packages share a table or a name",
    "               (data/one-resource-per-table), when a system",
    "               scope (a feature's systemScope, a systemContext() call) gives no literal reason (data/system-scope),",
    "               when an infrastructure exception or a feature's system scope is not listed in the checked-in",
    "               jskit-data-access.json (data/baseline), when a module requires runtime.database or",
    "               runtime.resources outside an infrastructure exception, or another capability that hands out power",
    "               past the owners that the baseline's systemScopes does not list (data/runtime-capability), when an",
    "               eslint-disable or an inline eslint config comment turns off a data-access rule, or a disable names",
    "               no rule (data/lint-disabled), when the app's ESLint config does not make every data-access rule an",
    "               error in a server file or ignores server code (data/lint-config), or when the table resource a",
    "               lookup field or a CRUD list screen searches defines no searchSchema.q (data/search-q). It lists",
    "               every system scope and every file the infrastructure exception lifts past the data-access lint",
    "               rules for review. It fails when an application package's manifest",
    "               (jskit.capabilities) misses a capability its features (server providers) provide or require, or",
    "               provides one none of them does, or its installRequires marks one they require or the manifest does",
    "               not (manifest/capabilities), and lists for review each requirement no feature has that",
    "               installRequires does not mark (only install time may need it). When the app has a package.nix",
    "               that jskit package nix wrote, it fails when that file is not the one this release writes",
    "               (package/nix-current), when package.json lacks what the package needs (package/nix-manifest), or",
    "               when package-lock.json names a dependency a build with no network cannot fetch by its hash",
    "               (package/nix-offline). In an app whose package.json declares @jskit-ai/jskit-catalog, it fails when",
    "               AGENTS.md lacks this catalog's JSKIT block, or its block differs (agents/jskit-block). It fails",
    "               when the app's server.js creates Fastify without a trustProxy option (server/trust-proxy), which",
    "               behind a reverse proxy sees every request as the proxy's; options it cannot read pass. It fails",
    "               when server.js sends a file with reply.sendFile() itself (server/web-build-cache), which browsers",
    "               fetch again on every load, uncompressed: @jskit-ai/kernel's createWebBuildResponses() sends the",
    "               web build. In an app whose JSKIT packages need Capacitor (@jskit-ai/mobile-capacitor), it fails",
    "               when a Capacitor package the app declares, its native android/ or ios/ project, its Capacitor",
    "               config or config/public.js's config.mobile.android is not on the Capacitor major they need",
    "               (capacitor/*), and update refuses before changing anything, naming npx cap migrate and the other",
    "               steps.",
    "  check m3     Check application UI source against the JSKIT Material 3 guide alone, with each finding's guide",
    "               section and every exception: the whole app, or only the given files and directories (a section,",
    "               or a task's changed files). Plain jskit check applies the same rules to the whole app.",
    "  agents       Write this catalog's JSKIT app guidance (the guide's links and the rules no check enforces) in",
    "               AGENTS.md: between its JSKIT markers, or at the top of a file without them, made if absent. Text",
    "               outside the markers stays as it is.",
    "  i18n export  Write the English messages of the installed JSKIT packages to src/locales/<locale>/jskit.json",
    "               for translators, keeping existing translations and extra keys.",
    "  i18n check   Compare src/locales/<locale>/jskit.json with the installed packages' English; fail on missing keys,",
    "               invalid messages or placeholder mismatches, and list extra keys and untranslated messages.",
    "  package nix  Write package.nix, which builds the app as one Nix package with no network access: npm installs",
    "               package-lock.json from tarballs Nix fetched by their integrity hashes, runs the install scripts",
    "               and the build script, and the package keeps the app with its production dependencies. Its bin/",
    "               holds <name> (the start script), <name>-check, <name>-prepare and, with a db:migrate script,",
    "               <name>-migrate. The file is the same for every app, so a changed lock file needs no new one. It",
    "               writes nothing when the lock names a dependency it cannot fetch that way (git, a local file, no",
    "               integrity hash), the app has no start script, or a package.nix it did not write is there.",
    "  build        --mobile: the app's screens for its Capacitor app, with Vite's relative base and mobile mode,",
    "               into capacitor.config.json's webDir, calling config.mobile.apiBaseUrl; no service worker. With",
    "               package.json's jskit.mobile.minNativeVersion, also the live bundle: mobile-bundle.zip and",
    "               mobile-bundle.manifest.json, signed with MOBILE_BUNDLE_SIGNING_KEY; it fails when native code changed",
    "               and minNativeVersion was not raised.",
    "  mobile-bundle  keygen: a new bundle key. publish, withdraw, pin, unpin, pause, resume, status: the app's live",
    "               bundles on its server (a service key in JSKIT_SERVICE_KEY, acting as --as).",
    "  store-purchases  reconcile: sends a store's downloaded financial report to the app's server (a service key in",
    "               JSKIT_SERVICE_KEY, acting as --as), which matches it with its purchase ledger; prints the differences.",
    "  test         Run node --test with these arguments, test files in parallel within the machine's test budget:",
    "               V64_TEST_CONCURRENCY when it is a positive whole number, otherwise half of the machine's CPUs",
    "               (at least 1). A file whose first line is `// jskit-test: alone - <reason>` runs after the others,",
    "               on its own. Test files, and the processes they start, connect only to loopback, unix sockets and",
    "               the database host (DB_HOST, DATABASE_URL): any other connection fails with",
    "               JSKIT_TEST_NETWORK_REFUSED, unless the file's first line is `// jskit-test: network - <reason>`.",
    "               With --databases, each file running at once gets its own copy of TEST_DB_NAME,",
    "               restored from a schema snapshot (the app's knexfile.js and @jskit-ai/database-runtime), rows",
    "               included, before each file, with the app's DB_CLIENT. With no usable TEST_DB_NAME, the files",
    "               run one at a time on the connected database; a run that gets fewer databases than its budget",
    "               asked for (no TEST_DB_NAME, or copies the database user may not create) says why at its start",
    "               and end, and fails, unless V64_TEST_CONCURRENCY is set to what the databases allow. Given no",
    "               files, it fails when a file under tests/ is named as a test (x.integration.js, x.spec.js) that",
    "               node's default pattern would leave out; a database test is named x.integration.test.js. With",
    "               --list it prints the files that run would take, one per line, then Total: <n> file(s), and runs",
    "               nothing, preparing no database. Each test gets the command's --test-timeout, else",
    "               test-time-bounds.json's testMs (10 s unless the file says otherwise).",
    "  test-bounds  record --browser: write, in test-time-bounds.json's browser.tests, the measured exception of each",
    "               browser test that passed in the last run (or the run whose times file is given) in more than half",
    "               its budget: twice its longest time, rounded up to the next 5 s, with that time and the reason",
    "               given. Run the tests with --timeout=0 first, so each runs to its end, one with an exception too; it",
    "               refuses after a run without JSKIT's time reporter. It removes no entry: it names those of the specs",
    "               the last run ran whose test that run did not report, to remove by hand when renamed or deleted.",
    "  migration-history",
    "               Prove the full migration history, which test runs never replay (they restore TEST_DB_NAME and its",
    "               copies from a stored snapshot): replay every migration of the app and its packages, or the knexfile's",
    "               testDatabaseSchema build, from empty into TEST_DB_NAME, require a second pass to find nothing left,",
    "               compare the tables, definitions and rows built with the test snapshot (all but when each migration",
    "               ran), and leave TEST_DB_NAME as the snapshot. It fails, saying what differs, when a migration builds",
    "               something else on each replay. Run it as its own check, beside the test suite.",
    "  verify       Run the app's whole check: first its JSKIT check (plain jskit check's rules), which fails the run",
    "               before anything else when it fails, then the npm scripts package.json's jskitVerify.parts names, in",
    "               order (a part whose script is jskit check is not run again), every one though an earlier one",
    "               failed (a failed part marked stopsTheRun ends the run), then names each failed part and exits with",
    "               the first one's status, once per exact tree: a whole run that passes records what it checked in",
    "               node_modules/.cache/jskit/verify-passes/ (the project's tree, the other checkouts",
    "               jskitVerify.checkouts names, each one's installed dependencies, the settings jskitVerify.settings",
    "               declares, Node's version, the JSKIT check's catalog and the parts), and a whole run on the same",
    "               inputs prints that record and runs nothing. Working changes, inputs it can't read, a failed or",
    "               interrupted run, a tree that changed while it ran and a run given args (they go to the last part",
    "               that runs) run and record nothing. --list [files] runs nothing, not even the JSKIT check: it",
    "               prints the files a run of those files would take, one per line, then Total: <n> file(s), as jskit",
    "               test --list does (npm run verify --list hands it over as npm_config_list), asking the part the",
    "               files go to, the last that runs: a jskit test part, or a playwright test part (Playwright's own",
    "               --list); the parts before it (lint, checks) are not listed. It exits 2, saying why, for an option,",
    "               a file that part doesn't take, or that part being one that can't list.",
    "  verify-pass  A CI run's first step: name the pass for the project's exact tree and the given commits of the",
    "               other repositories it checks out, ask GitHub (GITHUB_TOKEN, GITHUB_REPOSITORY) whether an artifact",
    "               of that name is kept, and write name and reuse to GITHUB_OUTPUT; the run records the artifact only",
    "               when it passed.",
    "  browser-test-server",
    "               Serve the app for a host's browser test run, such as a Vibe64 Outputs target with Data test, on",
    "               [host] [port] (else HOST and PORT): [workers] servers (1 to 64, else 1) of the app's",
    "               playwright.config.mjs browserTestConfig(), worker i on port+i, on the production build, each with",
    "               the database its prepare module gives that worker, its test-only env and APP_ENV=test. The",
    "               host's suite runs against them with PLAYWRIGHT_BASE_URL (and PLAYWRIGHT_WORKER_TARGETS for",
    "               several), [port] in PLAYWRIGHT_PORT, so each worker opens only its own server's database, and",
    "               the login state the host supplies. It runs until it is stopped.",
    "",
    "<locale> is a BCP 47 language tag, such as fr or pt-BR."
  ].join("\n");
}

function parseArgs(argv = []) {
  const args = [...argv];
  const commandArgument = String(args.shift() || "").trim().toLowerCase();
  const command = commandArgument === "--help" || commandArgument === "-h"
    ? "help"
    : commandArgument;
  if (command === "test" || command === "test-bounds" || command === "browser-test-server" || command === "migration-history" || command === "verify" ||
    command === "verify-pass" || command === "build" || command === "store-purchases" ||
    command === "mobile-bundle") {
    return { command, args };
  }
  const options = {
    command,
    projectRoot: process.cwd(),
    install: true
  };
  const positionals = [];

  while (args.length > 0) {
    const argument = String(args.shift() || "").trim();
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    if ((command === "i18n" || command === "check" || command === "package" || command === "add") && argument &&
      !argument.startsWith("-")) {
      positionals.push(argument);
      continue;
    }
    if (argument === "--no-install") {
      options.install = false;
      continue;
    }
    if (argument === "--next-line") {
      options.nextLine = true;
      continue;
    }
    if (argument === "--manifest") {
      const value = args.shift();
      if (!value || value.startsWith("--")) throw new Error("--manifest requires a package.json path.");
      (options.additionalManifests ||= []).push(value);
      continue;
    }
    if (argument === "--root") {
      const value = String(args.shift() || "").trim();
      if (!value) {
        throw new Error("--root requires a path.");
      }
      options.projectRoot = path.resolve(value);
      continue;
    }
    if (argument.startsWith("--root=")) {
      options.projectRoot = path.resolve(argument.slice("--root=".length));
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }

  if (options.help || command === "help") {
    return options;
  }
  if (options.nextLine && command !== "update" && command !== "add") {
    throw new Error("--next-line is only valid with jskit update and jskit add.");
  }
  if (command === "i18n") {
    return parseI18nArgs(options, positionals);
  }
  if (command === "package") {
    return parsePackageArgs(options, positionals);
  }
  if (command === "check" && positionals.length > 0) {
    return parseMaterial3Args(options, positionals);
  }
  if (command === "add") {
    if (options.additionalManifests) {
      throw new Error("--manifest is only valid with jskit update and jskit check.");
    }
    if (positionals.length < 1) {
      throw new Error("jskit add needs one or more JSKIT packages, such as @jskit-ai/push-core.");
    }
    return {
      command, packageIds: positionals, projectRoot: options.projectRoot, install: options.install,
      ...(options.nextLine && { nextLine: true })
    };
  }
  if (command === "agents") {
    if (options.additionalManifests) {
      throw new Error("--manifest is only valid with jskit update and jskit check.");
    }
    if (!options.install) {
      throw new Error("--no-install is only valid with jskit update and jskit add.");
    }
    return { command, projectRoot: options.projectRoot };
  }
  if (command !== "update" && command !== "check") {
    throw new Error(usage());
  }
  if (command === "check" && options.install === false) {
    throw new Error("--no-install is only valid with jskit update and jskit add.");
  }
  return options;
}

function parseI18nArgs(options, positionals) {
  const [subcommandArgument = "", locale, unexpected] = positionals;
  const subcommand = subcommandArgument.toLowerCase();
  if (!I18N_SUBCOMMANDS.has(subcommand)) {
    throw new Error(usage());
  }
  if (unexpected !== undefined) {
    throw new Error(`Unknown argument: ${unexpected}`);
  }
  if (!options.install) {
    throw new Error("--no-install is only valid with jskit update and jskit add.");
  }
  if (options.additionalManifests) {
    throw new Error("--manifest is only valid with jskit update and jskit check.");
  }
  if (!locale) {
    throw new Error(`jskit i18n ${subcommand} needs a locale, such as fr or pt-BR.`);
  }
  return {
    command: "i18n",
    subcommand,
    locale: canonicalLocale(locale),
    projectRoot: options.projectRoot
  };
}

function parseMaterial3Args(options, positionals) {
  const [check, ...paths] = positionals;
  if (check !== "m3") {
    throw new Error(`Unknown argument: ${check}`);
  }
  if (options.additionalManifests) {
    throw new Error("--manifest is only valid with jskit update and jskit check.");
  }
  if (!options.install) {
    throw new Error("--no-install is only valid with jskit update and jskit add.");
  }
  return {
    command: "check-m3",
    paths,
    projectRoot: options.projectRoot
  };
}

function parsePackageArgs(options, positionals) {
  const [kind, unexpected] = positionals;
  if (!kind) {
    throw new Error(usage());
  }
  if (kind !== "nix") {
    throw new Error(`Unknown argument: ${kind}`);
  }
  if (unexpected !== undefined) {
    throw new Error(`Unknown argument: ${unexpected}`);
  }
  if (options.additionalManifests) {
    throw new Error("--manifest is only valid with jskit update and jskit check.");
  }
  if (!options.install) {
    throw new Error("--no-install is only valid with jskit update and jskit add.");
  }
  return { command: "package-nix", projectRoot: options.projectRoot };
}

async function runPackageNix({ projectRoot }) {
  const result = await packageNix({ projectRoot });
  if (!result.ok) {
    throw new Error(`jskit package nix wrote nothing:\n- ${result.issues.join("\n- ")}`);
  }
  const node = result.node ? `Node.js ${result.node}` : "Nixpkgs' default Node.js (package.json names no engines.node)";
  process.stdout.write([
    `${result.changed ? "Wrote package.nix" : "package.nix is already current"}: ${result.name} ${result.version} on ${node}, ` +
      `${result.downloads} npm downloads pinned by package-lock.json. Commit it; it needs no change when the lock does.`,
    "Its programs, in the package's bin/:",
    ...result.programs.map(({ name, does }) => `- ${name} ${does}`)
  ].join("\n") + "\n");
}

async function runMaterial3({ projectRoot, paths }) {
  const result = await checkMaterial3({ projectRoot, paths });
  const report = formatMaterial3Report(result);
  if (!result.ok) {
    throw new Error(report);
  }
  process.stdout.write(`${report}\n`);
}

async function runI18n({ subcommand, locale, projectRoot }) {
  if (subcommand === "export") {
    const result = await exportTranslations({ projectRoot, locale });
    process.stdout.write(`${formatExportSummary(result, projectRoot)}\n`);
    return;
  }
  const result = await checkTranslations({ projectRoot, locale });
  const report = formatCheckReport(result, projectRoot);
  if (!result.ok) {
    throw new Error(report);
  }
  process.stdout.write(`${report}\n`);
}

async function readCatalog() {
  return JSON.parse(await readFile(CATALOG_PATH, "utf8"));
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help || options.command === "help") {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (options.command === "i18n") {
    await runI18n(options);
    return;
  }
  if (options.command === "check-m3") {
    await runMaterial3(options);
    return;
  }
  if (options.command === "package-nix") {
    await runPackageNix(options);
    return;
  }
  if (options.command === "build") {
    process.exitCode = await runBuild(options.args);
    return;
  }
  if (options.command === "store-purchases") {
    process.exitCode = await runStorePurchases(options.args);
    return;
  }
  if (options.command === "mobile-bundle") {
    process.exitCode = await runMobileBundle(options.args);
    return;
  }
  if (options.command === "test") {
    process.exitCode = await runTests(options.args);
    return;
  }
  if (options.command === "test-bounds") {
    process.exitCode = runTestBounds(options.args);
    return;
  }
  if (options.command === "verify") {
    process.exitCode = await runVerify({ argv: options.args });
    return;
  }
  if (options.command === "verify-pass") {
    process.exitCode = await runVerifyPass({ argv: options.args });
    return;
  }
  if (options.command === "migration-history") {
    process.exitCode = await runMigrationHistory();
    return;
  }
  if (options.command === "browser-test-server") {
    await serveBrowserTestTarget(options.args);
    return;
  }
  if (options.command === "agents") {
    process.stdout.write(`${formatAgentsBlockWrite(await writeAgentsBlock(options))}\n`);
    return;
  }

  const catalog = await readCatalog();
  if (options.command === "update" || options.command === "add") {
    const result = await updateProject({
      projectRoot: options.projectRoot,
      catalog,
      additionalManifests: options.additionalManifests,
      install: options.install,
      addPackageIds: options.packageIds,
      nextLine: options.nextLine,
      commandArgs: argv
    });
    if (result.stayedOnLine) {
      process.stdout.write(`${result.stayedOnLine.message}\n`);
      process.exitCode = result.stayedOnLine.status;
      return;
    }
    if (options.command === "add") {
      for (const { packageId, version } of result.addedPackages) {
        process.stdout.write(`Added ${packageId} ${version} to package.json.\n`);
      }
      const declared = options.packageIds.filter((packageId) =>
        !result.addedPackages.some((added) => added.packageId === packageId));
      if (declared.length > 0) {
        process.stdout.write(`package.json declares ${declared.join(", ")} already; jskit add left ${declared.length > 1 ? "them" : "it"}.\n`);
      }
    }
    if (result.redundantReleaseManifests.length > 0) {
      process.stdout.write(`${formatRedundantReleaseManifests(result.redundantReleaseManifests)}\n`);
    }
    for (const { packageId, replacedBy } of result.retiredPackages) {
      process.stdout.write(`Removed ${packageId}, which this release retired: ${replacedBy} replaced it.\n`);
    }
    if (result.changedFiles.length < 1) {
      process.stdout.write(`JSKIT manifests already match catalog ${result.catalogVersion}.\n`);
    } else {
      process.stdout.write(
        `Aligned ${result.changedFiles.length} manifest(s) to JSKIT catalog ${result.catalogVersion}:\n` +
        `${result.changedFiles.map((file) => `- ${file}`).join("\n")}\n`
      );
    }
    if (result.addedMigrations.length > 0) {
      process.stdout.write(
        `The update installed ${result.addedMigrations.length} new package migration(s); run npm run db:migrate before ` +
        `the app serves requests, since the new packages read what they create:\n` +
        `${result.addedMigrations.map((entry) => `- ${entry}`).join("\n")}\n`
      );
    }
    if (result.uncomparedPackages.length > 0) {
      process.stdout.write(
        `The update could not tell whether ${result.uncomparedPackages.length} updated package(s) add migrations, since ` +
        `node_modules did not hold their previous versions; run npm run db:migrate before the app serves requests:\n` +
        `${result.uncomparedPackages.map(({ packageId, previousVersion, version }) =>
          `- ${packageId} ${previousVersion} -> ${version}`).join("\n")}\n`
      );
    }
    if (!options.install) {
      process.stdout.write(
        "Skipped npm install; run it before jskit check. If it installs new package migrations, run npm run db:migrate " +
        "before the app serves requests.\n"
      );
    }
    if (result.breakingReport) {
      process.stdout.write(`${result.breakingReport}\n`);
    }
    process.stdout.write(`${formatAgentsBlockWrite(await writeAgentsBlock(options))}\n`);
    return;
  }

  const { ok, report } = await runProjectCheck(options);
  if (!ok) throw new Error(report);
  process.stdout.write(`${report}\n`);
}

function isCliEntrypoint(argvPath = process.argv[1]) {
  if (!argvPath) {
    return false;
  }
  try {
    return realpathSync(argvPath) === realpathSync(SCRIPT_PATH);
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

export { isCliEntrypoint, main, parseArgs, usage };
