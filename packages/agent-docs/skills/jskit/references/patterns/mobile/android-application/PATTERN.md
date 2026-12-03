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

The package runs on Capacitor 9, and every Capacitor package of the app is on
that major. Install them by range, so that a later Capacitor major never joins
them unasked:

```bash
npm install @jskit-ai/mobile-capacitor \
  @capacitor/android@^9.0.0 @capacitor/app@^9.0.2 @capacitor/browser@^9.0.2 \
  @capacitor/cli@^9.0.0
```

`@capacitor/browser` is a dependency of `@jskit-ai/mobile-capacitor`, which
opens sign-in with it, but `npx cap sync` builds only the native plugins the
app's own `package.json` lists, so the app installs it too.

Capacitor 9's CLI needs Node.js 24 or newer, and it builds Android with JDK 21
(as `JAVA_HOME`) and the Android SDK Platform 37. Adapt
`example/capacitor.config.json` into valid JSON, then use Capacitor directly:

```text
npm run build
npx cap add android
npx cap sync android
npx cap doctor android
npx cap run android
```

`npx cap add android` writes Capacitor 9's project: `compileSdkVersion` and
`targetSdkVersion` 37 (above Google Play's floor of 36 for new apps and
updates) and `minSdkVersion` 26 in `android/variables.gradle`, Gradle 9.8.2,
the Android Gradle Plugin 9.4.1 (which bundles Kotlin), an edge-to-edge
`MainActivity` and R8 on release builds. Live reload is
`npx cap run android --url <dev server URL>`. An `android/` that Capacitor 7 or
8 wrote moves with `npx cap migrate` first: `npm run jskit:check` names what is
left (`capacitor/*`), and `npm run jskit:update` refuses until then.

### Building the screens for the app

`npm run build` stays the web build. The app's bundled screens come from
`jskit build --mobile`, which runs Vite with a relative base and the `mobile`
mode (`import.meta.env.MODE`) into `capacitor.config.json`'s `webDir`, calling
the server at `config.mobile.apiBaseUrl`. It fails when a service worker lands
in the output. Then `npx cap sync` copies the screens into the native project.

### Device plugins through JSKIT

JSKIT reaches each device plugin through Capacitor's bridge and its own
interface, so the app installs a plugin and never imports it: `jskit check`
recommends moving a plugin that is outside the line JSKIT supports
(`capacitor/plugins`). The `mobile` capability's `appShell` covers the app's
lifecycle, the back button, the keyboard, haptics, the share sheet, the splash
screen and the system bars; install `@capacitor/keyboard`, `@capacitor/haptics`,
`@capacitor/share` and `@capacitor/splash-screen` (^9) for the parts the app
uses. With `@capacitor/splash-screen`, set `launchAutoHide` to `false`: JSKIT
hides the splash once the first screen's route is in place.

### Please update

Each request from the app carries its version (`config.mobile.ios.version` or
`config.mobile.android.versionName`) and platform. The server's
`APP_MIN_VERSION_IOS` and `APP_MIN_VERSION_ANDROID` set the oldest version it
serves; an older app is answered 426 and shows a full-screen "please update"
screen, which the app places with `example/src/placement.js`. Its button
opens Google Play's in-app update or the store page through
`@capawesome/capacitor-app-update` (^8.1.1), or, without it, the store page
through `@capacitor/app-launcher` (^9.0.2). On iOS it needs
`config.mobile.ios.appStoreId`, the app's numeric App Store id.

Release builds sign with the upload key the build service keeps in its
secrets, by name: the keystore file, its password, the key alias and the key's
password. `android/app/build.gradle` reads them from the environment in a
`signingConfigs.release` block, and `./gradlew bundleRelease` writes the
`.aab` Google Play takes. The keystore is never committed.

Use `adb devices`, `adb reverse`, Android Studio, and Gradle directly for device
selection, tunnelling, diagnostics, and release builds. JSKIT does not wrap
those tools in another command language.

## Example files

`example/capacitor.config.json` shows the small Capacitor configuration shape.
`example/android/app/src/main/AndroidManifest.xml` is Capacitor 9's file with
an App Links intent filter (`autoVerify`, each domain in
`config.mobile.auth.appLinkDomains`) and the custom scheme
(`config.mobile.auth.customScheme`) added, so sign-in callbacks and links open
the app. `example/src/placement.js` places the "please update" and "Updating…"
screens. Replace their obvious values directly; they are not interpolation
templates.

`CapacitorHttp` is off in the example, as on iOS, so the app's requests leave
from the WebView as the web's do: the token header, and CORS from the server's
allowed app origins. With it on, `fetch` and `XMLHttpRequest` would go through
native HTTP while `EventSource` and `WebSocket` stay in the WebView. The
`LiveUpdate` block is the live update plugin's settings
([Live updates](/guide/app-extras/mobile-live-updates)).

## Variation points

Change application id/name, build directory, development server, callback URLs,
plugins, native permissions, and platform-specific release configuration.

## Invariants

- `webDir` is the actual output of the application's production build.
- Development origins are explicit and never leak into release configuration.
- Browser navigation that leaves the app uses the package's public mobile
  routing capability.
- Native projects and signing configuration are ordinary app-owned source.
- Every `@capacitor/*` package of the app is on Capacitor 9, with one
  `@capacitor/core`.

## Verification

Build the web application, sync Android, run `npx cap doctor android` and
`npm run jskit:check`, launch on an explicit device, test callback routing and
external links, then build the native release variant.

## Avoid

- hidden device selection
- checking secrets, keystores or signing keys into source
- a JSKIT-specific wrapper around Capacitor, adb, or Gradle
- generated-operation receipts
