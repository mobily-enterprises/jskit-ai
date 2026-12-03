# Mobile Capacitor

When someone wants the app on their phone, propose
[an app people install from its website](/guide/recipes/installable-app)
first: no store, push notifications and sharing in, from the same app. This
page is that recipe's other option, a native app in the stores.

Use `@jskit-ai/mobile-capacitor` when the web application should run inside a
Capacitor app for Android, iPhone or both, with its screens bundled in the app. It runs on Capacitor 9 (`@capacitor/core` ^9.0.0), and
every Capacitor package of the app is on the same major. Install them by range,
so that a later Capacitor major never joins them unasked.

```bash
npm install @jskit-ai/mobile-capacitor \
  @capacitor/android@^9.0.0 @capacitor/app@^9.0.2 @capacitor/browser@^9.0.2 \
  @capacitor/cli@^9.0.0
```

`@capacitor/browser` is a dependency of `@jskit-ai/mobile-capacitor`, which
opens sign-in with it, but `npx cap sync` builds only the native plugins the
app's own `package.json` lists, so the app installs it too.

Capacitor 9's CLI needs Node.js 24 or newer, and it builds Android with JDK 21
(as `JAVA_HOME`) and the Android SDK Platform 37 (Android Studio 2026.1.4 or
newer installs both). Use the
`mobile/android-application` pattern for the small app-owned Capacitor
configuration. Then use Capacitor and Android tools directly:

```bash
npm run build
npx cap add android
npx cap sync android
npx cap doctor android
npx cap run android
```

`npx cap add android` writes `android/` from Capacitor 9's template: Gradle
9.8.2, the Android Gradle Plugin 9.4.1 (which bundles Kotlin),
`compileSdkVersion` and `targetSdkVersion` 37 and `minSdkVersion` 26 in
`android/variables.gradle`, a `MainActivity` that enables edge to edge, and R8
on release builds. Target 37 is above what Google Play requires of new apps and
updates since 31 August 2026 (36). `config.mobile.android` in
`config/public.js` defaults to the same `minSdk: 26` and `targetSdk: 37`. A
debug APK is `cd android && ./gradlew assembleDebug`. System Bars handles the
insets natively by default in Capacitor 9 (`insetsHandling: 'native'`): it no
longer sets `--safe-area-inset-*` CSS variables, and JSKIT's screens use CSS
`env(safe-area-inset-*)`. Live reload is `npx cap run android --url <dev server URL>`.

JSKIT does not wrap Capacitor, `adb`, Android Studio, or Gradle in another CLI.

## iPhone and iPad

The `mobile/ios-application` pattern is the iOS side: `@capacitor/ios@^9.0.0`
instead of `@capacitor/android`, `npx cap add ios` (which runs anywhere, so the
project can be made and committed before a Mac is involved), and a Mac with the
Xcode Capacitor 9 names to build, run and archive. Capacitor 9's iOS project
targets iOS 16.0, uses the Swift Package Manager, and needs its SwiftUI entry
point, `ios/App/App/App.swift`, which `npm run jskit:check` looks for. The
pattern adds the custom scheme to `Info.plist` and Associated Domains to the
entitlements, and archives and exports with `xcodebuild`, signing from the
build service's secrets. `config.mobile.ios` holds the bundle id, the numeric
App Store id, the deployment target, the version and the build number.

Each app commits its own `android/` and `ios/` projects, as Capacitor does;
`npm run lint` leaves them alone.

## Building the screens for the app

`npm run build` stays the web build. `jskit build --mobile` builds the app's
bundled screens: Vite with a relative base and the `mobile` mode
(`import.meta.env.MODE`), into `capacitor.config.json`'s `webDir`, calling the
server at `config.mobile.apiBaseUrl`. It fails when a service worker lands in
the output, since a bundled app must not serve old screens from one. Then
`npx cap sync`.

## Device plugins

JSKIT reaches each device plugin through Capacitor's bridge and its own
interface, so an app installs a plugin and never imports it, and installs only
the plugins for the features it uses. The `mobile` capability's `appShell`
covers the app's lifecycle, the back button, the keyboard, haptics, the share
sheet, the splash screen and the system bars; `mobileRuntime.onBack`,
`onResume` and `onPause` let a dialog close on back and a screen catch up when
the app returns. `npm run jskit:check` recommends moving a plugin outside the
line JSKIT supports (`capacitor/plugins`).

## Signing in

An app keeps its own session, with tokens instead of cookies; the server
accepts both. Install `@capgo/capacitor-native-biometric@^9.0.0` for the
Keychain and Keystore, and see
[Sessions in a phone app](/guide/app-setup/authentication#sessions-in-a-phone-app-local-auth).
Apple and Google sign in from the phone's own sheet with
`@capgo/capacitor-social-login@^9.0.0`; other providers open in the system
browser and return through the app's links
([Sign in with Apple and sign-in on the phone](/guide/app-setup/authentication#sign-in-with-apple-and-sign-in-on-the-phone-local-auth)).

## Please update

Every request from the app carries its version and platform. The server's
`APP_MIN_VERSION_IOS` and `APP_MIN_VERSION_ANDROID` set the oldest app version
it serves: an older app is answered 426 and shows a full-screen "please
update" screen (the component `mobile.web.update-required`, placed in
`shell.status`), whose button opens Google Play's in-app update or the store
page through `@capawesome/capacitor-app-update`, or the store page through
`@capacitor/app-launcher` without it. Web requests are never refused.

## An app made on Capacitor 7 or 8

`android/` and `ios/` are app-owned source that `npx cap add` wrote once, so a
JSKIT update cannot move them. `npm run jskit:check` names every Capacitor
package, native project setting and config value below Capacitor 9
(`capacitor/*`), and `npm run jskit:update` refuses such an app before changing
anything. Move it with Capacitor's own migration first
([Upgrade JSKIT](/guide/app-setup/upgrading-jskit#capacitor-9)).

## Product decisions

Choose the stable application id, display name, built web directory, callback
URLs, development server policy, native permissions, and signing/release
ownership before creating the native projects.

## Invariants

- `webDir` matches the application's production build output.
- Development origins never leak into release configuration.
- Deep links and auth callbacks enter through explicit application routes.
- Navigation leaving the application uses the package's public mobile routing
  capability.
- The Android and iOS projects are ordinary app-owned source, committed with
  the app; signing secrets remain in the build service, outside Git.
- The release app's screens are bundled (`webDir`), never loaded from
  `server.url`.

## Verification

Build the web application, sync Android, run `npx cap doctor android`, launch
on an explicitly selected device, exercise callbacks and external links, then
build the intended native release variant. `npm run jskit:check` passes its
Capacitor part.

Do not hide device selection, write signing keys into source, or recreate a
JSKIT-specific mobile command language or operation receipt.
