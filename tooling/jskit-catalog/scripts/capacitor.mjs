import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileExists, toPosixPath } from "./files.mjs";

// The Capacitor part of `jskit check`, and the update's refusal: an app whose JSKIT packages need Capacitor (the
// catalog's packages that depend on @capacitor/core, such as @jskit-ai/mobile-capacitor) must be on that Capacitor
// major in its own packages and in the native projects Capacitor made for it (android/, ios/). Those projects are
// app-owned source that `npx cap add` wrote once from the Capacitor of that day, so a JSKIT update cannot move them;
// Capacitor's own `npx cap migrate` does, and what it leaves the app changes by hand. Read from files, never run.

const CORE_PACKAGE = "@capacitor/core";
const DEPENDENCY_FIELDS = Object.freeze(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]);

// The packages `npx cap migrate` moves with the major (@capacitor/cli 9.0.0's migrate task, its libs and plugins):
// Capacitor's own, released at Capacitor's majors. The plugins it moves to ranges of their own (inappbrowser and the like)
// are not among them.
// Capacitor's own libraries, whose major is the app's Capacitor major.
const CAPACITOR_LIBRARIES = Object.freeze(["@capacitor/core", "@capacitor/cli", "@capacitor/ios", "@capacitor/android"]);
const CAPACITOR_PACKAGES = Object.freeze([
  ...CAPACITOR_LIBRARIES,
  "@capacitor/action-sheet", "@capacitor/app", "@capacitor/app-launcher", "@capacitor/browser", "@capacitor/camera",
  "@capacitor/clipboard", "@capacitor/device", "@capacitor/dialog", "@capacitor/filesystem", "@capacitor/geolocation",
  "@capacitor/google-maps", "@capacitor/haptics", "@capacitor/keyboard", "@capacitor/local-notifications",
  "@capacitor/motion", "@capacitor/network", "@capacitor/preferences", "@capacitor/push-notifications",
  "@capacitor/screen-orientation", "@capacitor/screen-reader", "@capacitor/share", "@capacitor/splash-screen",
  "@capacitor/status-bar", "@capacitor/text-zoom", "@capacitor/toast"
]);

// What the Capacitor major JSKIT's packages need asks of an app, from its upgrade guide and its CLI's templates. Each
// version is the least the app may have.
const REQUIREMENTS = Object.freeze({
  9: Object.freeze({
    guide: "https://capacitorjs.com/docs/updating/9-0",
    node: 24,
    jdk: 21,
    android: Object.freeze({
      // android/variables.gradle: the template's values, then the plugins' (checked where the app has them).
      // targetSdkVersion 37 is above Google Play's floor of 36 for new apps and updates since 31 August 2026.
      variables: Object.freeze({
        minSdkVersion: "26",
        compileSdkVersion: "37",
        targetSdkVersion: "37",
        androidxActivityVersion: "1.13.0",
        androidxAppCompatVersion: "1.8.0",
        androidxCoordinatorLayoutVersion: "1.3.0",
        androidxCoreVersion: "1.19.1",
        androidxFragmentVersion: "1.9.1",
        coreSplashScreenVersion: "1.2.0",
        androidxWebkitVersion: "1.17.1",
        junitVersion: "4.13.2",
        androidxJunitVersion: "1.3.0",
        androidxEspressoCoreVersion: "3.7.0",
        cordovaAndroidVersion: "15.1.0",
        androidxBrowserVersion: "1.10.0",
        androidxMaterialVersion: "1.14.0",
        androidxExifInterfaceVersion: "1.4.2",
        androidxCoreKTXVersion: "1.19.1",
        firebaseMessagingVersion: "25.0.1",
        playServicesLocationVersion: "21.4.0",
        googleMapsPlayServicesVersion: "20.1.0",
        googleMapsUtilsVersion: "5.0.0",
        googleMapsKtxVersion: "6.0.1",
        googleMapsUtilsKtxVersion: "6.0.1",
        kotlinxCoroutinesVersion: "1.11.0"
      }),
      gradle: "9.8.2",
      androidGradlePlugin: "9.4.1",
      googleServices: "4.5.0",
      configChange: "density",
      // Lines AGP 9 and Gradle 9 refuse or no longer need, each with where it is read and what replaces it.
      removedLines: Object.freeze([
        Object.freeze({
          file: "build.gradle",
          pattern: /org\.jetbrains\.kotlin:kotlin-gradle-plugin/u,
          message: "The Kotlin Gradle Plugin is applied by hand; AGP 9 bundles Kotlin (2.2.10): remove its classpath."
        }),
        Object.freeze({
          file: "app/build.gradle",
          pattern: /apply plugin:\s*['"](?:kotlin-android|org\.jetbrains\.kotlin\.android)['"]|id\s*\(?\s*['"](?:kotlin-android|org\.jetbrains\.kotlin\.android)['"]/u,
          message: "The kotlin-android plugin is applied by hand; AGP 9 bundles Kotlin (2.2.10): remove it."
        }),
        Object.freeze({
          file: "app/build.gradle",
          pattern: /org\.jetbrains\.kotlin:kotlin-stdlib/u,
          message: "kotlin-stdlib is a dependency by hand; AGP 9 bundles Kotlin (2.2.10): remove it."
        }),
        Object.freeze({ file: "build.gradle", pattern: /\bjcenter\s*\(\s*\)/u, message: "jcenter() is gone in Gradle 9: use mavenCentral()." }),
        Object.freeze({ file: "app/build.gradle", pattern: /\bjcenter\s*\(\s*\)/u, message: "jcenter() is gone in Gradle 9: use mavenCentral()." }),
        Object.freeze({
          file: "settings.gradle",
          pattern: /capacitor-cordova-android-plugins/u,
          message: "capacitor-cordova-android-plugins is named by hand; Capacitor 9 includes it through " +
            "capacitor.settings.gradle only when a Cordova plugin is installed: remove these lines."
        }),
        Object.freeze({
          file: "app/build.gradle",
          pattern: /capacitor-cordova-android-plugins/u,
          message: "capacitor-cordova-android-plugins is named by hand; Capacitor 9 includes it through " +
            "capacitor.build.gradle only when a Cordova plugin is installed: remove these lines (and re-add " +
            "repositories { flatDir { dirs 'libs' } } if the app uses .aar files in app/libs)."
        }),
        Object.freeze({
          file: "app/build.gradle",
          pattern: /proguard-android\.txt/u,
          message: "proguard-android.txt is gone in AGP 9: use proguard-android-optimize.txt."
        })
      ]),
      // gradle.properties flags the AGP Upgrade Assistant added, which AGP 9 removed.
      removedProperties: Object.freeze([
        "android.builtInKotlin", "android.defaults.buildfeatures.resvalues", "android.dependency.useConstraints",
        "android.enableAppCompileTimeRClass", "android.newDsl", "android.r8.optimizedResourceShrinking",
        "android.r8.strictFullModeForKeepRules", "android.sdk.defaultTargetSdkToCompileSdkIfUnset",
        "android.uniquePackageNames", "android.usesSdkInManifest.disallowed"
      ]),
      // The activity calls EdgeToEdge.enable(this) (Java) or enableEdgeToEdge() (Kotlin) after super.onCreate, which
      // System Bars' insets need, unless the Capacitor config turns its insets handling off.
      edgeToEdge: /\bEdgeToEdge\.enable\s*\(|\benableEdgeToEdge\s*\(/u
    }),
    ios: Object.freeze({
      deploymentTarget: "16.0",
      // Capacitor 9's entry point is a SwiftUI App in App/App.swift; CAPACITOR_DEBUG is no longer read.
      swiftUiEntry: "App/App.swift",
      debugSetting: "CAPACITOR_DEBUG"
    }),
    // Capacitor config options a major removed, with what replaces them.
    removedConfig: Object.freeze({
      adjustMarginsForEdgeToEdge: "android.adjustMarginsForEdgeToEdge is gone since Capacitor 8: remove it, and lay out " +
        "edge to edge with the System Bars core plugin and CSS env(safe-area-inset-*)."
    }),
    // config.mobile.android in config/public.js, as the foundation patterns write it.
    appConfig: Object.freeze({ minSdk: "26", targetSdk: "37" }),
    // Google Play takes new apps and updates only at this targetSdkVersion or higher, since 31 August 2026.
    playTargetSdk: "36"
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
        message: `config.mobile.android.${key} is ${match[1]}; Capacitor ${major} needs ${least} or higher` +
          (key === "targetSdk" && compareVersions(match[1], requirements.playTargetSdk) < 0
            ? `, and Google Play takes new apps and updates only at ${requirements.playTargetSdk} or higher.`
            : ".")
      });
    }
  }
  return findings;
}

// A Capacitor Android project: `npx cap add android` writes capacitor.settings.gradle beside variables.gradle.
async function hasAndroidProject(base) {
  return await fileExists(path.join(base, "capacitor.settings.gradle")) || fileExists(path.join(base, "variables.gradle"));
}

// The app's activities that extend Capacitor's BridgeActivity, each with its path below the Android project and its text.
async function bridgeActivities(base) {
  const activities = [];
  const visit = async (directory) => {
    let entries;
    try {
      entries = await readdir(path.join(base, directory), { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
      throw error;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const relative = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(relative);
      } else if (/\.(?:java|kt)$/u.test(entry.name)) {
        const text = await readFile(path.join(base, relative), "utf8");
        if (/\bextends\s+BridgeActivity\b|:\s*BridgeActivity\s*\(/u.test(text)) activities.push({ file: relative, text });
      }
    }
  };
  await visit(path.join("app", "src", "main", "java"));
  await visit(path.join("app", "src", "main", "kotlin"));
  return activities;
}

async function androidFindings(root, directory, { major, requirements }, config) {
  const android = requirements.android;
  const base = path.join(root, directory);
  const relative = (file) => toPosixPath(path.join(directory, file));
  if (!(await hasAndroidProject(base))) return [];
  const byFile = new Map();
  const add = (file, text, index, message) => {
    const list = byFile.get(file) || [];
    list.push({ file: relative(file), line: index === null ? undefined : lineAt(text, index), rule: "capacitor/android", message });
    byFile.set(file, list);
  };
  const below = (file, text, index, what, found, least) =>
    add(file, text, index, `${what} is ${found}; Capacitor ${major} needs ${least} or higher.`);
  const texts = new Map();
  const read = async (file) => {
    if (!texts.has(file)) texts.set(file, await readOptional(path.join(base, file)));
    return texts.get(file);
  };

  const variables = await read("variables.gradle");
  if (variables !== null) {
    for (const match of variables.matchAll(/^[ \t]*(\w+)[ \t]*=[ \t]*['"]?(\d+(?:\.\d+)*)['"]?[ \t]*$/gmu)) {
      const least = android.variables[match[1]];
      if (least && compareVersions(match[2], least) < 0) below("variables.gradle", variables, match.index, match[1], match[2], least);
    }
  }

  const wrapperFile = "gradle/wrapper/gradle-wrapper.properties";
  const wrapper = await read(wrapperFile);
  const gradle = wrapper === null ? null : /gradle-(\d+(?:\.\d+)*)-(?:all|bin)\.zip/u.exec(wrapper);
  if (gradle && compareVersions(gradle[1], android.gradle) < 0) {
    below(wrapperFile, wrapper, gradle.index, "The Gradle wrapper", gradle[1], android.gradle);
  }

  const build = await read("build.gradle");
  if (build !== null) {
    const pins = [
      [/com\.android\.tools\.build:gradle:(\d+(?:\.\d+)*)/gu, "The Android Gradle Plugin", android.androidGradlePlugin],
      [/com\.google\.gms:google-services:(\d+(?:\.\d+)*)/gu, "com.google.gms:google-services", android.googleServices]
    ];
    for (const [pattern, what, least] of pins) {
      for (const match of build.matchAll(pattern)) {
        if (compareVersions(match[1], least) < 0) below("build.gradle", build, match.index, what, match[1], least);
      }
    }
  }

  for (const { file, pattern, message } of android.removedLines) {
    const text = await read(file);
    const match = text === null ? null : pattern.exec(text);
    if (match) add(file, text, match.index, message);
  }

  const properties = await read("gradle.properties");
  if (properties !== null) {
    for (const name of android.removedProperties) {
      const match = new RegExp(String.raw`^[ \t]*${name.replace(/\./gu, "\\.")}[ \t]*=`, "mu").exec(properties);
      if (match) add("gradle.properties", properties, match.index, `${name} is set; AGP 9 removed it: remove the line.`);
    }
  }

  const manifestFile = "app/src/main/AndroidManifest.xml";
  const manifest = await read(manifestFile);
  if (manifest !== null) {
    for (const match of manifest.matchAll(/android:configChanges\s*=\s*"([^"]*)"/gu)) {
      if (match[1].split("|").includes(android.configChange)) continue;
      add(manifestFile, manifest, match.index, `android:configChanges lacks ${android.configChange}; Capacitor adds it so ` +
        "that the WebView does not reload when the screen's density changes.");
    }
  }

  if (!/insetsHandling["']?\s*:\s*["']disable["']/u.test(config.text)) {
    for (const { file, text } of await bridgeActivities(base)) {
      if (android.edgeToEdge.test(text)) continue;
      const name = path.basename(file).replace(/\.(?:java|kt)$/u, "");
      const declaration = /\bclass\s+\w+/u.exec(text);
      add(file, text, declaration ? declaration.index : null, `${name} does not enable edge to edge; Capacitor ${major}'s ` +
        "System Bars insets need EdgeToEdge.enable(this) (Java) or enableEdgeToEdge() (Kotlin) after super.onCreate.");
    }
  }

  const order = ["variables.gradle", wrapperFile, "build.gradle", "settings.gradle", "app/build.gradle", "gradle.properties",
    manifestFile];
  const rank = (file) => (order.includes(file) ? order.indexOf(file) : order.length);
  return [...byFile].sort(([left], [right]) => rank(left) - rank(right) || left.localeCompare(right))
    .flatMap(([, list]) => list.sort((left, right) => (left.line || 0) - (right.line || 0)));
}

async function iosFindings(root, directory, { major, requirements }) {
  const { deploymentTarget: least, swiftUiEntry, debugSetting } = requirements.ios;
  const findings = [];
  const projectFile = toPosixPath(path.join(directory, "App/App.xcodeproj/project.pbxproj"));
  const project = await readOptional(path.join(root, projectFile));
  if (project === null) return findings;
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
  if (!(await fileExists(path.join(root, directory, "App", swiftUiEntry)))) {
    const delegateFile = toPosixPath(path.join(directory, "App/App/AppDelegate.swift"));
    const delegate = await readOptional(path.join(root, delegateFile));
    const entry = delegate === null ? null : /@(?:main|UIApplicationMain)\b/u.exec(delegate);
    findings.push({
      file: delegate === null ? toPosixPath(path.join(directory, "App", swiftUiEntry)) : delegateFile,
      line: entry ? lineAt(delegate, entry.index) : undefined,
      rule: "capacitor/ios",
      message: `AppDelegate.swift is the app's entry point; Capacitor ${major}'s is a SwiftUI App in App.swift, with ` +
        "CapacitorView.swift, which npx cap migrate writes."
    });
  }
  for (const file of ["App/App/Info.plist", "debug.xcconfig"]) {
    const name = toPosixPath(path.join(directory, file));
    const text = await readOptional(path.join(root, name));
    const setting = text === null ? null : new RegExp(String.raw`\b${debugSetting}\b`, "u").exec(text);
    if (setting) {
      findings.push({
        file: name,
        line: lineAt(text, setting.index),
        rule: "capacitor/ios",
        message: `${debugSetting} is set; Capacitor ${major} no longer reads it (debug builds keep web inspection): remove it.`
      });
    }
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
    ...(await androidFindings(root, config.android, requirement, config)),
    ...(await iosFindings(root, config.ios, requirement))
  ];
  // The lowest Capacitor major the app declares for Capacitor's own packages, where its steps start.
  const declaredMajors = manifests.flatMap((manifest) => DEPENDENCY_FIELDS.flatMap((field) =>
    CAPACITOR_LIBRARIES.map((name) => specMajor(manifest.value?.[field]?.[name])))).filter(Number.isInteger);
  const fromMajor = declaredMajors.length > 0 ? Math.min(...declaredMajors) : null;
  return { ok: findings.length < 1, applies: true, findings, requirement, needing, fromMajor };
}

// What the app does to move, in order: Capacitor's own migration first, then JSKIT's update.
// What the app does to move, in order, from the lowest Capacitor major it declares (fromMajor; null when it declares none):
// Capacitor's own migration first, one major at a time, since each major's npx cap migrate takes only an app on the major
// before it; then the plugins JSKIT's packages call, which peer on the new @capacitor/core; then JSKIT's update.
function capacitorMigrationSteps(requirement, fromMajor = null) {
  const { major, range, requirements, plugins } = requirement;
  const pluginSpecs = [...plugins].map(([name, { range: pluginRange }]) => `${name}@${pluginRange}`).sort();
  const steps = [];
  for (let step = Number.isInteger(fromMajor) ? fromMajor + 1 : major; step < major; step += 1) {
    steps.push(`npm install --save-dev @capacitor/cli@^${step}.0.0   (Capacitor ${step + 1}'s npx cap migrate takes only a ` +
      `Capacitor ${step} app)`, "npx cap migrate");
  }
  steps.push(`npm install --save-dev @capacitor/cli@${range}`, "npx cap migrate");
  if (pluginSpecs.length > 0) {
    steps.push(`npm install ${pluginSpecs.join(" ")}   (the native plugins JSKIT's packages call, which npx cap sync builds ` +
      "only when the app lists them)");
  }
  steps.push(
    "Change by hand what cap migrate reports it could not, and each finding above it leaves, such as a Capacitor " +
      "config option the major removed or config.mobile.android in config/public.js.",
    "npx cap sync",
    "npm run jskit:update, then npm run jskit:check, which repeats this check."
  );
  return [
    `Move the app to Capacitor ${major} as Capacitor's upgrade guide says (${requirements.guide}), with Node.js ` +
      `${requirements.node} or newer and JDK ${requirements.jdk} or newer as JAVA_HOME:`,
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
    capacitorMigrationSteps(result.requirement, result.fromMajor)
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
