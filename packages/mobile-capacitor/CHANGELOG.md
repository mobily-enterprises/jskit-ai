# Changelog

## Unreleased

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
