# Changelog

## Unreleased

- Depends on `@capacitor/core` ^8.6.3 (was ^8.5.3), the newest Capacitor 8; `@capacitor/browser` stays ^8.0.5, its newest 8.x. Capacitor 9 is not supported.
- The `mobile/android-application` pattern installs `@capacitor/android@^8.6.3 @capacitor/app@^8.1.2 @capacitor/browser@^8.0.5 @capacitor/cli@^8.6.3` by range, `@capacitor/browser` included: the package opens sign-in with it, and `npx cap sync` builds only the native plugins the app's own `package.json` lists, so an Android app made from the guide had no native Browser plugin. It said to install the packages "normally", and npm's `latest` Capacitor is now 9.0.0, so an unversioned install put Capacitor 9's Android project and CLI beside this package's Capacitor 8 core. It names what Capacitor 8 builds with (JDK 21, the Android SDK Platform 36), what `npx cap add android` writes (`compileSdkVersion` and `targetSdkVersion` 36, Google Play's floor for new apps and updates, `minSdkVersion` 24, Gradle 8.14.3, the Android Gradle Plugin 8.13.0), and `npx cap doctor android` and `npm run jskit:check` in its verification.

### Upgrading

- An app made on Capacitor 7 (its `@capacitor/*` packages at ^7, or an `android/` or `ios/` that Capacitor 7 wrote) moves with Capacitor's own migration before `npm run jskit:update`, which refuses it until then: `npm install --save-dev @capacitor/cli@latest-8`, `npx cap migrate`, what it reports it could not do by hand, `npx cap sync`, then `npm run jskit:update` ([Upgrade JSKIT](https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/upgrading-jskit#capacitor-8)).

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
