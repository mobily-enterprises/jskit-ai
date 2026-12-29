# Changelog

## Unreleased

## 0.2.107 - 2026-12-29

- Below the bundle floor, when the server answers that no bundle runs on this native version, the live update runtime calls `onNativeUpdateRequired` once; it called it a second time after its check had already called it, so "please update" was signalled twice.
- The `mobile/ios-live-activity` pattern's `example/src/deliveryActivity.js`: `startDeliveryActivity(mobile, mobileRuntime, http, delivery)` sends the activity's push token when ActivityKit has given one, and again from `mobileRuntime.onResume` whenever it changes, and answers `{ id, stop }` instead of the id; it sent the token only right after start, so a token ActivityKit gave later, or a changed one, never reached the server.
- The `mobile/android-application` pattern's `example/src/placement.js` places the "Updating…" screen (`mobile.updating`, `mobile.web.updating`, order 1001) beside "please update", as the iOS example and the package's declared placements do; an Android app built from it showed nothing while its screens updated below the bundle floor.
- `mobile.appShortcuts` keeps the dynamic shortcuts' paths in the page's `localStorage` (key `jskit.mobile.appShortcuts.paths`), so a shortcut tapped while the app was closed opens its path; the paths lived only in the page that called `set()`, and a tap that started the app opened nothing.
- Below the bundle floor (`APP_MIN_BUNDLE_VERSION`) a phone still reaches the devices' live-update routes (`GET /api/mobile/bundles/current`, `GET /api/mobile/bundles/:id/download`, `POST /api/mobile/bundles/report`), so "Updating…" can fetch the bundle that lifts it above the floor; they were answered 426 like every other request, and the update never finished. The native floor still refuses them.

## 0.2.106 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.106. Those releases did not date their entries, so they are not split by version.

- Code that takes a clock (`now`, `clock`) reads `Date.now()` at each call by default instead of keeping the function it found when it was made, so node:test's mock timers, which replace `Date` later, reach objects made before the mock.
- `mobile.liveActivities.end(id, data, { dismissal, dismissAt })`: `dismissal: "immediate"` removes the Lock Screen card at once (at sign-out, say), `"default"` leaves it to iOS, and `dismissAt` keeps it until a time; any other dismissal is refused.
- `mobile.liveActivities.list()` answers every Live Activity the app has running, with its `id`, `state`, `startedAt`, `data` and `pushToken` ("" until it has one), so after the page reloads (an app restart, a live update) an app finds the ones it started and ends the stale ones; `pushTokens()` listed only those with a token.
- The `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` handlers return the reply they send, so Fastify no longer reports `FST_ERR_REP_ALREADY_SENT`, which the kernel logged as a warning on every request.
- Below the bundle floor, a phone that can't reach the server or fetch the bundle stays on "Updating…", which says so and offers Try again (`liveUpdates.updateFailed`), instead of showing "please update" from a store that has nothing newer for it. "Updating…" has an icon tile as "Update to keep going" has, and both screens show a failure as a tonal error banner with its icon.
- Live updates, self-hosted (`@jskit-ai/mobile-live-updates-core` on the server). `mobile.liveUpdate` wraps `@capawesome/capacitor-live-update` (^8.10.0, an optional peer), and `mobile.liveUpdates` runs it. On launch and resume the app asks which bundle to run, checks the offered manifest's signature against `config.mobile.liveUpdate.publicKey`, downloads the bundle in the background and sets it as the next one. The next cold launch starts it, or a resume after `config.mobile.liveUpdate.resumeAfterMinutes` (15) away, never while a form holds unsaved edits. Once the router's first navigation is done it calls `ready()` and reports a bundle applied or rolled back. `@jskit-ai/mobile-capacitor/shared/bundleManifest` defines the signed manifest (`readBundleManifest`, `canonicalManifest`, `verifyBundleSignature`, `versionKey`, `compareVersions`). The server's floor also reads `x-jskit-bundle-version` against `APP_MIN_BUNDLE_VERSION`, answering 426 `mobile_bundle_update_required`; every 426 names the update it asks for in `x-jskit-update-required`. On a bundle 426 the app updates at once behind the new `mobile.web.updating` screen, placed in `shell.status`. The iOS and Android application patterns' `capacitor.config.json` carry the plugin's settings (`autoUpdateStrategy: "none"`, `readyTimeout: 10000`).
- A web page no longer loads Capacitor's runtime (`@capacitor/core`) for the native interfaces: the client provider loads it at setup only inside a native app, which its shell marks with the global `Capacitor.isNativePlatform()`, and a web page gets a web bridge (no native plugin, and a file path is its own URL). The provider's setup is now asynchronous.
- The manifest names what the providers do: `jskit.capabilities.provides` lists `client.mobile`, `client.mobile-runtime` and `client.mobile-share-in` instead of `mobile.capacitor`, which none provides and none requires, and `jskit.capabilities.requires` lists `runtime.config`, `runtime.env` and `runtime.fastify`, which the server provider requires. It drifted: an app's server, whose start-up compares the manifest with the package's server providers (now it has one), stopped on it.
- The phone's extras: `mobile.sharedStore` (over `capacitor-widget-bridge` ^9.0.0: JSON values of at most 64 KB in an App Group or SharedPreferences, reloading the widgets), `mobile.liveActivities` (over `@capgo/capacitor-live-activities` ^2.0.0) and `mobile.appShortcuts` (over `@capawesome/capacitor-app-shortcuts` ^8.0.3; a tapped shortcut opens its app path), each an optional peer; and four patterns: `mobile/ios-widget`, `mobile/ios-live-activity`, `mobile/ios-app-intents` and `mobile/android-app-actions`.
- Universal Links and App Links: the server serves `/.well-known/apple-app-site-association` (from `APP_IOS_TEAM_ID` and `config.mobile.ios.bundleId`) and `/.well-known/assetlinks.json` (from `config.mobile.android.packageName` and `APP_ANDROID_CERT_SHA256`), as JSON with no redirect, 404 while unconfigured. A web link to a path the app has no route for opens in the system browser.
- `mobile.fileUrl(path)` (a native file path as a URL the page reads) and `mobile.shareIn` over `@capgo/capacitor-share-target` (^9.0.0, an optional peer); the runtime provider's share inbox (`client.mobile-share-in`: `takeShared()`, `onShare()`) keeps a share and opens `config.mobile.shareIn.path`. A new `mobile/ios-share-extension` pattern, and `SEND` intent filters in the Android pattern.
- Runs on Capacitor 9: depends on `@capacitor/core` ^9.0.0 (was ^8.5.3) and `@capacitor/browser` ^9.0.2 (was ^8.0.5), the newest of each. The JavaScript APIs it uses (`Browser.open`, `Browser.close` and the global App bridge) are unchanged in Capacitor 9.
- The `mobile/android-application` pattern installs `@capacitor/android@^9.0.0 @capacitor/app@^9.0.2 @capacitor/browser@^9.0.2 @capacitor/cli@^9.0.0` by range, `@capacitor/browser` included: the package opens sign-in with it, and `npx cap sync` builds only the native plugins the app's own `package.json` lists, so an Android app made from the pattern had no native Browser plugin. It names what Capacitor 9 needs (Node.js 24 for its CLI, JDK 21, the Android SDK Platform 37), what `npx cap add android` writes (`compileSdkVersion` and `targetSdkVersion` 37, `minSdkVersion` 26, Gradle 9.8.2, the Android Gradle Plugin 9.4.1 with Kotlin built in, an edge-to-edge `MainActivity`, R8 on release builds), `npx cap run android --url` for live reload, builds the web before `npx cap add`, and runs `npx cap doctor android` and `npm run jskit:check` in its verification.

### Upgrading

- An app made on Capacitor 7 or 8 (its `@capacitor/*` packages at ^7 or ^8, or an `android/` or `ios/` that Capacitor 7 or 8 wrote) moves with Capacitor's own migration before `npm run jskit:update`, which refuses it until then: from Capacitor 8, `npm install --save-dev @capacitor/cli@^9.0.0`, `npx cap migrate`, `npm install @capacitor/browser@^9.0.2`, what the migration reports it could not do by hand, `npx cap sync`, then `npm run jskit:update`; from Capacitor 7, whose app Capacitor 9's `npx cap migrate` refuses, `npm install --save-dev @capacitor/cli@^8.0.0` and `npx cap migrate` first ([Upgrade JSKIT](https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/upgrading-jskit#capacitor-9)). Capacitor 9's CLI needs Node.js 24 or newer.
- Capacitor 9's System Bars handles insets natively by default (`insetsHandling: 'native'`) and no longer sets the `--safe-area-inset-*` CSS variables; app CSS that read them reads `env(safe-area-inset-*)`, as JSKIT's screens do.

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".

### New message keys (12)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.mobile.apiRequest.apiBaseUrlInvalid`
- `jskit.mobile.apiRequest.apiBaseUrlProtocol`
- `jskit.mobile.apiRequest.apiBaseUrlRequired`
- `jskit.mobile.apiRequest.apiBaseUrlRequiredForRequests`
- `jskit.mobile.apiRequest.urlProtocol`
- `jskit.mobile.apiRequest.urlRequired`
- `jskit.mobile.apiRequest.requestUrlProtocol`
- `jskit.mobile.apiRequest.requestUrlRequired`
- `jskit.mobile.oauth.apiBaseUrlRequired`
- `jskit.mobile.oauth.browserUnavailable`
- `jskit.mobile.oauth.urlProtocol`
- `jskit.mobile.oauth.urlRequired`

</details>
