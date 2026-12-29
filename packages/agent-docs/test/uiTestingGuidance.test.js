import assert from "node:assert/strict";
import { access, cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OPERATIONAL_REFERENCE_FILES = Object.freeze([
  "app-operations.md",
  "crud-operations.md",
  "material-3.md",
  "ui-operations.md",
]);
const OPERATIONAL_GUIDE_PATHS = Object.freeze({
  "app-operations.md": "framework/application-operations.md",
  "crud-operations.md": "framework/crud-operations.md",
  "material-3.md": "framework/material-3.md",
  "ui-operations.md": "framework/ui-operations.md",
});

async function collectMarkdownFiles(root) {
  const files = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const location = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(location);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(location);
      }
    }
  }
  await visit(root);
  return files.sort();
}

function relativeMarkdownLinks(source) {
  const destinations = [
    ...source.matchAll(/!?\[[^\]\n]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)/gu),
    ...source.matchAll(/^\s*\[[^\]\n]+\]:\s*(?:<([^>]+)>|(\S+))/gmu),
  ].map((match) => match[1] || match[2]);
  return destinations.filter((destination) => (
    destination
    && !destination.startsWith("#")
    && !destination.startsWith("?")
    && !destination.startsWith("/")
    && !/^[a-z][a-z\d+.-]*:/iu.test(destination)
  ));
}

test("the single JSKIT skill is pattern-first and contains no generator or receipt lane", async () => {
  const skillRoot = path.join(packageRoot, "skills/jskit");
  const referencesRoot = path.join(skillRoot, "references");
  const skill = await readFile(path.join(skillRoot, "SKILL.md"), "utf8");
  const referenceEntries = await readdir(referencesRoot, { withFileTypes: true });
  const referenceFiles = referenceEntries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const references = await Promise.all(referenceFiles.map(async (file) => ({
    file,
    source: await readFile(path.join(referencesRoot, file), "utf8"),
  })));
  const operationalReferences = references.filter(({ file }) => OPERATIONAL_REFERENCE_FILES.includes(file));
  const operationalSource = [skill, ...operationalReferences.map(({ source }) => source)].join("\n");

  assert.deepEqual(referenceFiles, [
    "app-operations.md",
    "client-features.md",
    "crud-form-actions.md",
    "crud-operations.md",
    "data-access.md",
    "data-pass.md",
    "database-layer.md",
    "environments.md",
    "existing-application-migration.md",
    "material-3.md",
    "multi-homing.md",
    "package-with-nix.md",
    "pattern-index.md",
    "quality-pass.md",
    "sanity-checks.md",
    "security-pass.md",
    "speed-pass.md",
    "test-pass.md",
    "translation.md",
    "typed-features.md",
    "ui-operations.md",
    "ui-pass.md",
    "ux-pass.md",
    "visual-identity.md",
  ]);
  assert.deepEqual(
    referenceEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(),
    ["heuristics", "patterns"]
  );
  for (const file of referenceFiles) {
    assert.match(skill, new RegExp(`\\(references/${file.replace(".", "\\.")}\\)`, "u"));
  }
  for (const { file, source } of operationalReferences) {
    assert.match(
      source,
      new RegExp(`site/guide/${OPERATIONAL_GUIDE_PATHS[file].replaceAll("/", "\\/").replace(".", "\\.")}`, "u")
    );
  }
  const localLinks = [...skill.matchAll(/\[[^\]\n]*\]\(([^)]+)\)/gu)].map((match) => match[1]);
  assert.deepEqual(
    localLinks.sort(),
    [...referenceFiles.map((file) => `references/${file}`), "references/heuristics/INDEX.md"].sort()
  );
  const heuristicSources = (await readdir(path.join(packageRoot, "heuristics"))).sort();
  assert.deepEqual((await readdir(path.join(referencesRoot, "heuristics"))).sort(), heuristicSources);
  assert.deepEqual(
    (await readdir(path.join(packageRoot, "patterns"), { withFileTypes: true }))
      .filter((entry) => !entry.isDirectory())
      .map((entry) => entry.name),
    []
  );
  const heuristicsIndex = await readFile(path.join(referencesRoot, "heuristics/INDEX.md"), "utf8");
  for (const file of heuristicSources.filter((name) => name !== "INDEX.md")) {
    assert.equal(
      heuristicsIndex.split(`(./${file})`).length,
      2,
      `The heuristics index must link ${file} exactly once.`
    );
  }
  assert.match(operationalSource, /\[bundled source pattern index\]\(pattern-index\.md\)/u);

  assert.match(operationalSource, /current diff/);
  assert.match(operationalSource, /app\/shell-foundation/u);
  assert.match(operationalSource, /app\/minimal-foundation/u);
  assert.match(operationalSource, /crud\/crud-contract/u);
  assert.match(operationalSource, /JSKIT has no general authoring CLI/u);
  assert.match(operationalSource, /Install one planned dependency closure/u);
  assert.match(operationalSource, /(?:author|write) an immutable.*migration/iu);
  assert.match(operationalSource, /defineTableResource\(\)/u);
  assert.match(operationalSource, /defineCrudContract\(\)/u);
  assert.match(operationalSource, /Use semantic placement ids/u);
  assert.match(operationalSource, /route\s+template or relative string raw to Vue Router `to`/u);
  assert.match(skill, /Caller-owned verification/u);
  assert.match(skill, /Do not start a dev server/u);
  assert.match(skill, /Review or deslop/u);
  assert.match(skill, /complete operational references\s+required by this skill/u);
  assert.match(skill, /Do not load\s+irrelevant references/u);
  assert.match(skill, /judge whether they grow with the rows/u);
  assert.match(skill, /Find why a check is slow;\s+never raise its time limit/u);
  const crudReference = references.find(({ file }) => file === "crud-operations.md").source;
  const materialReference = references.find(({ file }) => file === "material-3.md").source;
  const uiReference = references.find(({ file }) => file === "ui-operations.md").source;
  assert.match(crudReference, /Do not\s+translate the work into generator options/u);
  assert.match(crudReference, /Never\s+make a live table or a generator the sole source of truth/u);
  assert.match(uiReference, /Resolve current dynamic parameters\s+to an absolute URL or route object/u);
  assert.match(skill, /every Vue\/Vuetify UI creation, modification, review, or deslop task/u);
  assert.match(skill, /Material 3 audit/u);
  assert.match(materialReference, /Use the installed public APIs rather than adding `@material\/web`/u);
  assert.match(materialReference, /`createVuetify\(createMaterialVuetifyOptions\(theme\)\)`/u);
  assert.match(materialReference, /Use elevation `0` through `5`/u);
  assert.match(materialReference, /at least\s+48 CSS-pixel interactive targets/u);
  assert.match(materialReference, /resource that cannot render uses a\s+stable in-page error and retry state/u);
  assert.match(materialReference, /user-triggered command uses JSKIT's shared action\s+feedback\/snackbar path/u);
  assert.match(materialReference, /Never insert a transient command-error alert above\s+page content where it shifts the working layout/u);
  assert.match(materialReference, /Content still\s+loading shows Material skeletons that reserve its final geometry/u);
  assert.match(materialReference, /A control's own loading state is the right\s+signal and stays/u);
  assert.match(materialReference, /avoid ad-hoc spinners: a circular indicator on a button \(`v-btn`'s `loading`\s+draws one\)/u);
  assert.match(materialReference, /Count spinners by what renders, not by `loading` props/u);
  assert.doesNotMatch(materialReference, /All user-visible\s+loading uses Material skeletons/u);
  assert.match(materialReference, /stable pending label\s+\("Saving…"\) and shared feedback, not a spinner/u);
  assert.match(materialReference, /While a command runs, mark its button pending rather than `disabled` when\s+possible/u);
  // Screen sizes: the journeys at desktop, at phone only where their steps differ, layout checks at every width.
  // Each phrase is matched across line breaks.
  const phrasePattern = (phrase) => new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replaceAll(" ", "\\s+"), "u");
  for (const phrase of [
    "the journeys at desktop, at phone where their steps differ, and layout checks at compact, medium and expanded widths in light and dark",
    "reloading a page that decides its layout at first load"
  ]) {
    assert.match(materialReference, phrasePattern(phrase), phrase);
  }
  assert.doesNotMatch(materialReference, /Playwright at compact, medium, and expanded widths/u);
  const crudScreenPattern = await readFile(path.join(referencesRoot, "patterns/crud/crud-screen-set/PATTERN.md"), "utf8");
  const crudScreenWidths = "Run the journeys at desktop, and at phone where their steps differ; check the layout of the " +
    "finished pages at compact, medium, and expanded widths with Playwright";
  assert.match(crudScreenPattern, phrasePattern(crudScreenWidths), crudScreenWidths);
  assert.doesNotMatch(crudScreenPattern, /Exercise compact, medium, and expanded widths with Playwright/u);
  assert.match(materialReference, /Do not declare Material 3 compliance from visual resemblance alone/u);
  // #241 section 9.4: navigation is a MUST near the top, with the model, the declarations, the forbidden list and a
  // right and a wrong example per rule.
  assert.match(materialReference, /^## Authority\n[\s\S]*?^## Navigation and Up\n/mu);
  assert.match(materialReference, /Plain `jskit check` fails on every rule in\s+this section, and nothing excuses one\. Never improvise a Back\./u);
  for (const heading of ["### The model", "### What an app declares", "### Forbidden in app code", "### Each rule, right and wrong"]) {
    assert.match(materialReference, new RegExp(`^${heading}$`, "mu"));
  }
  for (const rule of ["history", "window-location", "raw-link", "back-control", "missing-parent", "top-level-parent"]) {
    assert.match(materialReference, new RegExp(`^\\| \`nav/${rule}\` \\|`, "mu"));
  }
  assert.match(materialReference, /contact → \(link\) supplier → Up shows \*\*the\s+contact\*\*/u);
  assert.match(materialReference, /a supplier opened from a pasted\s+link → Up = Suppliers list/u);
  assert.equal(materialReference.match(/^- \*\*[^*]+\*\* Right: [\s\S]*?\sWrong:\s/gmu)?.length, 8);
  assert.match(materialReference, /Each inner page declares its parent once,\*\* as route meta `jskit\.parent`/u);
  assert.match(materialReference, /jskit check m3/u);
  // Rules alone produced screens that broke none of them and were still text on one grey surface, with no icons and
  // nothing to look at first, through round after round of review: the guide says what a finished screen has, with
  // the colour roles, icons and type roles that carry its hierarchy, and an example of a record card before and after.
  for (const phrase of [
    "Colour roles carry hierarchy, identity and state.",
    "## A finished screen",
    "is unfinished, even when it breaks no rule on this page",
    "a leading icon on each list and detail row that names a kind of thing",
    "the key figure or name in a headline or display role, on its own tonal tile",
    "One focal point in colour per screen",
    "<v-avatar color=\"primary-container\" :text=\"client.initials\" />",
    "<v-list-item prepend-icon=\"$mail\" :title=\"client.email\" subtitle=\"Email\" />",
    "type=\"warning\" variant=\"tonal\"",
    "<v-chip color=\"success-container\" variant=\"flat\" prepend-icon=\"$checkCircle\">"
  ]) {
    assert.match(materialReference, phrasePattern(phrase), phrase);
  }
  assert.doesNotMatch(operationalSource, /previous page by default|traverse-history/u);
  const uiPassReference = references.find(({ file }) => file === "ui-pass.md").source;
  for (const scope of ["## 1. The changes", "## 2. A section", "## 3. The whole app"]) {
    assert.match(uiPassReference, new RegExp(scope.replace(".", "\\."), "u"));
  }
  assert.match(uiPassReference, /390, 768 and 1280 wide, in\s+light and dark/u);
  assert.match(uiPassReference, /Navigation is must-fix at every scope/u);
  assert.match(uiPassReference, phrasePattern("a screen that is still text on neutral surfaces"));
  assert.equal(uiPassReference.match(/^Example: /gmu)?.length, 3);
  const passReference = (file) => references.find((reference) => reference.file === file).source;
  const identityReference = passReference("visual-identity.md");
  assert.match(identityReference, /`src\/theme\/palettes\.js`/u);
  assert.match(identityReference, /\[Material 3 rules\]\(material-3\.md\)/u);
  assert.match(identityReference, /report it at `@jskit-ai\/material-web`; never add app\s+CSS for it/u);
  assert.match(passReference("quality-pass.md"), /`serverMessage\(error\)`/u);
  const dataReference = passReference("data-pass.md");
  assert.match(dataReference, /^## PostgreSQL$/mu);
  assert.match(dataReference, /^## MySQL$/mu);
  assert.match(dataReference, /\(database-layer\.md#mysql-and-mariadb-failures-can-leave-partial-schema\)/u);
  const securityReference = passReference("security-pass.md");
  assert.match(securityReference, /A route's `auth` is `"public"` unless it says otherwise/u);
  assert.match(securityReference, /`expectScoped\(\)`/u);
  assert.match(securityReference, /`config\.auth\.rateLimits`/u);
  assert.match(securityReference, /`AUTH_LOCAL_SESSION_SECRET`/u);
  assert.match(securityReference, /\[Request context\]\(typed-features\.md#request-context\)/u);
  assert.match(skill, /\[security pass\]\(references\/security-pass\.md\)/u);
  const uxReference = passReference("ux-pass.md");
  assert.match(uxReference, /`target: "shell\.primary-nav"`/u);
  assert.match(uxReference, /`ShellPrimaryAction`/u);
  assert.match(uxReference, /`createModel\(fields\)`/u);
  assert.match(uxReference, /\[Save navigation\]\(crud-operations\.md#save-navigation\)/u);
  assert.match(uxReference, /`CrudDeleteAction`/u);
  assert.match(uxReference, /action: \{ label, handler \}/u);
  assert.match(skill, /\[user experience pass\]\(references\/ux-pass\.md\)/u);
  const speedReference = passReference("speed-pass.md");
  assert.match(speedReference, /never a limit to\s+raise with `build\.chunkSizeWarningLimit`/u);
  assert.match(speedReference, /\[Provider subpaths\]\(client-features\.md#provider-subpaths\)/u);
  assert.match(speedReference, /`filter\[id\]`/u);
  assert.match(speedReference, /\[data pass\]\(data-pass\.md\)/u);
  // The suite's speed moved to the test pass, which one pass owns; the speed pass keeps the app's client and server,
  // runs its whole check only with the person's OK, and names no host's own command.
  assert.doesNotMatch(speedReference, /^## Test speed$/mu);
  assert.doesNotMatch(speedReference, /`V64_TEST_CONCURRENCY`|`jskit test --test-global-setup=|vibe64-helper/u);
  assert.match(speedReference, /\[test pass\]\(test-pass\.md\)/u);
  assert.match(speedReference, /`npm run verify`[^.]*only with the person's OK/u);
  const testReference = passReference("test-pass.md");
  for (const heading of [
    "## Run the whole suite first", "## Map and measure the suite", "## Each test proves a behavior", "## Each file owns what it uses",
    "## Each run takes the time its work needs", "## Every run reports every failure", "## The guidance says how the suite runs",
    "## After a JSKIT update"
  ]) {
    assert.match(testReference, new RegExp(`^${heading.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "mu"), heading);
  }
  // Each item names the command, file or check that proves it, matched across line breaks.
  for (const phrase of [
    "`npx jskit check`",
    "[Test-run rules](typed-features.md#test-run-rules)",
    "`jskit test --list`",
    "Take the baseline from one whole run of each part",
    "its files in parallel at the real `V64_TEST_CONCURRENCY`",
    "A single-file run (`npm test -- <file>`) is for one change's red and green, never the way to take a baseline",
    "never one of serial runs queued one after another",
    "on the host's test machine, when the host offers one",
    "a time taken while other work loads the machine is reported as such and never used as a baseline",
    "The pass's own measurement, one run of each part before the work and one after, is part of the pass",
    "`npm run verify`, the whole run, runs once, at the end, only with the person's OK",
    "`jskit test --databases`",
    "`claimTestDatabaseCopy(t, { environment: process.env })`",
    "`resetTestDatabase({ environment: process.env })`",
    "`createPackageTestKnex(t, { environment: process.env })`",
    "`JSKIT_TEST_NETWORK_REFUSED`",
    "`// jskit-test: network - <reason>`",
    "`// jskit-test: fixed-wait - <what the window proves, or the latency the stand-in simulates>`",
    "`jskit migration-history`",
    "`SET TIMESTAMP`",
    "`jskit test --test-global-setup=",
    "`types/typed-router.d.ts`",
    "`LOG_LEVEL=warn`",
    "`getByRole`",
    "`expectFlatQueries()`",
    "`PLAYWRIGHT_PORT`",
    "`browserTestWorkers()`",
    "`genesis skills sync`",
    // A slow or failing suite is fixed from one whole run, read for what is wrong, and repeated work is cut, each cut
    // with its proof.
    "Start from one run of the whole suite, as `npm run verify` runs it: each of its parts once",
    "going on past a part that fails",
    "This run is the pass's measurement before.",
    "Fix from that run's evidence, never from guesses or partial runs, and prove each fix against its numbers.",
    "rank the time by file and by parametrized test",
    "each test's time before its first check",
    "`page.setViewportSize()`",
    // Screen sizes are covered once each: one journey at desktop, phone only where its steps differ, and layout checks
    // at the other widths.
    "Screen sizes are covered once each, not by repeating journeys",
    "The full journey runs once at desktop",
    "At phone, it runs only the steps that differ there",
    "The other widths get layout checks on the finished pages",
    "A page that decides its layout when it loads is reloaded at the new size first",
    "a worker-scoped fixture",
    "No test runs `npm install`, `npm ci`, `git clone` or a build of its own",
    "A file that holds a large share of a part's wall time is split at its real seams",
    "An app of several packages runs every package's test files in one parallel pool",
    "No script runs a suite, build or check twice",
    "a check that passed on the exact tree is never run again"
  ]) {
    assert.match(testReference, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replaceAll(" ", "\\s+"), "u"), phrase);
  }
  assert.doesNotMatch(testReference, /^## Run the checks first$/mu);
  assert.doesNotMatch(testReference, /runs its flow once and asserts the layout/u);
  // The snapshot stays on the database server, where npm ci cannot empty it; no test database lives in node_modules.
  assert.doesNotMatch(testReference, /node_modules\/\.cache\/jskit-test-databases|vibe64-helper check/u);
  // The fixed-wait marker covers a window that proves nothing happens and the latency a stand-in simulates, and the
  // test-source rules say what they leave out: a poll loop's interval and a timer racing another wait.
  const typedFeatures = passReference("typed-features.md").replace(/\s+/gu, " ");
  for (const phrase of [
    "`// jskit-test: fixed-wait - <what the window proves, or the latency the stand-in simulates>`",
    "// jskit-test: fixed-wait - the latency of the mail provider this stand-in simulates",
    "`Promise.race([…])`",
    "a conditional `return` or `break` in its own body",
    "`scheduler.wait(…)`",
    "a thrown error's message",
    "the files node's default pattern selects anyway"
  ]) {
    assert.ok(typedFeatures.includes(phrase), phrase);
  }
  assert.match(skill, /\[test pass\]\(references\/test-pass\.md\)/u);
  assert.match(skill, /\[speed pass\]\(references\/speed-pass\.md\)/u);
  assert.doesNotMatch(operationalSource, /@jskit-ai\/create-app|crud-server-generator|crud-ui-generator|ui-generator/u);
  assert.doesNotMatch(operationalSource, /\.jskit\/APP_BLUEPRINT|\.jskit\/WORKBOARD/u);
  assert.doesNotMatch(
    references.map(({ source }) => source).join("\n"),
    /(?:^|[\s`(])\.\.\//mu
  );
  assert.doesNotMatch(operationalSource, /(?:^|[\s`(])(?:patterns|guide\/agent|site\/guide)\//mu);
  // The Material 3 rules are exact (#241) and open with the navigation MUST, with a right and a wrong
  // example for each rule, so they need more room than the old summary; the UI pass method stays out of this budget,
  // in its own reference. Guidance stays clear rather than squeezed: when the rules grow, the budget grows with them
  // (60 and 40 KiB since app-owned top app bars, in-page steps and unblended theme colours; 62 KiB since section tabs,
  // two-destination navigation, snackbar placement, global page paths and brand marks; 63 and 41 KiB since the skill
  // routes table work to the data-access and database-layer references and CRUD names the table resource; 64 KiB
  // since an include names a link by its relationship, which the boot enforces; 65 KiB since in-page navigation to
  // a named place is labelled with its destination; 42 KiB since a dynamic page that serves literal destinations is
  // top-level; 66 KiB since the skill routes the identity, quality and data passes to their own references; 43 KiB
  // since it also routes the speed pass and Nix packaging; 67 KiB since CRUD says a user table's rows reach only the
  // signed-in user on every route and keeps its default visibility; 68 and 44 KiB since a control's own loading line
  // stays, apart from ad-hoc spinners, and spinners are counted by what renders; 70 and 46 KiB since a managed
  // browser run names its declared test target, with the target's declaration, keeps specs that write off the
  // development target, and Application operations keeps verification output small; 71 KiB since the Material 3
  // audit covers screen sizes once each: the journeys at desktop, at phone where their steps differ, and layout checks
  // at compact, medium and expanded widths, reloading a page that decides its layout at first load; 82 and 55 KiB,
  // which the owner approved on 30 Nov for richer guidance rather than squeezing it, since the Material 3 rules say
  // what a finished screen has, with the colour roles, icons and type roles that carry its hierarchy and a record card
  // before and after: 73.8 and 49.5 KiB then, with about 10% to spare; 86 and 60 KiB, with the same approval of
  // richer guidance rather than squeezing it, since the guidance earlier budgets had cut or moved out came back: the
  // Material 3 rules' After the title, Actions, Navigation bar labels and Theme from one seed items, and Browser
  // verification's notes on rate limits, live updates and the trace's console line: 77.8 and 53.1 KiB then, with about
  // 10% to spare; 95 KiB since CRUD lists take one record-avatar slot for cards and table rows, and a browser-test
  // setup change reruns one spec through the managed runner: 86.4 KiB then, with about 10% to spare). Guidance that
  // outgrows a budget raises it; it is never cut or moved out to fit.
  assert.ok(Buffer.byteLength(operationalSource) <= 95 * 1024);
  assert.ok(Buffer.byteLength([skill, uiReference, materialReference].join("\n")) <= 60 * 1024);
});

test("the skill's description names every pass its body routes to, so a host loads it for each", async () => {
  const skill = await readFile(path.join(packageRoot, "skills/jskit/SKILL.md"), "utf8");
  const description = /^description: (.+)$/mu.exec(skill)[1];
  const routed = skill.slice(skill.indexOf("For another pass"), skill.indexOf("sanity checks"));
  const passes = [...routed.matchAll(/\[([^\]]+?)(?: pass)?\]\(references\//gu)].map(([, name]) => name);
  assert.ok(passes.includes("test"), "the body routes to the test pass");
  const named = { "visual identity": "identity", "user experience": "UX" };
  for (const pass of passes) {
    assert.match(description, new RegExp(`\\b${named[pass] ?? pass}\\b`, "u"), `description names the ${pass} pass`);
  }
});

test("the published JSKIT skill remains self-contained after relocation", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-skill-relocation-"));
  const relocatedSkillRoot = path.join(temporaryRoot, "jskit");
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  await cp(path.join(packageRoot, "skills/jskit"), relocatedSkillRoot, { recursive: true });

  for (const markdownFile of await collectMarkdownFiles(relocatedSkillRoot)) {
    const source = await readFile(markdownFile, "utf8");
    for (const destination of relativeMarkdownLinks(source)) {
      const encodedPath = destination.split(/[?#]/u, 1)[0];
      const target = path.resolve(path.dirname(markdownFile), decodeURIComponent(encodedPath));
      const relativeTarget = path.relative(relocatedSkillRoot, target);
      assert.equal(
        relativeTarget === ".." || relativeTarget.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTarget),
        false,
        `${path.relative(relocatedSkillRoot, markdownFile)} links outside the skill: ${destination}`
      );
      await access(target);
    }
  }
});

test("UI testing guidance uses private local exchange support and managed storage state", async () => {
  const pattern = await readFile(path.join(packageRoot, "heuristics/ui-testing.md"), "utf8");
  const humanGuide = await readFile(path.join(packageRoot, "site/guide/app-setup/authentication.md"), "utf8");
  const distributedGuide = await readFile(path.join(packageRoot, "guide/agent/app-setup/authentication.md"), "utf8");

  for (const source of [pattern, humanGuide, distributedGuide]) {
    assert.match(source, /@jskit-ai\/auth-web\/test\/playwright/u);
    assert.match(source, /x-jskit-dev-auth-secret/u);
    assert.match(source, /(?<![A-Z0-9_])PLAYWRIGHT_STORAGE_STATE/u);
    assert.doesNotMatch(source, /page\.evaluate\(async/u);
    assert.doesNotMatch(source, /fetch\("\/api\/dev-auth\/login-as"/u);
  }
});

// A managed browser runner (Vibe64's, for one) runs the app's own package script on a declared test target, so specs
// that write never reach the person's development target or database: four projects' agents read "never npm run
// test:e2e" as "run it somewhere else" and wrote fixtures into the person's development database.
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replaceAll(" ", "\\s+");
const MANAGED_RUNNER_RULE = "Where the host provides a managed browser runner, such as Vibe64's, every Playwright suite runs " +
  "through it from the first run, on a declared test target: give the runner the package script (on Vibe64, " +
  "`vibe64-helper playwright --target test-app npm-run test:e2e`), and never start `npx playwright test`, " +
  "`playwright test` or `npm run test:e2e` yourself.";
const WRITING_SPECS_RULE = "Specs that write run only on a test target with its own database, never on the person's " +
  "development target or database.";

test("a managed browser runner runs every Playwright suite on a declared test target, said before any direct Playwright command", async () => {
  const relativePaths = [
    "heuristics/ui-testing.md",
    "skills/jskit/references/heuristics/ui-testing.md",
    "site/guide/framework/ui-operations.md",
    "guide/agent/framework/ui-operations.md",
    "skills/jskit/references/ui-operations.md",
    "skills/jskit/SKILL.md",
    "site/guide/app-setup/upgrading-jskit.md",
    "guide/agent/app-setup/upgrading-jskit.md",
    // Every new application copies its foundation's AGENTS.md, which its AI reads first.
    "patterns/minimal-foundation/example/AGENTS.md",
    "patterns/shell-foundation/example/AGENTS.md",
    "skills/jskit/references/patterns/app/minimal-foundation/example/AGENTS.md",
    "skills/jskit/references/patterns/app/shell-foundation/example/AGENTS.md",
    // The block `npx jskit agents` writes in every app's AGENTS.md.
    "../../tooling/jskit-catalog/app-guidance/AGENTS.block.md",
  ];

  for (const relativePath of relativePaths) {
    const source = await readFile(path.join(packageRoot, relativePath), "utf8");
    const rule = source.match(new RegExp(escaped(MANAGED_RUNNER_RULE), "u"));
    assert.ok(rule, `${relativePath} must say a managed browser runner runs every Playwright suite on a declared test target.`);
    assert.match(source, new RegExp(escaped(WRITING_SPECS_RULE), "u"), `${relativePath} must keep specs that write off the development target.`);
    assert.doesNotMatch(source, /never through `npx playwright test`, `playwright test` or a package script/u, relativePath);
    // The rule itself names `npx playwright test`, so any earlier match is a direct command shown before it.
    assert.ok(source.search(/playwright\s+test/u) > rule.index, `${relativePath} shows direct Playwright before the rule.`);
  }

  const heuristic = (await readFile(path.join(packageRoot, "heuristics/ui-testing.md"), "utf8")).replace(/\s+/gu, " ");
  assert.match(heuristic, /Only a machine with no managed browser runner runs Playwright directly/u);
  assert.doesNotMatch(heuristic, /=\S+ \\ (?:npx )?playwright test/u, "No example launches Playwright with a host's variables.");
});

test("the browser verification guide shows a host's declared test target: the production build through jskit browser-test-server with {workers}", async () => {
  for (const relativePath of [
    "site/guide/framework/ui-operations.md",
    "guide/agent/framework/ui-operations.md",
    "skills/jskit/references/ui-operations.md",
  ]) {
    const source = await readFile(path.join(packageRoot, relativePath), "utf8");
    const section = source.slice(source.indexOf("## Browser verification"));
    assert.match(section, /^### Target `test-app`: Test Preview$/mu, relativePath);
    assert.match(section, /^- Data: `test`$/mu, relativePath);
    assert.match(
      section,
      /^- Run `Serve on the test database`: `node_modules\/\.bin\/jskit` `browser-test-server` `\{host\}` `\{port\}` `\{workers\}`$/mu,
      relativePath
    );
    assert.match(section, /^- Ready when: `GET` `\/api\/health` returns `200`$/mu, relativePath);
    // Every worker's server is the production build on its own copy of BROWSER_TEST_DB_NAME, with APP_ENV=test.
    assert.match(section.replace(/\s+/gu, " "), /the production build, the database its `prepare` module gives that worker and `APP_ENV=test`/u, relativePath);
    // A change to the browser-test setup is proved by a repeated start that reuses the build and the snapshot.
    assert.match(section.replace(/\s+/gu, " "), /run one spec twice \(`npm run test:e2e -- <one spec>`, through the managed runner where the host provides one\): the second run says `Frontend build unchanged, reused`/u, relativePath);
  }
});

test("app-owned baseline tests are customizable but remain verified", async () => {
  const relativePaths = [
    "heuristics/ui-testing.md",
    "skills/jskit/references/ui-operations.md"
  ];
  const sources = await Promise.all(
    relativePaths.map((relativePath) => readFile(path.join(packageRoot, relativePath), "utf8"))
  );

  for (const source of sources) {
    assert.match(source, /App-owned.*customizable|application-owned.*customizable|ordinary customizable application source/is);
    assert.match(source, /adapt.*(?:in place|smoke test)/is);
    assert.match(source, /canonical route/is);
    assert.match(source, /browser\s+coverage/is);
  }

  assert.match(sources[0], /tests\/e2e\/base-shell\.spec\.ts/);
  assert.match(sources[0], /tests\/e2e\/adaptive-shell\.spec\.ts/);
});

test("adaptive drawer guidance documents Vuetify rail and compact close behavior", async () => {
  const humanGuide = await readFile(
    path.join(packageRoot, "site/guide/app-setup/a-more-interesting-shell.md"),
    "utf8"
  );
  const skillReference = await readFile(
    path.join(packageRoot, "skills/jskit/references/ui-operations.md"),
    "utf8"
  );

  for (const source of [humanGuide, skillReference]) {
    assert.match(source, /Vuetify/);
    assert.match(source, /compact.*close|compact\/mobile.*closes/is);
    assert.match(source, /desktopDrawerClosedMode|desktop-drawer-closed-mode/);
    assert.match(source, /drawerWidth|drawer-width/);
    assert.match(source, /railWidth|rail-width/);
    assert.match(source, /navigationItemSpacing|navigation-item-spacing/);
    assert.match(source, /12 CSS pixels|12px/);
    assert.match(source, /rail/);
    assert.match(source, /hidden/);
  }
});
