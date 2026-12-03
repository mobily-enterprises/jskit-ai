import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileExists, toPosixPath } from "./files.mjs";

// The Capacitor part of `jskit check`, and the update's refusal: an app whose JSKIT packages need Capacitor (the
// catalog's packages that depend on @capacitor/core, such as @jskit-ai/mobile-capacitor) must be on that Capacitor
// major in its own packages and in the native projects Capacitor made for it (android/, ios/). Those projects are
// app-owned source that `npx cap add` wrote once from the Capacitor of that day, so a JSKIT update cannot move them;
// Capacitor's own `npx cap migrate` does, and what it leaves the app changes by hand. Read from files, never run.

const CORE_PACKAGE = "@capacitor/core";
const DEPENDENCY_FIELDS = Object.freeze(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]);

// The packages `npx cap migrate` moves with the major (@capacitor/cli 8.6.3's migrate task, its libs and plugins):
// Capacitor's own, released at Capacitor's majors.
const CAPACITOR_PACKAGES = Object.freeze([
  "@capacitor/core", "@capacitor/cli", "@capacitor/ios", "@capacitor/android",
  "@capacitor/action-sheet", "@capacitor/app", "@capacitor/app-launcher", "@capacitor/browser", "@capacitor/camera",
  "@capacitor/clipboard", "@capacitor/device", "@capacitor/dialog", "@capacitor/filesystem", "@capacitor/geolocation",
  "@capacitor/google-maps", "@capacitor/haptics", "@capacitor/keyboard", "@capacitor/local-notifications",
  "@capacitor/motion", "@capacitor/network", "@capacitor/preferences", "@capacitor/push-notifications",
  "@capacitor/screen-orientation", "@capacitor/screen-reader", "@capacitor/share", "@capacitor/splash-screen",
  "@capacitor/status-bar", "@capacitor/text-zoom", "@capacitor/toast"
]);

// What each Capacitor major asks of an app, from its upgrade guide. Each version is the least the app may have.
const REQUIREMENTS = Object.freeze({
  8: Object.freeze({
    guide: "https://capacitorjs.com/docs/updating/8-0",
    jdk: 21,
    android: Object.freeze({
      // android/variables.gradle: the template's values, then the plugins' (checked where the app has them).
      // targetSdkVersion 36 is also Google Play's floor for new apps and updates since 31 August 2026.
      variables: Object.freeze({
        minSdkVersion: "24",
        compileSdkVersion: "36",
        targetSdkVersion: "36",
        androidxActivityVersion: "1.11.0",
        androidxAppCompatVersion: "1.7.1",
        androidxCoordinatorLayoutVersion: "1.3.0",
        androidxCoreVersion: "1.17.0",
        androidxFragmentVersion: "1.8.9",
        coreSplashScreenVersion: "1.2.0",
        androidxWebkitVersion: "1.14.0",
        junitVersion: "4.13.2",
        androidxJunitVersion: "1.3.0",
        androidxEspressoCoreVersion: "3.7.0",
        cordovaAndroidVersion: "14.0.1",
        androidxBrowserVersion: "1.9.0",
        androidxMaterialVersion: "1.13.0",
        androidxExifInterfaceVersion: "1.4.1",
        androidxCoreKTXVersion: "1.17.0",
        firebaseMessagingVersion: "25.0.1",
        playServicesLocationVersion: "21.3.0",
        googleMapsPlayServicesVersion: "19.2.0",
        googleMapsUtilsVersion: "3.19.1",
        googleMapsKtxVersion: "5.2.1",
        googleMapsUtilsKtxVersion: "5.2.1",
        kotlinxCoroutinesVersion: "1.10.2"
      }),
      gradle: "8.14.3",
      androidGradlePlugin: "8.13.0",
      googleServices: "4.4.4",
      kotlin: "2.2.20",
      configChange: "density"
    }),
    ios: Object.freeze({ deploymentTarget: "15.0" }),
    // Capacitor config options the major removed, with what replaces them.
    removedConfig: Object.freeze({
      adjustMarginsForEdgeToEdge: "android.adjustMarginsForEdgeToEdge is gone in Capacitor 8: remove it, and lay out edge to " +
        "edge with the System Bars core plugin and CSS env(safe-area-inset-*)."
    }),
    // config.mobile.android in config/public.js, as the foundation patterns write it.
    appConfig: Object.freeze({ minSdk: "24", targetSdk: "36" })
  })
});

function compareVersions(left, right) {
  const a = String(left).split(".").map(Number);
  const b = String(right).split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

// The major a dependency spec asks for: 8 for "^8.6.3", "~8.0.0", "8.x" or ">=8.0.0". null for a local or remote
// source (file:, link:, git, a URL, an npm alias), which this check leaves alone, and NaN for anything else ("latest",
// "*"), which names no major.
function specMajor(spec) {
  const text = String(spec || "").trim();
  if (/^(?:file|link|workspace|git|git\+\w+|github|https?|npm):/u.test(text) || /^[\w.-]+\/[\w.-]+/u.test(text)) return null;
  const match = /^(?:\^|~|>=|=)?\s*v?(\d+)(?:\.|$)/u.exec(text);
  return match ? Number(match[1]) : Number.NaN;
}

// The Capacitor the catalog's packages need: the @capacitor/core range they declare, its major, and every catalog package
// that needs it, directly or through another JSKIT package it depends on. null when none does.
function capacitorRequirement(catalog) {
  const entries = Array.isArray(catalog?.packages) ? catalog.packages : [];
  const ranges = new Set();
  const requiredBy = new Set();
  for (const entry of entries) {
    const range = entry?.packageJson?.dependencies?.[CORE_PACKAGE];
    if (!range) continue;
    ranges.add(range);
    requiredBy.add(entry.packageId);
  }
  if (ranges.size < 1) return null;
  const majors = new Set([...ranges].map(specMajor));
  if (majors.size > 1) {
    throw new Error(`JSKIT catalog requires ${CORE_PACKAGE} at several majors: ${[...ranges].sort().join(", ")}.`);
  }
  const major = [...majors][0];
  if (!REQUIREMENTS[major]) {
    throw new Error(`JSKIT catalog requires ${CORE_PACKAGE} ${[...ranges][0]}, a Capacitor major this check has no requirements for.`);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of entries) {
      const dependencies = Object.keys({ ...entry?.packageJson?.dependencies, ...entry?.packageJson?.peerDependencies });
      if (!requiredBy.has(entry?.packageId) && dependencies.some((dependency) => requiredBy.has(dependency))) {
        requiredBy.add(entry.packageId);
        grew = true;
      }
    }
  }
  const directEntries = entries.filter((entry) => entry?.packageJson?.dependencies?.[CORE_PACKAGE]);
  // The Capacitor plugins those packages call, such as @capacitor/browser: npx cap sync builds a plugin's native code only
  // when the app's own package.json lists it, so the app declares each one itself.
  const plugins = new Map();
  for (const entry of directEntries) {
    for (const [name, pluginRange] of Object.entries(entry.packageJson.dependencies)) {
      if (name.startsWith("@capacitor/") && name !== CORE_PACKAGE) plugins.set(name, { range: pluginRange, usedBy: entry.packageId });
    }
  }
  return Object.freeze({
    major,
    // The highest floor among them, which satisfies them all within the major.
    range: [...ranges].sort((left, right) => compareVersions(left.replace(/^\D+/u, ""), right.replace(/^\D+/u, ""))).at(-1),
    requiredBy,
    direct: directEntries.map((entry) => entry.packageId).sort(),
    plugins,
    requirements: REQUIREMENTS[major]
  });
}

function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

async function readOptional(absolutePath) {
  try {
    return await readFile(absolutePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "EISDIR") return null;
    throw error;
  }
}

// capacitor.config.json, .ts or .js: its file, its text, and the native project paths a JSON config sets.
async function readCapacitorConfig(root) {
  for (const name of ["capacitor.config.json", "capacitor.config.ts", "capacitor.config.js", "capacitor.config.mjs"]) {
    const text = await readOptional(path.join(root, name));
    if (text === null) continue;
    let android = "android";
    let ios = "ios";
    if (name.endsWith(".json")) {
      try {
        const value = JSON.parse(text);
        android = String(value?.android?.path || android);
        ios = String(value?.ios?.path || ios);
      } catch {
        // The pattern's example is adapted into valid JSON; one that is not still has its text read below.
      }
    }
    return { file: name, text, android, ios };
  }
  return { file: "", text: "", android: "android", ios: "ios" };
}

function packageFindings({ manifests, root, lockPackages, requirement, native }) {
  const findings = [];
  const { major, range } = requirement;
  if (native) {
    const declared = new Set(manifests.flatMap((manifest) =>
      Object.keys({ ...manifest.value?.dependencies, ...manifest.value?.devDependencies })));
    for (const [name, { range: pluginRange, usedBy }] of requirement.plugins) {
      if (declared.has(name)) continue;
      findings.push({
        file: "package.json",
        rule: "capacitor/packages",
        message: `${name} is not a dependency of the app; ${usedBy} calls its native plugin, and npx cap sync builds only ` +
          `the plugins the app's package.json lists. Run npm install ${name}@${pluginRange}.`
      });
    }
  }
  for (const manifest of manifests) {
    const source = toPosixPath(path.relative(root, manifest.absolutePath)) || "package.json";
    for (const field of DEPENDENCY_FIELDS) {
      for (const name of CAPACITOR_PACKAGES) {
        const spec = manifest.value?.[field]?.[name];
        if (spec === undefined) continue;
        const declared = specMajor(spec);
        if (declared === null || declared === major) continue;
        findings.push({
          file: source,
          rule: "capacitor/packages",
          message: `${field}.${name} is ${spec}; JSKIT's packages need Capacitor ${major} (${CORE_PACKAGE} ${range}), and ` +
            `every Capacitor package of an app moves with its major.`
        });
      }
    }
  }
  const copies = Object.entries(lockPackages)
    .filter(([packagePath, record]) => record && !record.link &&
      (packagePath === `node_modules/${CORE_PACKAGE}` || packagePath.endsWith(`/node_modules/${CORE_PACKAGE}`)));
  if (copies.length > 1) {
    findings.push({
      file: "package-lock.json",
      rule: "capacitor/packages",
      message: `${CORE_PACKAGE} is installed ${copies.length} times (${copies.map(([packagePath, record]) =>
        `${record.version} at ${packagePath}`).join(", ")}); Capacitor's bridge and plugins need one copy. Run ` +
        `npm install ${CORE_PACKAGE}@${range}.`
    });
  }
  return findings;
}

function configFindings(config, { requirements }) {
  const findings = [];
  if (!config.file) return findings;
  for (const [option, message] of Object.entries(requirements.removedConfig)) {
    const index = config.text.search(new RegExp(String.raw`\b${option}\b`, "u"));
    if (index >= 0) findings.push({ file: config.file, line: lineAt(config.text, index), rule: "capacitor/config", message });
  }
  return findings;
}

// config.mobile.android's minSdk and targetSdk, as config/public.js writes them in the foundation patterns.
async function appConfigFindings(root, { major, requirements }) {
  const file = "config/public.js";
  const text = await readOptional(path.join(root, file));
  if (text === null) return [];
  const findings = [];
  for (const [key, least] of Object.entries(requirements.appConfig)) {
    for (const match of text.matchAll(new RegExp(String.raw`\b${key}\s*:\s*(\d+)`, "gu"))) {
      if (compareVersions(match[1], least) >= 0) continue;
      findings.push({
        file,
        line: lineAt(text, match.index),
        rule: "capacitor/config",
        message: `config.mobile.android.${key} is ${match[1]}; Capacitor ${major} needs ` +
          `${least} or higher${key === "targetSdk" ? ", which Google Play also requires of new apps and updates" : ""}.`
      });
    }
  }
  return findings;
}

// A Capacitor Android project: `npx cap add android` writes capacitor.settings.gradle beside variables.gradle.
async function hasAndroidProject(base) {
  return await fileExists(path.join(base, "capacitor.settings.gradle")) || fileExists(path.join(base, "variables.gradle"));
}

async function androidFindings(root, directory, { major, requirements }) {
  const android = requirements.android;
  const base = path.join(root, directory);
  const relative = (file) => toPosixPath(path.join(directory, file));
  if (!(await hasAndroidProject(base))) return [];
  const findings = [];
  const below = (file, text, index, what, found, least) => findings.push({
    file: relative(file),
    line: lineAt(text, index),
    rule: "capacitor/android",
    message: `${what} is ${found}; Capacitor ${major} needs ${least} or higher.`
  });

  const variables = await readOptional(path.join(base, "variables.gradle"));
  if (variables !== null) {
    for (const match of variables.matchAll(/^[ \t]*(\w+)[ \t]*=[ \t]*['"]?(\d+(?:\.\d+)*)['"]?[ \t]*$/gmu)) {
      const least = android.variables[match[1]];
      if (least && compareVersions(match[2], least) < 0) below("variables.gradle", variables, match.index, match[1], match[2], least);
    }
  }

  const wrapperFile = "gradle/wrapper/gradle-wrapper.properties";
  const wrapper = await readOptional(path.join(base, wrapperFile));
  const gradle = wrapper === null ? null : /gradle-(\d+(?:\.\d+)*)-(?:all|bin)\.zip/u.exec(wrapper);
  if (gradle && compareVersions(gradle[1], android.gradle) < 0) {
    below(wrapperFile, wrapper, gradle.index, "The Gradle wrapper", gradle[1], android.gradle);
  }

  const build = await readOptional(path.join(base, "build.gradle"));
  if (build !== null) {
    const pins = [
      [/com\.android\.tools\.build:gradle:(\d+(?:\.\d+)*)/gu, "The Android Gradle Plugin", android.androidGradlePlugin],
      [/com\.google\.gms:google-services:(\d+(?:\.\d+)*)/gu, "com.google.gms:google-services", android.googleServices],
      [/kotlin_version\s*=\s*['"](\d+(?:\.\d+)*)['"]/gu, "kotlin_version", android.kotlin],
      [/org\.jetbrains\.kotlin:kotlin[\w-]*:(\d+(?:\.\d+)*)/gu, "Kotlin", android.kotlin]
    ];
    for (const [pattern, what, least] of pins) {
      for (const match of build.matchAll(pattern)) {
        if (compareVersions(match[1], least) < 0) below("build.gradle", build, match.index, what, match[1], least);
      }
    }
  }

  const manifestFile = "app/src/main/AndroidManifest.xml";
  const manifest = await readOptional(path.join(base, manifestFile));
  if (manifest !== null) {
    for (const match of manifest.matchAll(/android:configChanges\s*=\s*"([^"]*)"/gu)) {
      if (match[1].split("|").includes(android.configChange)) continue;
      findings.push({
        file: relative(manifestFile),
        line: lineAt(manifest, match.index),
        rule: "capacitor/android",
        message: `android:configChanges lacks ${android.configChange}; Capacitor ${major} adds it so that the WebView does not ` +
          "reload when the screen's density changes."
      });
    }
  }
  return findings;
}

async function iosFindings(root, directory, { major, requirements }) {
  const least = requirements.ios.deploymentTarget;
  const findings = [];
  const projectFile = toPosixPath(path.join(directory, "App/App.xcodeproj/project.pbxproj"));
  const project = await readOptional(path.join(root, projectFile));
  if (project !== null) {
    const lower = [...project.matchAll(/IPHONEOS_DEPLOYMENT_TARGET\s*=\s*"?(\d+(?:\.\d+)*)"?\s*;/gu)]
      .filter((match) => compareVersions(match[1], least) < 0);
    if (lower.length > 0) {
      findings.push({
        file: projectFile,
        line: lineAt(project, lower[0].index),
        rule: "capacitor/ios",
        message: `IPHONEOS_DEPLOYMENT_TARGET is ${[...new Set(lower.map((match) => match[1]))].join(", ")} in ${lower.length} ` +
          `place(s); Capacitor ${major} needs ${least} for the project and every target.`
      });
    }
  }
  const podfileFile = toPosixPath(path.join(directory, "App/Podfile"));
  const podfile = await readOptional(path.join(root, podfileFile));
  const platform = podfile === null ? null : /platform\s+:ios\s*,\s*['"](\d+(?:\.\d+)*)['"]/u.exec(podfile);
  if (platform && compareVersions(platform[1], least) < 0) {
    findings.push({
      file: podfileFile,
      line: lineAt(podfile, platform.index),
      rule: "capacitor/ios",
      message: `platform :ios is ${platform[1]}; Capacitor ${major} needs ${least}.`
    });
  }
  return findings;
}

// The app's Capacitor findings against what its JSKIT packages need. `applies` is false for an app none of whose
// declared JSKIT packages needs Capacitor; such an app's Capacitor, if any, is its own.
async function checkCapacitor({ projectRoot, catalog, manifests, declaredPackageIds }) {
  const root = path.resolve(projectRoot);
  const requirement = capacitorRequirement(catalog);
  const needing = requirement ? [...declaredPackageIds].filter((packageId) => requirement.requiredBy.has(packageId)).sort() : [];
  if (!requirement || needing.length < 1) return { ok: true, applies: false, findings: [] };

  const lockText = await readOptional(path.join(root, "package-lock.json"));
  let lockPackages = {};
  try {
    lockPackages = lockText === null ? {} : JSON.parse(lockText).packages || {};
  } catch {
    // jskit check's graph report names an unreadable lockfile.
  }
  const config = await readCapacitorConfig(root);
  const native = await hasAndroidProject(path.join(root, config.android)) ||
    await fileExists(path.join(root, config.ios, "App/App.xcodeproj/project.pbxproj"));
  const findings = [
    ...packageFindings({ manifests, root, lockPackages, requirement, native }),
    ...configFindings(config, requirement),
    ...(await appConfigFindings(root, requirement)),
    ...(await androidFindings(root, config.android, requirement)),
    ...(await iosFindings(root, config.ios, requirement))
  ];
  return { ok: findings.length < 1, applies: true, findings, requirement, needing };
}

// What the app does to move, in order: Capacitor's own migration first, then JSKIT's update.
function capacitorMigrationSteps(requirement) {
  const { major, requirements, plugins } = requirement;
  const pluginSpecs = [...plugins].map(([name, { range }]) => `${name}@${range}`).sort();
  const steps = [
    `npm install --save-dev @capacitor/cli@latest-${major}   (npm's latest tag is a newer Capacitor major)`,
    ...(pluginSpecs.length > 0
      ? [`npm install ${pluginSpecs.join(" ")}   (the native plugins JSKIT's packages call, which npx cap sync builds ` +
        "only when the app lists them)"]
      : []),
    "npx cap migrate",
    "Change by hand what cap migrate reports it could not, and each finding above it leaves, such as a Capacitor " +
      "config option the major removed or config.mobile.android in config/public.js.",
    "npx cap sync",
    "npm run jskit:update, then npm run jskit:check, which repeats this check."
  ];
  return [
    `Move the app to Capacitor ${major} as Capacitor's upgrade guide says (${requirements.guide}), with JDK ` +
      `${requirements.jdk} or newer as JAVA_HOME:`,
    ...steps.map((step, index) => `  ${index + 1}. ${step}`)
  ].join("\n");
}

function formatFinding({ file, line, rule, message }) {
  return `${file}${line ? `:${line}` : ""}  ${rule}  ${message}`;
}

function formatCapacitorReport(result) {
  if (!result.applies) return "";
  const { major, range } = result.requirement;
  const needs = `${result.needing.join(", ")} need${result.needing.length > 1 ? "" : "s"} Capacitor ${major} (${CORE_PACKAGE} ${range})`;
  if (result.ok) return `JSKIT Capacitor: the app's Capacitor packages and native projects are on Capacitor ${major}; ${needs}.`;
  return [
    ...result.findings.map(formatFinding),
    `JSKIT Capacitor: ${result.findings.length} error(s). ${needs}.`,
    capacitorMigrationSteps(result.requirement)
  ].join("\n");
}

export {
  CAPACITOR_PACKAGES,
  REQUIREMENTS as CAPACITOR_REQUIREMENTS,
  capacitorMigrationSteps,
  capacitorRequirement,
  checkCapacitor,
  formatCapacitorReport,
  formatFinding as formatCapacitorFinding
};
