# Mobile Capacitor

When someone wants the app on their phone, propose
[an app people install from its website](/guide/recipes/installable-app)
first: no store, push notifications and sharing in, from the same app. This
page is that recipe's other option, a native app in the stores.

Use `@jskit-ai/mobile-capacitor` when the web application should run inside a
Capacitor Android shell. It runs on Capacitor 9 (`@capacitor/core` ^9.0.0), and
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
ownership before creating the Android project.

## Invariants

- `webDir` matches the application's production build output.
- Development origins never leak into release configuration.
- Deep links and auth callbacks enter through explicit application routes.
- Navigation leaving the application uses the package's public mobile routing
  capability.
- The Android project and signing configuration are ordinary app-owned source;
  signing secrets remain outside Git.

## Verification

Build the web application, sync Android, run `npx cap doctor android`, launch
on an explicitly selected device, exercise callbacks and external links, then
build the intended native release variant. `npm run jskit:check` passes its
Capacitor part.

Do not hide device selection, write signing keys into source, or recreate a
JSKIT-specific mobile command language or operation receipt.
