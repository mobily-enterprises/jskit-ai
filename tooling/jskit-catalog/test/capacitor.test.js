import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  CAPACITOR_REQUIREMENTS,
  capacitorRequirement,
  checkCapacitor,
  formatCapacitorReport
} from "../scripts/capacitor.mjs";
import { writeAgentsBlock } from "../scripts/agents-block.mjs";
import { discoverProjectManifests, updateProject } from "../scripts/project-packages.mjs";

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../scripts/jskit.mjs", import.meta.url));
const REPOSITORY = fileURLToPath(new URL("../../../", import.meta.url));
const BUNDLED_CATALOG = JSON.parse(await readFile(new URL("../catalog/packages.json", import.meta.url), "utf8"));
const MOBILE = "@jskit-ai/mobile-capacitor";
const MOBILE_VERSION = BUNDLED_CATALOG.release.packages[MOBILE];
// An app's JSKIT version is its root's @jskit-ai/jskit-catalog, which plain jskit check reads first.
const CATALOG = "@jskit-ai/jskit-catalog";
const CATALOG_VERSION = BUNDLED_CATALOG.release.packages[CATALOG];
const MAIN_ACTIVITY = "android/app/src/main/java/com/example/fieldnotes/MainActivity.java";

// The native files `npx cap add android` and `npx cap add ios` write, as @capacitor/cli 7.6.11's, 8.6.3's and 9.0.0's
// templates have them, trimmed to the lines the check reads. The Capacitor 7 app's iOS project uses CocoaPods, the
// Capacitor 8 and 9 apps' Swift Package Manager (each major's default). The Capacitor 8 app also has what an app on it
// commonly adds: Kotlin, and the AGP Upgrade Assistant's gradle.properties flags.
const NATIVE = {
  7: {
    variables: "ext {\n    minSdkVersion = 23\n    compileSdkVersion = 35\n    targetSdkVersion = 35\n" +
      "    androidxActivityVersion = '1.9.2'\n    androidxAppCompatVersion = '1.7.0'\n" +
      "    androidxCoordinatorLayoutVersion = '1.2.0'\n    androidxCoreVersion = '1.15.0'\n" +
      "    androidxFragmentVersion = '1.8.4'\n    coreSplashScreenVersion = '1.0.1'\n    androidxWebkitVersion = '1.12.1'\n" +
      "    junitVersion = '4.13.2'\n    androidxJunitVersion = '1.2.1'\n    androidxEspressoCoreVersion = '3.6.1'\n" +
      "    cordovaAndroidVersion = '10.1.1'\n}",
    gradle: "8.11.1",
    agp: "8.7.2",
    googleServices: "4.4.2",
    buildExtra: "",
    buildTail: "allprojects { repositories { google(); jcenter() } }\n",
    appPlugin: "",
    gradleProperties: "",
    configChanges: "orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode|navigation",
    ios: "14.0",
    pods: true
  },
  8: {
    variables: "ext {\n    minSdkVersion = 24\n    compileSdkVersion = 36\n    targetSdkVersion = 36\n" +
      "    androidxActivityVersion = '1.11.0'\n    androidxAppCompatVersion = '1.7.1'\n" +
      "    androidxCoordinatorLayoutVersion = '1.3.0'\n    androidxCoreVersion = '1.17.0'\n" +
      "    androidxFragmentVersion = '1.8.9'\n    coreSplashScreenVersion = '1.2.0'\n    androidxWebkitVersion = '1.14.0'\n" +
      "    junitVersion = '4.13.2'\n    androidxJunitVersion = '1.3.0'\n    androidxEspressoCoreVersion = '3.7.0'\n" +
      "    cordovaAndroidVersion = '14.0.1'\n}",
    gradle: "8.14.3",
    agp: "8.13.0",
    googleServices: "4.4.4",
    buildExtra: "        classpath \"org.jetbrains.kotlin:kotlin-gradle-plugin:$kotlin_version\"\n",
    buildTail: "",
    appPlugin: "apply plugin: 'kotlin-android'",
    gradleProperties: "android.defaults.buildfeatures.resvalues=true\nandroid.newDsl=false\nandroid.builtInKotlin=false\n",
    configChanges: "orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode|navigation|density",
    ios: "15.0",
    pods: false
  },
  9: {
    variables: "ext {\n    minSdkVersion = 26\n    compileSdkVersion = 37\n    targetSdkVersion = 37\n" +
      "    androidxActivityVersion = '1.13.0'\n    androidxAppCompatVersion = '1.8.0'\n" +
      "    androidxCoordinatorLayoutVersion = '1.3.0'\n    androidxCoreVersion = '1.19.1'\n" +
      "    androidxFragmentVersion = '1.9.1'\n    coreSplashScreenVersion = '1.2.0'\n    androidxWebkitVersion = '1.17.1'\n" +
      "    junitVersion = '4.13.2'\n    androidxJunitVersion = '1.3.0'\n    androidxEspressoCoreVersion = '3.7.0'\n" +
      "    cordovaAndroidVersion = '15.1.0'\n}",
    gradle: "9.8.2",
    agp: "9.4.1",
    googleServices: "4.5.0",
    buildExtra: "",
    buildTail: "",
    appPlugin: "",
    gradleProperties: "",
    configChanges: "orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode|navigation|density",
    ios: "16.0",
    pods: false
  }
};

function nativeFiles(major) {
  const native = NATIVE[major];
  const before9 = major < 9;
  const target = `\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = ${native.ios};\n`;
  return {
    "android/capacitor.settings.gradle": "// DO NOT EDIT THIS FILE! IT IS GENERATED EACH TIME \"capacitor update\" IS RUN\n",
    "android/variables.gradle": native.variables,
    "android/build.gradle": "buildscript {\n    dependencies {\n" +
      `        classpath 'com.android.tools.build:gradle:${native.agp}'\n` +
      `        classpath 'com.google.gms:google-services:${native.googleServices}'\n${native.buildExtra}    }\n}\n${native.buildTail}`,
    "android/settings.gradle": before9
      ? "include ':app'\ninclude ':capacitor-cordova-android-plugins'\n" +
        "project(':capacitor-cordova-android-plugins').projectDir = new File('./capacitor-cordova-android-plugins/')\n\n" +
        "apply from: 'capacitor.settings.gradle'\n"
      : "include ':app'\n\napply from: 'capacitor.settings.gradle'\n",
    "android/gradle.properties": `org.gradle.jvmargs=-Xmx1536m\nandroid.useAndroidX=true\n${native.gradleProperties}`,
    "android/gradle/wrapper/gradle-wrapper.properties":
      `distributionBase=GRADLE_USER_HOME\ndistributionUrl=https\\://services.gradle.org/distributions/gradle-${native.gradle}-all.zip\n`,
    "android/app/build.gradle": `apply plugin: 'com.android.application'\n${native.appPlugin}\nandroid {\n    buildTypes {\n` +
      `        release {\n            minifyEnabled ${before9 ? "false" : "true"}\n` +
      `            proguardFiles getDefaultProguardFile('${before9 ? "proguard-android.txt" : "proguard-android-optimize.txt"}'), ` +
      "'proguard-rules.pro'\n        }\n    }\n}\n\ndependencies {\n" +
      `    implementation project(':${before9 ? "capacitor-cordova-android-plugins" : "capacitor-android"}')\n}\n`,
    "android/app/src/main/AndroidManifest.xml": "<manifest>\n    <application>\n        <activity\n" +
      `            android:configChanges="${native.configChanges}"\n            android:name=".MainActivity">\n` +
      "        </activity>\n        <activity\n" +
      "            android:configChanges=\"keyboard|keyboardHidden|screenLayout|screenSize|orientation\"\n" +
      "            android:name=\"com.facebook.FacebookActivity\" />\n    </application>\n</manifest>\n",
    [MAIN_ACTIVITY]: before9
      ? "package com.example.fieldnotes;\n\nimport com.getcapacitor.BridgeActivity;\n\npublic class MainActivity extends BridgeActivity {}\n"
      : "package com.example.fieldnotes;\n\nimport android.os.Bundle;\nimport androidx.activity.EdgeToEdge;\n" +
        "import com.getcapacitor.BridgeActivity;\n\npublic class MainActivity extends BridgeActivity {\n" +
        "    @Override\n    protected void onCreate(Bundle savedInstanceState) {\n" +
        "        super.onCreate(savedInstanceState);\n        EdgeToEdge.enable(this);\n    }\n}\n",
    "ios/App/App.xcodeproj/project.pbxproj": `{\n${target}${target}${target}}\n`,
    "ios/App/App/AppDelegate.swift": before9
      ? "import UIKit\nimport Capacitor\n\n@UIApplicationMain\nclass AppDelegate: UIResponder, UIApplicationDelegate {\n}\n"
      : "import UIKit\nimport Capacitor\n\nclass AppDelegate: NSObject, UIApplicationDelegate {\n}\n",
    ...(major === 9 ? { "ios/App/App/App.swift": "import SwiftUI\n\n@main\nstruct CapacitorApp: App {\n}\n" } : {}),
    ...(native.pods
      ? { "ios/App/Podfile": `require_relative '../../node_modules/@capacitor/ios/scripts/pods_helpers'\n\nplatform :ios, '${native.ios}'\n` }
      : { "ios/App/CapApp-SPM/Package.swift": "// swift-tools-version: 5.9\n" }),
    ...(major === 8
      ? {
          "ios/debug.xcconfig": "CAPACITOR_DEBUG = true\n",
          "ios/App/App/Info.plist": "<plist>\n<dict>\n\t<key>CAPACITOR_DEBUG</key>\n\t<string>$(CAPACITOR_DEBUG)</string>\n</dict>\n</plist>\n"
        }
      : {})
  };
}

const PACKAGES = {
  7: { android: "^7.4.4", app: "^7.1.0", cli: "^7.4.4", installed: "7.4.4", appInstalled: "7.1.0" },
  8: { android: "^8.6.3", app: "^8.1.2", browser: "^8.0.5", cli: "^8.6.3", installed: "8.6.3", appInstalled: "8.1.2" },
  9: { android: "^9.0.0", app: "^9.0.2", browser: "^9.0.2", cli: "^9.0.0", installed: "9.0.0", appInstalled: "9.0.2" }
};

// An app whose JSKIT mobile runtime needs Capacitor 9: its own Capacitor packages, lockfile, native projects and config at
// `major`, with every lockfile entry installed, so that all of plain jskit check reads it. A Capacitor 7 app made from the
// earlier guide lacks @capacitor/browser, which it said nothing of.
function capacitorApp(major, { configPublic, capacitorConfig = {}, coreCopies = [], browser = major > 7, native = true } = {}) {
  const versions = PACKAGES[major];
  const browserRange = versions.browser || "^9.0.2";
  const dependencies = {
    [MOBILE]: MOBILE_VERSION,
    "@capacitor/android": versions.android,
    "@capacitor/app": versions.app,
    ...(browser ? { "@capacitor/browser": browserRange } : {})
  };
  const devDependencies = { [CATALOG]: CATALOG_VERSION, "@capacitor/cli": versions.cli };
  const installed = {
    [`node_modules/${CATALOG}`]: CATALOG_VERSION,
    [`node_modules/${MOBILE}`]: MOBILE_VERSION,
    ...(browser ? { "node_modules/@capacitor/browser": browserRange.slice(1) } : {}),
    "node_modules/@capacitor/android": versions.installed,
    "node_modules/@capacitor/app": versions.appInstalled,
    "node_modules/@capacitor/cli": versions.installed,
    "node_modules/@capacitor/core": versions.installed,
    ...Object.fromEntries(coreCopies)
  };
  const files = {
    "package.json": `${JSON.stringify({ name: "field-notes", private: true, type: "module", dependencies, devDependencies }, null, 2)}\n`,
    "package-lock.json": `${JSON.stringify({
      name: "field-notes",
      lockfileVersion: 3,
      packages: {
        "": { name: "field-notes", dependencies, devDependencies },
        ...Object.fromEntries(Object.entries(installed).map(([packagePath, version]) => [packagePath, { version }]))
      }
    }, null, 2)}\n`,
    "capacitor.config.json": `${JSON.stringify({ appId: "com.example.fieldnotes", appName: "Field Notes", webDir: "dist", ...capacitorConfig }, null, 2)}\n`,
    ...(native ? nativeFiles(major) : {}),
    ...(configPublic === undefined ? {} : { "config/public.js": configPublic })
  };
  for (const [packagePath, version] of Object.entries(installed)) {
    const name = packagePath.slice(packagePath.lastIndexOf("node_modules/") + "node_modules/".length);
    files[`${packagePath}/package.json`] = `${JSON.stringify({ name, version })}\n`;
  }
  return files;
}

async function withApp(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-capacitor-"));
  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), content);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function check(root, catalog = BUNDLED_CATALOG) {
  const manifests = await discoverProjectManifests(root);
  const declaredPackageIds = new Set(manifests.flatMap((manifest) =>
    Object.keys({ ...manifest.value.dependencies, ...manifest.value.devDependencies }).filter((name) => name.startsWith("@jskit-ai/"))));
  return checkCapacitor({ projectRoot: root, catalog, manifests, declaredPackageIds });
}

const findingIds = (result) => result.findings.map(({ file, line, rule }) => `${file}${line ? `:${line}` : ""} ${rule}`);
// The findings Capacitor 9's upgrade guide requires, which jskit update waits for.
const requiredIds = (result) => findingIds({ findings: result.findings.filter(({ required }) => required) });

// The JSKIT release after this one, as a catalog: mobile-capacitor and the catalog at their next patch versions, as a
// release moves them.
function nextPatch(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return `${major}.${minor}.${patch + 1}`;
}
const RELEASE_CATALOG = structuredClone(BUNDLED_CATALOG);
for (const packageId of [MOBILE, "@jskit-ai/jskit-catalog"]) {
  RELEASE_CATALOG.release.packages[packageId] = nextPatch(BUNDLED_CATALOG.release.packages[packageId]);
}
const lineOf = (text, needle) => text.split("\n").findIndex((line) => line.includes(needle)) + 1;

const FOUNDATION_CONFIG = await readFile(
  path.join(REPOSITORY, "packages/agent-docs/patterns/shell-foundation/example/config/public.js"),
  "utf8"
);
const withSdks = (minSdk, targetSdk) => FOUNDATION_CONFIG.replace(/minSdk: \d+/u, `minSdk: ${minSdk}`)
  .replace(/targetSdk: \d+/u, `targetSdk: ${targetSdk}`);
const CAPACITOR_7_CONFIG = withSdks(26, 35);
const CAPACITOR_8_CONFIG = withSdks(24, 36);

test("JSKIT's catalog needs Capacitor 9, at mobile-capacitor's @capacitor/core range, and the check knows Capacitor 9's requirements", async () => {
  const mobile = JSON.parse(await readFile(path.join(REPOSITORY, "packages/mobile-capacitor/package.json"), "utf8"));
  const requirement = capacitorRequirement(BUNDLED_CATALOG);
  assert.equal(requirement.major, 9);
  assert.equal(requirement.range, mobile.dependencies["@capacitor/core"]);
  assert.deepEqual(requirement.direct, [MOBILE]);
  assert.ok(requirement.requiredBy.has(MOBILE));
  assert.equal(requirement.requirements, CAPACITOR_REQUIREMENTS[9]);
  // Every Capacitor package JSKIT depends on is at that major.
  for (const [name, range] of Object.entries(mobile.dependencies).filter(([name]) => name.startsWith("@capacitor/"))) {
    assert.match(range, /^\^9\.\d+\.\d+$/u, name);
  }
  // Capacitor 9's template: target and compile SDK 37, above Google Play's floor of 36 since 31 August 2026.
  assert.equal(CAPACITOR_REQUIREMENTS[9].android.variables.targetSdkVersion, "37");
  assert.equal(CAPACITOR_REQUIREMENTS[9].android.variables.minSdkVersion, "26");
  assert.equal(CAPACITOR_REQUIREMENTS[9].android.gradle, "9.8.2");
  assert.equal(CAPACITOR_REQUIREMENTS[9].android.androidGradlePlugin, "9.4.1");
  assert.equal(CAPACITOR_REQUIREMENTS[9].ios.deploymentTarget, "16.0");
});

test("jskit check names each part of a mobile app still on Capacitor 7, and the steps that move it to Capacitor 9", async () => {
  await withApp(capacitorApp(7, {
    configPublic: CAPACITOR_7_CONFIG,
    capacitorConfig: { android: { adjustMarginsForEdgeToEdge: "auto" } },
    // The installed JSKIT's mobile-capacitor needs Capacitor 8, so npm nests its own core beside the app's 7.
    coreCopies: [[`node_modules/${MOBILE}/node_modules/@capacitor/core`, "8.6.3"]]
  }), async (root) => {
    const result = await check(root);
    assert.equal(result.applies, true);
    // Of them, what Capacitor 9's upgrade guide requires: the packages' major, variables.gradle's minimums, Gradle, AGP,
    // jcenter(), the hand-named Cordova module, proguard-android.txt, edge to edge, the deployment target and the SwiftUI
    // entry point.
    assert.deepEqual(requiredIds(result), [
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 15].map((line) => `android/variables.gradle:${line} capacitor/android`),
      "android/gradle/wrapper/gradle-wrapper.properties:2 capacitor/android",
      "android/build.gradle:3 capacitor/android",
      "android/build.gradle:7 capacitor/android",
      "android/settings.gradle:2 capacitor/android",
      "android/app/build.gradle:7 capacitor/android",
      "android/app/build.gradle:13 capacitor/android",
      `${MAIN_ACTIVITY}:5 capacitor/android`,
      "ios/App/App.xcodeproj/project.pbxproj:2 capacitor/ios",
      "ios/App/Podfile:3 capacitor/ios",
      "ios/App/App/AppDelegate.swift:4 capacitor/ios"
    ]);
    assert.deepEqual(findingIds(result), [
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      "package-lock.json capacitor/packages",
      "capacitor.config.json:6 capacitor/config",
      `config/public.js:${lineOf(CAPACITOR_7_CONFIG, "targetSdk:")} capacitor/config`,
      ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 15].map((line) => `android/variables.gradle:${line} capacitor/android`),
      "android/gradle/wrapper/gradle-wrapper.properties:2 capacitor/android",
      "android/build.gradle:3 capacitor/android",
      "android/build.gradle:4 capacitor/android",
      "android/build.gradle:7 capacitor/android",
      "android/settings.gradle:2 capacitor/android",
      "android/app/build.gradle:7 capacitor/android",
      "android/app/build.gradle:13 capacitor/android",
      "android/app/src/main/AndroidManifest.xml:4 capacitor/android",
      `${MAIN_ACTIVITY}:5 capacitor/android`,
      "ios/App/App.xcodeproj/project.pbxproj:2 capacitor/ios",
      "ios/App/Podfile:3 capacitor/ios",
      "ios/App/App/AppDelegate.swift:4 capacitor/ios"
    ]);
    const report = formatCapacitorReport(result);
    assert.match(report, /^package\.json {2}capacitor\/packages {2}@capacitor\/browser is not a dependency of the app; @jskit-ai\/mobile-capacitor calls its native plugin, and npx cap sync builds only the plugins the app's package\.json lists\. Run npm install @capacitor\/browser@\^9\.\d+\.\d+\.$/mu);
    assert.match(report, /^package\.json {2}capacitor\/packages {2}dependencies\.@capacitor\/android is \^7\.4\.4; JSKIT's packages need Capacitor 9 \(@capacitor\/core \^9\.\d+\.\d+\)/mu);
    assert.match(report, /^package-lock\.json {2}capacitor\/packages {2}@capacitor\/core is installed 2 times \(7\.4\.4 at node_modules\/@capacitor\/core, 8\.6\.3 at node_modules\/@jskit-ai\/mobile-capacitor\/node_modules\/@capacitor\/core\); Capacitor's bridge and plugins need one copy\. The copies inside @jskit-ai packages go when npm run jskit:update installs the JSKIT release that needs Capacitor 9\.$/mu);
    assert.match(report, /^android\/variables\.gradle:4 {2}capacitor\/android {2}targetSdkVersion is 35; Capacitor 9 needs 37 or higher\.$/mu);
    assert.match(report, /^android\/gradle\/wrapper\/gradle-wrapper\.properties:2 {2}capacitor\/android {2}The Gradle wrapper is 8\.11\.1; Capacitor 9 needs 9\.8\.2 or higher\.$/mu);
    assert.match(report, /^android\/build\.gradle:3 {2}capacitor\/android {2}The Android Gradle Plugin is 8\.7\.2; Capacitor 9 needs 9\.4\.1 or higher\.$/mu);
    assert.match(report, /^android\/build\.gradle:7 {2}capacitor\/android {2}jcenter\(\) is gone in Gradle 9/mu);
    assert.match(report, /^android\/settings\.gradle:2 {2}capacitor\/android {2}capacitor-cordova-android-plugins is named by hand/mu);
    assert.match(report, /^android\/app\/build\.gradle:7 {2}capacitor\/android {2}proguard-android\.txt is gone in AGP 9: use proguard-android-optimize\.txt/mu);
    assert.match(report, /^android\/app\/src\/main\/AndroidManifest\.xml:4 {2}capacitor\/android {2}android:configChanges lacks density/mu);
    assert.match(report, /MainActivity\.java:5 {2}capacitor\/android {2}MainActivity does not enable edge to edge/mu);
    assert.match(report, /^ios\/App\/App\.xcodeproj\/project\.pbxproj:2 {2}capacitor\/ios {2}IPHONEOS_DEPLOYMENT_TARGET is 14\.0 in 3 place\(s\); Capacitor 9 needs 16\.0/mu);
    assert.match(report, /^ios\/App\/App\/AppDelegate\.swift:4 {2}capacitor\/ios {2}AppDelegate\.swift is the app's entry point; Capacitor 9's is an @main SwiftUI App \(App\.swift/mu);
    assert.match(report, /^capacitor\.config\.json:6 {2}capacitor\/config {2}android\.adjustMarginsForEdgeToEdge is gone since Capacitor 8/mu);
    // Google Play's own floor is lower than Capacitor 9's: it is named only for a value below it.
    assert.match(report, /config\.mobile\.android\.targetSdk is 35; Capacitor 9 needs 37 or higher, and Google Play takes new apps and updates only at 36 or higher\.$/mu);
    assert.match(report, /^Not required by Capacitor 9's upgrade guide, so jskit update does not wait for them \(6\):$/mu);
    assert.match(report, /^JSKIT Capacitor: 32 error\(s\), 26 of them required by Capacitor 9's upgrade guide, which jskit update waits for\. @jskit-ai\/mobile-capacitor needs Capacitor 9/mu);
    assert.match(report, /with Node\.js 24 or newer and JDK 21 or newer as JAVA_HOME:$/mu);
    // Capacitor 9's npx cap migrate takes only a Capacitor 8 app: a Capacitor 7 app moves to 8 with Capacitor 8's first. The
    // plugins JSKIT's packages call are installed once the app's own @capacitor/core is the major they peer on.
    assert.match(report, new RegExp([
      "^ {2}1\\. npm install --save-dev @capacitor/cli@\\^8\\.0\\.0 {3}\\(Capacitor 9's npx cap migrate takes only a Capacitor 8 app\\)$",
      " {2}2\\. npx cap migrate$",
      " {2}3\\. npm install --save-dev @capacitor/cli@\\^9\\.\\d+\\.\\d+$",
      " {2}4\\. npx cap migrate$",
      " {2}5\\. npm install @capacitor/browser@\\^9\\.\\d+\\.\\d+ {3}\\(the native plugins JSKIT's packages call, .*$",
      " {2}6\\. Change by hand .*$",
      " {2}7\\. npx cap sync$",
      " {2}8\\. npm run jskit:update, then npm run jskit:check, which repeats this check\\.$"
    ].join("\n"), "mu"));
    assert.match(report, /https:\/\/capacitorjs\.com\/docs\/updating\/9-0/u);

    const failure = await execFileAsync(process.execPath, [CLI_PATH, "check", "--root", root]).then(() => null, (error) => error);
    assert.equal(failure?.code, 1);
    assert.match(failure.stderr, /^android\/variables\.gradle:4 {2}capacitor\/android {2}targetSdkVersion is 35/mu);
    assert.match(failure.stderr, /^ {2}4\. npx cap migrate$/mu);
  });
});

test("jskit check names each part of a mobile app on Capacitor 8 that Capacitor 9 changes", async () => {
  await withApp(capacitorApp(8, { configPublic: CAPACITOR_8_CONFIG }), async (root) => {
    const result = await check(root);
    assert.deepEqual(findingIds(result), [
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      `config/public.js:${lineOf(CAPACITOR_8_CONFIG, "minSdk:")} capacitor/config`,
      `config/public.js:${lineOf(CAPACITOR_8_CONFIG, "targetSdk:")} capacitor/config`,
      ...[2, 3, 4, 5, 6, 8, 9, 11, 15].map((line) => `android/variables.gradle:${line} capacitor/android`),
      "android/gradle/wrapper/gradle-wrapper.properties:2 capacitor/android",
      "android/build.gradle:3 capacitor/android",
      "android/build.gradle:4 capacitor/android",
      "android/build.gradle:5 capacitor/android",
      "android/settings.gradle:2 capacitor/android",
      "android/app/build.gradle:2 capacitor/android",
      "android/app/build.gradle:7 capacitor/android",
      "android/app/build.gradle:13 capacitor/android",
      "android/gradle.properties:3 capacitor/android",
      "android/gradle.properties:4 capacitor/android",
      "android/gradle.properties:5 capacitor/android",
      `${MAIN_ACTIVITY}:5 capacitor/android`,
      "ios/App/App.xcodeproj/project.pbxproj:2 capacitor/ios",
      "ios/App/App/AppDelegate.swift:4 capacitor/ios",
      "ios/App/App/Info.plist:3 capacitor/ios",
      "ios/debug.xcconfig:1 capacitor/ios"
    ]);
    // google-services, the gradle.properties flags the guide calls deprecated, CAPACITOR_DEBUG and config.mobile.android
    // do not stop the update; Kotlin by hand, and android.builtInKotlin=false, break the build, so they do.
    assert.deepEqual(requiredIds(result), [
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      "package.json capacitor/packages",
      ...[2, 3, 4, 5, 6, 8, 9, 11, 15].map((line) => `android/variables.gradle:${line} capacitor/android`),
      "android/gradle/wrapper/gradle-wrapper.properties:2 capacitor/android",
      "android/build.gradle:3 capacitor/android",
      "android/build.gradle:5 capacitor/android",
      "android/settings.gradle:2 capacitor/android",
      "android/app/build.gradle:2 capacitor/android",
      "android/app/build.gradle:7 capacitor/android",
      "android/app/build.gradle:13 capacitor/android",
      "android/gradle.properties:5 capacitor/android",
      `${MAIN_ACTIVITY}:5 capacitor/android`,
      "ios/App/App.xcodeproj/project.pbxproj:2 capacitor/ios",
      "ios/App/App/AppDelegate.swift:4 capacitor/ios"
    ]);
    const report = formatCapacitorReport(result);
    assert.match(report, /^package\.json {2}capacitor\/packages {2}dependencies\.@capacitor\/browser is \^8\.0\.5; JSKIT's packages need Capacitor 9/mu);
    assert.match(report, /config\.mobile\.android\.minSdk is 24; Capacitor 9 needs 26 or higher\.$/mu);
    assert.match(report, /config\.mobile\.android\.targetSdk is 36; Capacitor 9 needs 37 or higher\.$/mu);
    assert.match(report, /^android\/variables\.gradle:2 {2}capacitor\/android {2}minSdkVersion is 24; Capacitor 9 needs 26 or higher\.$/mu);
    assert.match(report, /^android\/build\.gradle:5 {2}capacitor\/android {2}The Kotlin Gradle Plugin is applied by hand; AGP 9 bundles Kotlin/mu);
    assert.match(report, /^android\/app\/build\.gradle:2 {2}capacitor\/android {2}The kotlin-android plugin is applied by hand; AGP 9 bundles Kotlin/mu);
    assert.match(report, /^android\/gradle\.properties:3 {2}capacitor\/android {2}android\.defaults\.buildfeatures\.resvalues is set; AGP 9 deprecated it/mu);
    assert.match(report, /^ios\/App\/App\/Info\.plist:3 {2}capacitor\/ios {2}CAPACITOR_DEBUG is set; Capacitor 9 no longer reads it/mu);
    assert.match(report, /^android\/gradle\.properties:5 {2}capacitor\/android {2}android\.builtInKotlin=false breaks a Capacitor 9 build/mu);
    assert.match(report, /^JSKIT Capacitor: 31 error\(s\), 24 of them required by Capacitor 9's upgrade guide/mu);
  });
});

test("jskit check passes a mobile app on Capacitor 9, the foundation patterns' config.mobile.android included", async () => {
  await withApp(capacitorApp(9, { configPublic: FOUNDATION_CONFIG }), async (root) => {
    const result = await check(root);
    assert.deepEqual(findingIds(result), []);
    assert.equal(result.ok, true);
    // The whole of plain jskit check passes too, its AGENTS.md block included.
    await writeAgentsBlock({ projectRoot: root });
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, "check", "--root", root]);
    assert.match(stdout, /^JSKIT Capacitor: the app's Capacitor packages and native projects are on Capacitor 9; @jskit-ai\/mobile-capacitor needs Capacitor 9 \(@capacitor\/core \^9\.\d+\.\d+\)\.$/mu);
  });
  // Without @capacitor/browser, npx cap sync leaves out the native plugin mobile-capacitor opens sign-in with; an app with
  // no native project needs none.
  await withApp(capacitorApp(9, { configPublic: FOUNDATION_CONFIG, browser: false }), async (root) => {
    assert.deepEqual(findingIds(await check(root)), ["package.json capacitor/packages"]);
  });
  await withApp(capacitorApp(9, { configPublic: FOUNDATION_CONFIG, browser: false, native: false }), async (root) => {
    assert.deepEqual(findingIds(await check(root)), []);
  });
  // An app that turns System Bars' insets handling off needs no edge-to-edge activity, as npx cap migrate skips it.
  const disabled = capacitorApp(9, { configPublic: FOUNDATION_CONFIG, capacitorConfig: { plugins: { SystemBars: { insetsHandling: "disable" } } } });
  disabled[MAIN_ACTIVITY] = "package com.example.fieldnotes;\n\npublic class MainActivity extends BridgeActivity {}\n";
  await withApp(disabled, async (root) => {
    assert.deepEqual(findingIds(await check(root)), []);
  });
  // A native project at a path the JSON config names is the one read.
  const moved = Object.fromEntries(Object.entries(capacitorApp(8)).map(([file, content]) => [file.replace(/^android\//u, "native/android/"), content]));
  moved["capacitor.config.json"] = `${JSON.stringify({ appId: "com.example.fieldnotes", webDir: "dist", android: { path: "native/android" } })}\n`;
  await withApp(moved, async (root) => {
    assert.ok(findingIds(await check(root)).includes("native/android/variables.gradle:4 capacitor/android"));
  });
});

test("an app none of whose JSKIT packages needs Capacitor keeps its own Capacitor, and jskit check says nothing of it", async () => {
  const files = capacitorApp(7, { configPublic: CAPACITOR_7_CONFIG });
  const manifest = JSON.parse(files["package.json"]);
  delete manifest.dependencies[MOBILE];
  files["package.json"] = `${JSON.stringify(manifest, null, 2)}\n`;
  await withApp(files, async (root) => {
    const result = await check(root);
    assert.deepEqual(result, { ok: true, applies: false, findings: [] });
    assert.equal(formatCapacitorReport(result), "");
  });
});

test("jskit update refuses a mobile app on Capacitor 7 or 8 before changing anything, naming each finding and npx cap migrate", async () => {
  for (const [major, configPublic] of [[7, CAPACITOR_7_CONFIG], [8, CAPACITOR_8_CONFIG]]) {
    await withApp(capacitorApp(major, { configPublic }), async (root) => {
      const before = await Promise.all(["package.json", "package-lock.json"].map((file) => readFile(path.join(root, file), "utf8")));
      let installed = false;
      await assert.rejects(
        updateProject({ projectRoot: root, catalog: BUNDLED_CATALOG, async installProject() { installed = true; } }),
        (error) => {
          assert.match(error.message, /^Cannot update while the application is not on Capacitor 9, which @jskit-ai\/mobile-capacitor needs \(@capacitor\/core \^9\.\d+\.\d+\); nothing was changed:$/mu);
          assert.match(error.message, new RegExp(`^- android/variables\\.gradle:3 {2}capacitor/android {2}compileSdkVersion is ${major === 7 ? 35 : 36}; Capacitor 9 needs 37 or higher\\.$`, "mu"));
          assert.match(error.message, new RegExp(`^- package\\.json {2}capacitor/packages {2}devDependencies\\.@capacitor/cli is \\^${major}\\.`, "mu"));
          // From Capacitor 8 one migration; from 7, Capacitor 8's first.
          const cli9 = major === 8 ? 1 : 3;
          assert.match(error.message, new RegExp(`^ {2}${cli9}\\. npm install --save-dev @capacitor/cli@\\^9\\.\\d+\\.\\d+$`, "mu"));
          assert.match(error.message, new RegExp(`^ {2}${cli9 + 1}\\. npx cap migrate$`, "mu"));
          assert.match(error.message, new RegExp(`^ {2}${cli9 + 2}\\. npm install @capacitor/browser@\\^9\\.`, "mu"));
          // Only what the guide requires stops the update; jskit check names the rest.
          const listed = error.message.split("\n").filter((line) => line.startsWith("- "));
          assert.equal(listed.length, major === 7 ? 26 : 24);
          assert.doesNotMatch(listed.join("\n"), /google-services|configChanges|Info\.plist|config\/public\.js|is not a dependency of the app/u);
          assert.match(error.message, new RegExp(`^jskit check also names ${major === 7 ? 4 : 7} item\\(s\\) that do not stop the update\\.$`, "mu"));
          if (major === 7) assert.match(error.message, /^ {2}1\. npm install --save-dev @capacitor\/cli@\^8\.0\.0 /mu);
          else assert.doesNotMatch(error.message, /@capacitor\/cli@\^8/u);
          return true;
        }
      );
      assert.equal(installed, false);
      assert.deepEqual(await Promise.all(["package.json", "package-lock.json"].map((file) => readFile(path.join(root, file), "utf8"))), before);
    });
  }
});

test("an app in the state the printed steps leave it updates, and then passes jskit check", async () => {
  // After npx cap migrate, the plugin install and cap sync: the app's own packages and native projects are on Capacitor
  // 9, while the JSKIT it has installed still nests the Capacitor 8 core and browser its mobile-capacitor needed.
  const files = capacitorApp(9, {
    configPublic: FOUNDATION_CONFIG,
    coreCopies: [
      [`node_modules/${MOBILE}/node_modules/@capacitor/core`, "8.6.3"],
      [`node_modules/${MOBILE}/node_modules/@capacitor/browser`, "8.0.5"]
    ]
  });
  await withApp(files, async (root) => {
    const before = await check(root, RELEASE_CATALOG);
    assert.deepEqual(findingIds(before), ["package-lock.json capacitor/packages"]);
    assert.deepEqual(requiredIds(before), []);
    let installed = false;
    await updateProject({
      projectRoot: root,
      catalog: RELEASE_CATALOG,
      async installProject() {
        installed = true;
        const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
        assert.equal(manifest.dependencies[MOBILE], RELEASE_CATALOG.release.packages[MOBILE]);
        // npm install with the release's mobile-capacitor, which needs Capacitor 9: one core, the app's.
        const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
        const packages = Object.fromEntries(Object.entries(lock.packages).filter(([packagePath]) => !packagePath.startsWith(`node_modules/${MOBILE}`)));
        packages[""] = { name: "field-notes", dependencies: manifest.dependencies, devDependencies: manifest.devDependencies };
        packages[`node_modules/${MOBILE}`] = { version: RELEASE_CATALOG.release.packages[MOBILE] };
        packages["node_modules/@jskit-ai/jskit-catalog"] = { version: RELEASE_CATALOG.release.packages["@jskit-ai/jskit-catalog"] };
        await writeFile(path.join(root, "package-lock.json"), `${JSON.stringify({ ...lock, packages }, null, 2)}\n`);
        return { async commit() {}, async rollback() {} };
      }
    });
    assert.equal(installed, true);
    const after = await check(root, RELEASE_CATALOG);
    assert.deepEqual(findingIds(after), []);
  });
});

test("only what Capacitor 9's upgrade guide requires stops the update; jskit check names the rest", async () => {
  const files = capacitorApp(9, { configPublic: CAPACITOR_8_CONFIG });
  files["android/build.gradle"] = files["android/build.gradle"].replace("google-services:4.5.0", "google-services:4.4.4");
  files["android/app/src/main/AndroidManifest.xml"] = files["android/app/src/main/AndroidManifest.xml"].replace("|density\"", "\"");
  files["android/variables.gradle"] = files["android/variables.gradle"].replace("}", "    androidxBrowserVersion = '1.9.0'\n}");
  files["android/gradle.properties"] += "android.newDsl=false\n";
  files["ios/App/App/Info.plist"] = "<plist>\n<dict>\n\t<key>CAPACITOR_DEBUG</key>\n</dict>\n</plist>\n";
  await withApp(files, async (root) => {
    const result = await check(root);
    assert.deepEqual(findingIds(result), [
      `config/public.js:${lineOf(CAPACITOR_8_CONFIG, "minSdk:")} capacitor/config`,
      `config/public.js:${lineOf(CAPACITOR_8_CONFIG, "targetSdk:")} capacitor/config`,
      "android/variables.gradle:16 capacitor/android",
      "android/build.gradle:4 capacitor/android",
      "android/gradle.properties:3 capacitor/android",
      "android/app/src/main/AndroidManifest.xml:4 capacitor/android",
      "ios/App/App/Info.plist:3 capacitor/ios"
    ]);
    assert.deepEqual(requiredIds(result), []);
    let installed = false;
    await updateProject({
      projectRoot: root,
      catalog: BUNDLED_CATALOG,
      install: false,
      async installProject() { installed = true; }
    });
    assert.equal(installed, false);
  });
});

test("density is Capacitor's bridge activity's alone, and the SwiftUI entry point is found by what it declares", async () => {
  // The other activity of every fixture (com.facebook.FacebookActivity) has no density, and no finding names it.
  await withApp(capacitorApp(9, { configPublic: FOUNDATION_CONFIG }), async (root) => {
    assert.deepEqual(findingIds(await check(root)), []);
  });
  // A Kotlin bridge activity, with the SwiftUI App in a file of another name.
  const files = capacitorApp(9, { configPublic: FOUNDATION_CONFIG });
  delete files[MAIN_ACTIVITY];
  delete files["ios/App/App/App.swift"];
  files["android/app/src/main/java/com/example/fieldnotes/MainActivity.kt"] =
    "package com.example.fieldnotes\n\nclass MainActivity : BridgeActivity() {\n}\n";
  files["ios/App/App/FieldNotesApp.swift"] = "import SwiftUI\n\n@main\nstruct FieldNotesApp: App {\n}\n";
  files["android/app/src/main/AndroidManifest.xml"] = files["android/app/src/main/AndroidManifest.xml"].replace("|density\"", "\"");
  await withApp(files, async (root) => {
    assert.deepEqual(findingIds(await check(root)), [
      "android/app/src/main/AndroidManifest.xml:4 capacitor/android",
      "android/app/src/main/java/com/example/fieldnotes/MainActivity.kt:3 capacitor/android"
    ]);
  });
  // A file named App.swift that declares no SwiftUI App is not the entry point.
  const named = capacitorApp(9, { configPublic: FOUNDATION_CONFIG });
  named["ios/App/App/App.swift"] = "import UIKit\n\nenum App {}\n";
  await withApp(named, async (root) => {
    assert.deepEqual(requiredIds(await check(root)), ["ios/App/App/AppDelegate.swift capacitor/ios"]);
  });
});

test("the mobile guide and pattern install Capacitor 9 packages by range, with the Node.js and JDK it needs", async () => {
  const documents = [
    "packages/agent-docs/site/guide/app-extras/mobile-capacitor.md",
    "packages/mobile-capacitor/patterns/android-application/PATTERN.md"
  ];
  for (const document of documents) {
    const text = await readFile(path.join(REPOSITORY, document), "utf8");
    const install = /npm install[^`]*?(?=\n```)/u.exec(text)?.[0] || "";
    const packages = [...install.matchAll(/@capacitor\/[\w-]+(@\S+)?/gu)];
    assert.ok(packages.length >= 4, `${document} installs Capacitor's packages`);
    // npx cap sync builds only the plugins the app lists, so the app installs the one mobile-capacitor calls.
    assert.match(install, /@capacitor\/browser@/u, `${document} installs @capacitor/browser`);
    for (const [spec, version] of packages) {
      assert.match(version || "", /^@\^9\.\d+\.\d+$/u, `${document}: ${spec}`);
    }
    assert.match(text, /JDK 21/u, `${document} names the JDK Capacitor 9 needs`);
    assert.match(text, /Node\.js 24/u, `${document} names the Node.js Capacitor 9's CLI needs`);
  }
});

test("the iOS pattern installs Capacitor 9 by range and keeps Capacitor 9's SwiftUI entry", async () => {
  const pattern = "packages/mobile-capacitor/patterns/ios-application";
  const text = await readFile(path.join(REPOSITORY, pattern, "PATTERN.md"), "utf8");
  const install = /npm install[^`]*?(?=\n```)/u.exec(text)?.[0] || "";
  const packages = [...install.matchAll(/@capacitor\/[\w-]+(@\S+)?/gu)];
  assert.ok(packages.length >= 4, "the iOS pattern installs Capacitor's packages");
  assert.match(install, /@capacitor\/browser@/u, "the iOS pattern installs @capacitor/browser");
  for (const [spec, version] of packages) {
    assert.match(version || "", /^@\^9\.\d+\.\d+$/u, `the iOS pattern: ${spec}`);
  }
  assert.match(text, /Node\.js 24/u, "the iOS pattern names the Node.js Capacitor 9's CLI needs");
  const entry = await readFile(path.join(REPOSITORY, pattern, "example/ios/App/App/App.swift"), "utf8");
  assert.match(entry, CAPACITOR_REQUIREMENTS[9].ios.swiftUiEntry, "the example keeps Capacitor 9's @main SwiftUI App");
  const example = JSON.parse(await readFile(path.join(REPOSITORY, pattern, "example/package.json"), "utf8"));
  for (const [name, range] of Object.entries({ ...example.dependencies, ...example.devDependencies })) {
    if (name.startsWith("@capacitor/")) assert.match(range, /^\^9\.\d+\.\d+$/u, `the example's ${name}`);
  }
});

test("jskit check names a device plugin outside the line JSKIT's native interfaces support, as a recommendation", async () => {
  const withPlugins = (plugins) => {
    const files = capacitorApp(9, { configPublic: FOUNDATION_CONFIG });
    const manifest = JSON.parse(files["package.json"]);
    Object.assign(manifest.dependencies, plugins);
    files["package.json"] = `${JSON.stringify(manifest, null, 2)}\n`;
    return files;
  };
  await withApp(withPlugins({ "@capgo/capacitor-native-biometric": "^8.9.3", "@capgo/capacitor-live-activities": "^2.0.0" }), async (root) => {
    const result = await check(root);
    assert.deepEqual(findingIds(result), ["package.json capacitor/plugins"]);
    assert.equal(result.findings[0].required, false, "a plugin line is a recommendation, not an update blocker");
    assert.match(result.findings[0].message, /@capgo\/capacitor-native-biometric is \^8\.9\.3.*\^9/u);
  });
  await withApp(withPlugins({ "@capgo/capacitor-native-biometric": "^9.0.0", "@capawesome/capacitor-app-update": "^8.1.1" }), async (root) => {
    assert.deepEqual(findingIds(await check(root)), []);
  });
});
