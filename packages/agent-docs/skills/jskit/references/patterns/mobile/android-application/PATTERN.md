---
id: mobile/android-application
title: Capacitor Android application
summary: Wrap a JSKIT web application in a Capacitor Android shell using native Capacitor and Android commands.
keywords: android, capacitor, device, mobile, native, shell, webview
requires: @jskit-ai/mobile-capacitor, @capacitor/android, @capacitor/app, @capacitor/browser, @capacitor/cli
---

# Capacitor Android application

## Use when

Use this pattern when the same JSKIT application should run inside a Capacitor
Android shell and the product accepts a WebView-based native application.

## Do not use when

Do not use this pattern for a browser-only app, for a native UI product, or when
the target platform is not supported by the selected Capacitor packages.

## Product decisions

Choose the stable application id, display name, built web directory, callback
URLs, development server policy, and native permissions before creating the
Android project.

## Framework APIs

The package runs on Capacitor 8, and every Capacitor package of the app is on
that major. Install them by range, since npm's `latest` Capacitor is a newer
major:

```bash
npm install @jskit-ai/mobile-capacitor \
  @capacitor/android@^8.6.3 @capacitor/app@^8.1.2 @capacitor/browser@^8.0.5 \
  @capacitor/cli@^8.6.3
```

`@capacitor/browser` is a dependency of `@jskit-ai/mobile-capacitor`, which
opens sign-in with it, but `npx cap sync` builds only the native plugins the
app's own `package.json` lists, so the app installs it too.

Capacitor 8 builds Android with JDK 21 (as `JAVA_HOME`) and the Android SDK
Platform 36. Adapt `example/capacitor.config.json` into valid JSON, then use
Capacitor directly:

```text
npm run build
npx cap add android
npx cap sync android
npx cap doctor android
npx cap run android
```

`npx cap add android` writes Capacitor 8's project: `compileSdkVersion` and
`targetSdkVersion` 36 (Google Play's floor for new apps and updates) and
`minSdkVersion` 24 in `android/variables.gradle`, Gradle 8.14.3 and the Android
Gradle Plugin 8.13.0. An `android/` that Capacitor 7 wrote moves with
`npx cap migrate` first: `npm run jskit:check` names what is left
(`capacitor/*`), and `npm run jskit:update` refuses until then.

Use `adb devices`, `adb reverse`, Android Studio, and Gradle directly for device
selection, tunnelling, diagnostics, and release builds. JSKIT does not wrap
those tools in another command language.

## Example files

`example/capacitor.config.json` shows the small Capacitor configuration shape.
Replace its obvious values directly; it is not an interpolation template.

## Variation points

Change application id/name, build directory, development server, callback URLs,
plugins, native permissions, and platform-specific release configuration.

## Invariants

- `webDir` is the actual output of the application's production build.
- Development origins are explicit and never leak into release configuration.
- Browser navigation that leaves the app uses the package's public mobile
  routing capability.
- Native projects and signing configuration are ordinary app-owned source.
- Every `@capacitor/*` package of the app is on Capacitor 8, with one
  `@capacitor/core`.

## Verification

Build the web application, sync Android, run `npx cap doctor android` and
`npm run jskit:check`, launch on an explicit device, test callback routing and
external links, then build the native release variant.

## Avoid

- hidden device selection
- checking secrets or signing keys into source
- a JSKIT-specific wrapper around Capacitor, adb, or Gradle
- generated-operation receipts
