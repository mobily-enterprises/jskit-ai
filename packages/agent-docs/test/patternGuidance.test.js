import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describeSourceFile } from "../../../scripts/agent-docs-source-symbols.mjs";

const execFileAsync = promisify(execFile);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function indexedTargets(source = "") {
  return [...String(source).matchAll(
    /^- (?:Read|Examples): \[[^\]]+\]\(([^)]+)\)$/gmu
  )].map((match) => match[1]);
}

async function assertIndexedTargetsExist(indexPath) {
  const source = await readFile(indexPath, "utf8");
  const targets = indexedTargets(source);
  assert.ok(targets.length > 0);
  assert.equal(targets.length % 2, 0);
  for (const target of targets) {
    await access(path.resolve(path.dirname(indexPath), decodeURIComponent(target)));
  }
  return source;
}

test("JSKIT documentation publishes complete pattern pages and self-contained indexes", async () => {
  const skill = await readFile(path.join(packageRoot, "skills/jskit/SKILL.md"), "utf8");
  const appOperations = await readFile(
    path.join(packageRoot, "skills/jskit/references/app-operations.md"),
    "utf8"
  );
  const patternIndex = await assertIndexedTargetsExist(
    path.join(packageRoot, "reference/autogen/PATTERN_INDEX.md")
  );
  const skillPatternIndex = await assertIndexedTargetsExist(
    path.join(packageRoot, "skills/jskit/references/pattern-index.md")
  );
  const publicPatternIndex = await readFile(
    path.join(packageRoot, "site/patterns/index.md"),
    "utf8"
  );
  const publicCrudPattern = await readFile(
    path.join(packageRoot, "site/patterns/crud/crud-contract.md"),
    "utf8"
  );
  const referenceIndex = await readFile(path.join(packageRoot, "reference/autogen/README.md"), "utf8");

  assert.match(skill, /Pattern-first implementation/);
  assert.match(skill, /references\/pattern-index\.md/);
  assert.match(skill, /do not install a runtime package merely to read them/u);
  assert.match(skill, /Do not write or consult receipts/);
  assert.match(skill, /There is no current JSKIT Doctor command/);
  assert.match(appOperations, /There is no supported `jskit doctor` command/);
  assert.match(appOperations, /Runtime startup owns the capability\/provider graph/);
  assert.match(appOperations, /bundled source pattern index/u);
  assert.doesNotMatch(`${skill}\n${appOperations}`, /scaffoldShape|scaffoldMode|feature-lane|handmade-feature|containerTokens/u);

  for (const index of [patternIndex, skillPatternIndex]) {
    assert.match(index, /crud\/crud-contract/);
    assert.match(index, /database\/table-resource/);
    assert.doesNotMatch(index, /node_modules\/@jskit-ai\//u);
  }
  assert.match(patternIndex, /\.\.\/\.\.\/skills\/jskit\/references\/patterns\/crud\/crud-contract\/PATTERN\.md/u);
  assert.match(skillPatternIndex, /patterns\/crud\/crud-contract\/PATTERN\.md/u);
  assert.match(publicPatternIndex, /\[Owner-scoped CRUD contract\]\(\/patterns\/crud\/crud-contract\)/u);
  assert.match(publicCrudPattern, /# Owner-scoped CRUD contract/u);
  assert.match(publicCrudPattern, /Browse the complete example tree/u);
  assert.doesNotMatch(
    referenceIndex,
    /jskit-cli|create-app|crud-server-generator|feature-server-generator|crud-ui-generator|ui-generator/u
  );
});

// npm's own pack decides what ships. `npm pack --dry-run --json` lists the archive's files without writing it or running
// any lifecycle script, so each indexed path is checked against what an install would unpack, in one npm process with a
// test-only environment. The packed manifest's dependencies, which are what an install would add beside it, name no
// other JSKIT package.
test("a clean install of the packed agent-docs package has no dangling indexed paths", async () => {
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => ["PATH", "HOME", "NODE_OPTIONS"].includes(key) || key.startsWith("JSKIT_TEST_")));
  const packed = await execFileAsync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: packageRoot, env: environment });
  const [{ files }] = JSON.parse(packed.stdout);
  const shipped = new Set(files.map((file) => file.path));

  assert.ok(shipped.has("package.json"));
  const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  assert.equal(manifest.name, "@jskit-ai/agent-docs");
  assert.deepEqual(
    ["dependencies", "optionalDependencies", "peerDependencies"]
      .flatMap((field) => Object.keys(manifest[field] ?? {}))
      .filter((name) => name.startsWith("@jskit-ai/")),
    []
  );
  for (const indexPath of ["reference/autogen/PATTERN_INDEX.md", "skills/jskit/references/pattern-index.md"]) {
    assert.ok(shipped.has(indexPath), `${indexPath} ships`);
    const targets = indexedTargets(await readFile(path.join(packageRoot, indexPath), "utf8"));
    assert.ok(targets.length > 0, indexPath);
    for (const target of targets) {
      // A PATTERN.md is a file the archive holds; an example/ folder is one it holds files under.
      const shippedPath = path.posix.normalize(path.posix.join(path.posix.dirname(indexPath), decodeURIComponent(target)));
      const holds = shippedPath.endsWith("/") ? [...shipped].some((file) => file.startsWith(shippedPath)) : shipped.has(shippedPath);
      assert.ok(holds, `${indexPath} indexes ${target}, which the packed package does not hold`);
    }
  }
});

test("generated reference maps state the exclusions the generator actually applies", async () => {
  const excludesLine = (source) => source.match(/^- Excludes: .+$/mu)?.[0];
  const kernelMap = await readFile(path.join(packageRoot, "reference/autogen/KERNEL_MAP.md"), "utf8");
  const packageMap = await readFile(path.join(packageRoot, "reference/autogen/packages/kernel.md"), "utf8");

  assert.equal(excludesLine(kernelMap), excludesLine(packageMap));
  for (const excluded of ["node_modules/", ".jskit/", "skills/jskit/references/patterns/", "*.test.*", "*.vitest.*"]) {
    assert.ok(excludesLine(kernelMap).includes(`\`${excluded}\``), `Excludes line is missing ${excluded}.`);
  }
});

test("generated reference maps list the types a module declares with @typedef", () => {
  const typesModule = [
    "// The types of the booking capabilities, for features that require them.",
    "",
    "/** @typedef {ReturnType<typeof import(\"./bookingEngine.js\").createBookingEngine>} BookingEngine */",
    "/** @typedef {Readonly<Record<string, { id: string }>>} BookingIndex The bookings by id. */",
    "",
    "/**",
    " * The `booking.clock` contract.",
    " * @typedef {object} BookingClock",
    " * @property {() => Date} now",
    " */",
    "",
    "function createBookingIndex() {",
    "  /** @typedef {string} LocalOnly */",
    "  return {};",
    "}",
    "",
    "export { createBookingIndex };"
  ].join("\n");

  assert.deepEqual(describeSourceFile("types.js", typesModule), {
    exportedSymbols: ["createBookingIndex()", "type BookingEngine", "type BookingIndex", "type BookingClock"],
    localFunctions: []
  });
  assert.deepEqual(describeSourceFile("types.js", "/** @typedef {object} Empty */\n\nexport {};\n").exportedSymbols, [
    "type Empty"
  ]);
});

test("the JSKIT skill points at the bundled typed-features guide and heuristic", async () => {
  const skill = await readFile(path.join(packageRoot, "skills/jskit/SKILL.md"), "utf8");
  const guide = await readFile(path.join(packageRoot, "skills/jskit/references/typed-features.md"), "utf8");
  assert.ok(skill.includes("(references/typed-features.md)"), "SKILL.md does not link references/typed-features.md.");
  assert.match(skill, /\(references\/typed-features\.md\) and its heuristic/u, "SKILL.md does not point at the heuristic.");
  assert.match(skill, /Before writing server code, read \[typed features\]/u, "SKILL.md does not send server work to typed features first.");
  const guideIndex = await readFile(path.join(packageRoot, "site/guide/index.md"), "utf8");
  assert.match(guideIndex, /\[Typed features\]\(\/guide\/framework\/typed-features\): read before writing any\s+server/u);
  assert.ok(guide.includes("](heuristics/typed-features.md)"), "The bundled guide does not link its heuristic.");
  await access(path.join(packageRoot, "skills/jskit/references/heuristics/typed-features.md"));
  const heuristicsIndex = await readFile(path.join(packageRoot, "heuristics/INDEX.md"), "utf8");
  assert.match(heuristicsIndex, /\(\.\/typed-features\.md\)/u);
});

// The anchor VitePress gives a plain-words heading: lower case, each run of other characters one hyphen.
function headingAnchor(heading) {
  return heading.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
}

function guideSections(guide) {
  return guide.split(/^## /mu).slice(1).map((chunk) => ({
    title: chunk.split("\n")[0],
    body: chunk,
    rules: chunk.split(/^### /mu).slice(1).map((rule) => ({ title: rule.split("\n")[0], body: rule }))
  }));
}

test("the typed-features guide gives each rule what, why and good and bad code", async () => {
  const guide = await readFile(path.join(packageRoot, "site/guide/framework/typed-features.md"), "utf8");
  const sections = guideSections(guide);
  assert.deepEqual(sections.map((section) => section.title), [
    "The rule",
    "Features",
    "Actions",
    "Services and repositories",
    "Errors",
    "Tests",
    "Files and layout",
    "Checks",
    "A whole feature"
  ]);
  const rules = sections.filter((section) => !["The rule", "Checks", "A whole feature"].includes(section.title)).flatMap((section) => section.rules);
  assert.ok(rules.length >= 30, "The guide lost rules.");
  const dataAccess = await readFile(path.join(packageRoot, "site/guide/framework/data-access.md"), "utf8");
  const dataAccessAnchors = new Set([...dataAccess.matchAll(/^#{2,3} (.+)$/gmu)].map((match) => headingAnchor(match[1])));
  for (const rule of rules) {
    assert.match(rule.body, /^\*\*[^*]/mu, `"${rule.title}" does not state what to do in bold.`);
    // A data rule keeps its bold rule here and its why and examples once, in the data-access section it links.
    const dataAccessSection = rule.body.includes("```") ? null : rule.body.match(/\]\(\/guide\/framework\/data-access#([^)]+)\)/u)?.[1];
    if (dataAccessSection) {
      assert.ok(dataAccessAnchors.has(dataAccessSection), `"${rule.title}" links data-access#${dataAccessSection}, which no heading has.`);
      continue;
    }
    assert.match(rule.body, /^Why: \S/mu, `"${rule.title}" has no one-line why.`);
    assert.match(rule.body, /^(?:\/\/ )?good\b[\s\S]+^(?:\/\/ )?bad\b/mu, `"${rule.title}" has no good and bad example.`);
  }
  assert.doesNotMatch(guide, /\b(?:before|after):|console-core's|was converted|the port\b/iu, "The guide narrates history.");
  const checks = sections.find((section) => section.title === "Checks").body;
  for (const prefix of ["input validation:", "data:", "platform object:", "optional operation:", "safety invariant: <what goes wrong>", "not a slot:", "deferred until boot: <reason>", "cycle: <supplier> requires <owner>"]) {
    assert.ok(checks.includes(`| \`${prefix}\``), `Checks lacks the ${prefix} prefix.`);
  }
  assert.match(checks, /platform object: a Knex transaction/u);
});

test("every jskit lint rule links a guide section and is listed in its checks", async () => {
  const { jskitPlugin } = await import("@jskit-ai/config-eslint/server");
  // Server rules link the typed-features guide; the client-only rules link the client-features guide; the data-access
  // rules link the data-access guide. The rule that keeps a Playwright config's managed login unchanged links the
  // authentication guide, whose section names it.
  const pages = {};
  for (const page of ["framework/typed-features", "framework/client-features", "framework/data-access", "app-setup/authentication"]) {
    const guide = await readFile(path.join(packageRoot, `site/guide/${page}.md`), "utf8");
    pages[page] = {
      anchors: new Set([...guide.matchAll(/^#{2,3} (.+)$/gmu)].map((match) => headingAnchor(match[1]))),
      lintTable: guide.includes("### Lint rules") ? guide.slice(guide.indexOf("### Lint rules"), guide.indexOf("### Exceptions")) : "",
      sections: new Map(guideSections(guide).map((section) => [headingAnchor(section.title), section.body]))
    };
  }
  for (const [name, rule] of Object.entries(jskitPlugin.rules)) {
    const url = rule.meta.docs.url;
    const [, page] = url.match(/^https:\/\/mobily-enterprises\.github\.io\/jskit-ai\/guide\/(framework\/(?:typed-features|client-features|data-access)|app-setup\/authentication)#/u) || [];
    assert.ok(page, `jskit/${name} links ${url}, which is none of the guides.`);
    const { anchors, lintTable, sections } = pages[page];
    const anchor = url.split("#")[1];
    assert.ok(anchors.has(anchor), `jskit/${name} links #${anchor}, which no heading has.`);
    for (const message of Object.values(rule.meta.messages)) {
      assert.ok(message.endsWith(` See ${url}`), `A jskit/${name} message does not end with its guide link.`);
    }
    if (!lintTable) {
      assert.ok(sections.get(anchor)?.includes(`\`jskit/${name}\``), `The #${anchor} section does not name jskit/${name}.`);
      continue;
    }
    assert.ok(lintTable.includes(`| \`jskit/${name}\` |`), `The lint rules table lacks jskit/${name}.`);
    assert.ok(lintTable.includes(`(#${anchor})`), `The lint rules table does not send jskit/${name} to #${anchor}.`);
  }
});

test("the typed-features heuristic sends each keyword to a guide section", async () => {
  const guide = await readFile(path.join(packageRoot, "site/guide/framework/typed-features.md"), "utf8");
  const anchors = new Set([...guide.matchAll(/^#{2,3} (.+)$/gmu)].map((match) => headingAnchor(match[1])));
  const heuristic = await readFile(path.join(packageRoot, "heuristics/typed-features.md"), "utf8");
  const links = [...heuristic.matchAll(/\(\.\.\/site\/guide\/framework\/typed-features\.md#([^)]+)\)/gu)].map((match) => match[1]);
  assert.ok(links.length >= 30, "The heuristic lost its keyword map.");
  for (const anchor of links) {
    assert.ok(anchors.has(anchor), `The heuristic links #${anchor}, which no heading has.`);
  }
  for (const keyword of [
    "`capability.service || capability`",
    "`async execute`",
    "`(...args: any[]) => Promise<any>`",
    "`...factory(…)`",
    "`payload = {}`",
    "`logger = null`",
    "`context?.actor`",
    "`X | null`",
    "`deferred until boot: <reason>`",
    "`optional operation:` on a method every implementer has",
    "`env = process.env`",
    "`idempotency:`",
    "`Object.assign(new Error(…), { statusCode })`",
    "N+1 queries",
    "a write that gets slower as history grows",
    "`knex.migrate.latest()` in each test file"
  ]) {
    assert.ok(heuristic.includes(keyword), `The heuristic lacks ${keyword}.`);
  }
  assert.doesNotMatch(heuristic, /^\| Reason prefix/mu, "The heuristic copies the guide's exceptions table.");
});

test("the sanity checks hold JSKIT's own pitfalls and the JSKIT mechanics for each check", async () => {
  const guide = await readFile(path.join(packageRoot, "site/guide/framework/sanity-checks.md"), "utf8");
  const sections = guideSections(guide);
  assert.deepEqual(sections.map((section) => section.title), ["JSKIT's own pitfalls", "Applying each check"]);
  // The pitfalls JSKIT's own packages cause each give a check and a real example.
  assert.deepEqual(sections[0].rules.map((rule) => rule.title), [
    "Theme and component defaults",
    "Navigation metadata",
    "Generated action and tool contracts"
  ]);
  for (const pitfall of sections[0].rules) {
    for (const part of [/^\*\*Check:\*\* \S/mu, /^\*\*Examples?:\*\*/mu]) {
      assert.match(pitfall.body, part, `"${pitfall.title}" lacks ${part.source}.`);
    }
  }
  assert.deepEqual(sections[1].rules.map((rule) => rule.title), [
    "Every row",
    "Query counts and batches",
    "Tests",
    "Inputs and access",
    "Refactors",
    "Changes others depend on",
    "Screens",
    "Staging and production settings"
  ]);
  // The general method, its outer limits and its examples live outside JSKIT; this page stays a mechanics page
  // (10,000 bytes since the tool contracts check sends the largest real input and names the tool size limits).
  assert.ok(Buffer.byteLength(guide) <= 10_000, `The sanity checks grew to ${Buffer.byteLength(guide)} bytes.`);
  assert.doesNotMatch(guide, /^## Never do these$|^\*\*(?:Good|Outer limit):\*\*/mu);
  assert.doesNotMatch(guide, /genesis/iu);
  for (const mechanic of ["`queryAll()`", "`countQueries()`", "`rowPolicy`", "`jskit test`", "`TEST_DB_NAME`", "`mode: \"patch\"`", "`rateLimit`", "`APP_ENV=staging`", "`config.securityHeaders`"]) {
    assert.ok(guide.includes(mechanic), `The sanity checks lack ${mechanic}.`);
  }
  // The typed-features rules count and compare instead of capping, and keep only JSKIT's mechanics.
  const typedFeatures = await readFile(path.join(packageRoot, "site/guide/framework/typed-features.md"), "utf8");
  assert.doesNotMatch(typedFeatures, /^### (?:One read per table|Budgets at realistic counts|Time limits are not fixes)$/mu);
  assert.doesNotMatch(typedFeatures, /fixed query\s+budget|queries <= \d+|asserts the same query count/u);
  const bundled = await readFile(path.join(packageRoot, "skills/jskit/references/sanity-checks.md"), "utf8");
  assert.ok(bundled.includes("](data-access.md#tests)"), "The bundled sanity checks do not link data access.");
  assert.ok(bundled.includes("](typed-features.md#test-files-run-in-parallel)"), "The bundled sanity checks do not link typed features.");
  const heuristicsIndex = await readFile(path.join(packageRoot, "heuristics/INDEX.md"), "utf8");
  assert.match(heuristicsIndex, /\(\.\.\/site\/guide\/framework\/sanity-checks\.md\)/u);
});

test("the client-features guide gives each rule what, why and good and bad code, simplicity first", async () => {
  const guide = await readFile(path.join(packageRoot, "site/guide/framework/client-features.md"), "utf8");
  const sections = guideSections(guide);
  assert.deepEqual(sections.map((section) => section.title), [
    "The rule",
    "Simplicity",
    "Types and collaborators",
    "Components",
    "Composables",
    "Helpers and sizes",
    "Checks"
  ]);
  assert.equal(sections[1].rules[0].title, "Simple to reason about");
  const rules = sections.filter((section) => !["The rule", "Checks"].includes(section.title)).flatMap((section) => section.rules);
  assert.ok(rules.length >= 15, "The client guide lost rules.");
  for (const rule of rules) {
    assert.match(rule.body, /^\*\*[^*]/mu, `"${rule.title}" does not state what to do in bold.`);
    assert.match(rule.body, /^Why: \S/mu, `"${rule.title}" has no one-line why.`);
    assert.match(rule.body, /^(?:\/\/ |<!-- )?good\b[\s\S]+^(?:\/\/ |<!-- )?bad\b/mu, `"${rule.title}" has no good and bad example.`);
  }
  assert.doesNotMatch(guide, /\b(?:before|after):|was converted|the port\b/iu, "The guide narrates history.");
  const checks = sections.find((section) => section.title === "Checks").body;
  for (const placement of ["shared resource:", "<!-- readable-check: allow optional-call - optional operation:", "input validation: <the shapes>"]) {
    assert.ok(checks.includes(placement), `Checks lacks ${placement}.`);
  }
  const typedFeatures = await readFile(path.join(packageRoot, "site/guide/framework/typed-features.md"), "utf8");
  assert.ok(typedFeatures.includes("| `shared resource:` |"), "The typed-features exceptions lack shared resource:.");
  assert.ok(typedFeatures.includes("](/guide/framework/client-features)"), "The typed-features guide does not send client code to its page.");
});

test("the client-features heuristic sends each keyword to a guide section and is bundled with its guide", async () => {
  const guide = await readFile(path.join(packageRoot, "site/guide/framework/client-features.md"), "utf8");
  const anchors = new Set([...guide.matchAll(/^#{2,3} (.+)$/gmu)].map((match) => headingAnchor(match[1])));
  const heuristic = await readFile(path.join(packageRoot, "heuristics/client-features.md"), "utf8");
  const links = [...heuristic.matchAll(/\(\.\.\/site\/guide\/framework\/client-features\.md#([^)]+)\)/gu)].map((match) => match[1]);
  assert.ok(links.length >= 15, "The client heuristic lost its keyword map.");
  for (const anchor of links) {
    assert.ok(anchors.has(anchor), `The client heuristic links #${anchor}, which no heading has.`);
  }
  assert.match(heuristic, /Simple to reason about comes first/u);
  const skill = await readFile(path.join(packageRoot, "skills/jskit/SKILL.md"), "utf8");
  assert.match(skill, /heuristic; client code, \[client features\]\(references\/client-features\.md\)/u);
  const bundled = await readFile(path.join(packageRoot, "skills/jskit/references/client-features.md"), "utf8");
  assert.ok(bundled.includes("](heuristics/client-features.md)"), "The bundled client guide does not link its heuristic.");
  await access(path.join(packageRoot, "skills/jskit/references/heuristics/client-features.md"));
  const guideIndex = await readFile(path.join(packageRoot, "site/guide/index.md"), "utf8");
  assert.match(guideIndex, /\[Client features\]\(\/guide\/framework\/client-features\): read before writing any\s+composable/u);
});

test("JSKIT guidance does not assume a project blueprint or page generator", async () => {
  for (const relativePath of [
    "heuristics/surfaces.md",
    "heuristics/page-scaffolding.md",
    "site/guide/framework/application-operations.md",
    "skills/jskit/references/app-operations.md"
  ]) {
    const source = await readFile(path.join(packageRoot, relativePath), "utf8");
    assert.doesNotMatch(source, /blueprint|Genesis|generating (?:pages|routes)/iu, relativePath);
  }
});
