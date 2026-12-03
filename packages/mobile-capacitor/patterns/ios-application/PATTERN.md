---
id: mobile/ios-application
title: Capacitor iOS application
summary: Wrap a JSKIT web application in a Capacitor iOS shell using native Capacitor and Xcode commands.
keywords: apple, capacitor, device, ios, iphone, mobile, native, shell, webview
requires: @jskit-ai/mobile-capacitor, @capacitor/ios, @capacitor/app, @capacitor/browser, @capacitor/cli
---

# Capacitor iOS application

## Use when

Use this pattern when the same JSKIT application should run inside a Capacitor
iOS shell, with its web screens bundled in the app, and the product accepts a
WebView-based native application.

## Do not use when

Do not use this pattern for a browser-only app, for a native UI product, or when
the target platform is not supported by the selected Capacitor packages.

## Product decisions

Choose the stable bundle id, display name, built web directory, the custom URL
scheme and the Universal Link domains for sign-in callbacks, the development
server policy, and the capabilities the app asks for (notifications,
associated domains) before creating the iOS project.

## Framework APIs

The package runs on Capacitor 9, and every Capacitor package of the app is on
that major. Install them by range, so that a later Capacitor major never joins
them unasked:

```bash
npm install @jskit-ai/mobile-capacitor \
  @capacitor/ios@^9.0.0 @capacitor/app@^9.0.2 @capacitor/browser@^9.0.2 \
  @capacitor/cli@^9.0.0
```

`@capacitor/browser` is a dependency of `@jskit-ai/mobile-capacitor`, which
opens sign-in with it, but `npx cap sync` builds only the native plugins the
app's own `package.json` lists, so the app installs it too.

Capacitor 9's CLI needs Node.js 24 or newer. Building and running the iOS app
needs a Mac with the Xcode that
[Capacitor 9's update guide](https://capacitorjs.com/docs/updating/9-0) names.
`npx cap add ios` itself runs anywhere, so the project can be made and committed
before a Mac is involved. Adapt `example/capacitor.config.json` into valid
JSON, then use Capacitor directly:

```text
npm run build
npx cap add ios
npx cap sync ios
npx cap doctor ios
npx cap open ios
```

`npx cap add ios` writes Capacitor 9's project: deployment target iOS 16.0, the
Swift Package Manager (`ios/App/CapApp-SPM/Package.swift`, no CocoaPods), and
the SwiftUI entry point Capacitor 9 requires, `ios/App/App/App.swift`, whose
`@main` `App` hands opened URLs and Universal Links to Capacitor. Keep that file
as Capacitor wrote it: `npm run jskit:check` names an app target without a
SwiftUI `@main` entry. Live reload is `npx cap run ios --url <dev server URL>`.

Add to the project what the example shows:

- `ios/App/App/Info.plist`: `CFBundleURLTypes` with the app's custom scheme
  (`config.mobile.auth.customScheme`), so sign-in callbacks can return to the
  app.
- `ios/App/App/App.entitlements`: Associated Domains
  (`applinks:` each domain in `config.mobile.auth.appLinkDomains`) for
  Universal Links, and `aps-environment` when the app receives notifications.
  Turn on the same capabilities for the App ID in the Apple Developer account.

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

Release builds run on a Mac, a cloud Mac build service's included. Archive and
export with Xcode's own commands:

```text
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Release \
  -archivePath build/App.xcarchive archive
xcodebuild -exportArchive -archivePath build/App.xcarchive \
  -exportOptionsPlist ExportOptions.plist -exportPath build/export
```

The build reads its signing material from the build service's secrets, by
name: the distribution certificate (`.p12`) and its password, the provisioning
profile, and an App Store Connect API key (issuer id, key id and its `.p8`) for
uploading. None of them is ever committed. JSKIT does not wrap Capacitor,
Xcode or `xcodebuild` in another command language.

## Example files

`example/capacitor.config.json` and `example/package.json` show the small
Capacitor configuration and the packages. `example/ios/App/App/App.swift` is
Capacitor 9's own entry point, unchanged. `example/ios/App/App/Info.plist` is
Capacitor 9's file with the custom scheme added, and
`example/ios/App/App/App.entitlements` adds Associated Domains and
notifications. `example/src/placement.js` places the "please update" screen. Replace their obvious values (`com.example.app`, `exampleapp`,
`app.example.com`) directly; they are not interpolation templates.

`CapacitorHttp` is off in the example, so the app's requests leave from the
WebView as the web's do. Whether it stays off is settled by the mobile
prototype on real phones. The `LiveUpdate` block is the live update plugin's
settings ([Live updates](/guide/app-extras/mobile-live-updates)), and
`example/src/placement.js` also places the "Updating…" screen.

## Variation points

Change bundle id and name, build directory, development server, custom scheme,
Universal Link domains, plugins, capabilities and entitlements, and the release
signing the build service holds.

## Invariants

- `webDir` is the actual output of the application's production build; the
  release app never loads its screens from `server.url`.
- Development origins are explicit and never leak into release configuration.
- Browser navigation that leaves the app uses the package's public mobile
  routing capability.
- Native projects are ordinary app-owned source, committed with the app; signing
  material stays in the build service's secrets.
- Every `@capacitor/*` package of the app is on Capacitor 9, with one
  `@capacitor/core`.

## Verification

Build the web application, sync iOS, run `npx cap doctor ios` and
`npm run jskit:check`, launch on an explicit simulator or device, test callback
routing, Universal Links and external links, then archive and export the
release build on the Mac that signs it.

## Avoid

- loading the release app's screens from a server (`server.url`)
- checking certificates, provisioning profiles or API keys into source
- editing `App.swift` away from Capacitor's SwiftUI entry
- a JSKIT-specific wrapper around Capacitor, Xcode, or `xcodebuild`
