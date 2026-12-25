# Live updates

An app built with [Mobile Capacitor](/guide/app-extras/mobile-capacitor) can take new screens without a store release:
its own server keeps each new bundle of screens, signed with the app's bundle key, and the app downloads one in the
background and starts it on its next launch. No paid service is involved. The server side is
`@jskit-ai/mobile-live-updates-core`; the phone side is `@jskit-ai/mobile-capacitor`'s `mobile.liveUpdate` over
`@capawesome/capacitor-live-update` (^8.10, which the app installs); the build and publish commands are
`jskit build --mobile` and `jskit mobile-bundle`.

Store releases stay for native changes: plugins, permissions, the extras' targets and Capacitor itself. See
[What still goes through review](#what-still-goes-through-review).

## Install

```bash
npx jskit add @jskit-ai/mobile-live-updates-core
npm install @capawesome/capacitor-live-update
npm run db:migrate
npx cap sync
```

`jskit add` puts the JSKIT packages in `package.json` at the application's catalog version and installs them
([Add a JSKIT package](/guide/app-setup/upgrading-jskit#add-a-jskit-package)).

The migration creates two `system`-owned tables: `mobile_bundles` (each published bundle, per channel and version,
with its signed manifest, where its zip is kept, `active` or `withdrawn`, and how many devices reported it applied or
failed) and `mobile_bundle_channels` (a channel's pinned version and whether it is paused). Zips are kept through
`runtime.storage`, so its driver (`JSKIT_STORAGE_DRIVER`) decides where.

The plugin's settings, in `capacitor.config.json` (the iOS and Android application patterns carry them):

```json
"LiveUpdate": { "autoUpdateStrategy": "none", "readyTimeout": 10000, "autoDeleteBundles": true }
```

`autoUpdateStrategy: "none"` leaves every decision to the app's server; `readyTimeout` is how long a new bundle has to
start before the plugin goes back to the last good one.

## The bundle key

```bash
npx jskit mobile-bundle keygen
```

It prints a new ECDSA P-256 key pair, once:

- `MOBILE_BUNDLE_SIGNING_KEY`, the private half: a build secret for `jskit build --mobile`. Never in Git.
- `MOBILE_BUNDLE_PUBLIC_KEY`, the public half: in the server's environment, which refuses to publish a bundle it did
  not sign, and in the app's `config.mobile.liveUpdate.publicKey`, which the phone checks every bundle against before
  downloading it.

The public key ships inside the store build's screens, and each later bundle can only be one the private key signed,
so a bundle can only ever be replaced by another the key's holder signed.

```js
// config/public.js
mobile: {
  liveUpdate: {
    channel: "production",       // or "beta" in a beta build
    publicKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE...",
    resumeAfterMinutes: 15       // how long the app is away before a resume starts a new bundle
  }
}
```

## Building a bundle

Live updates are on for an app whose `package.json` names the oldest native version its screens run on:

```json
"version": "2.4.0",
"jskit": { "mobile": { "minNativeVersion": "2.4.0" } }
```

`jskit build --mobile --build-number 37` (or `MOBILE_BUILD_NUMBER`) then also writes:

- `jskit-bundle.json` beside the screens, with the bundle's version: `package.json`'s version and the build number,
  `2.4.0.37`. The app reads it to say which screens it runs.
- `mobile-bundle.zip`, the screens.
- `mobile-bundle.manifest.json`: the version, the zip's SHA-256 and size, `minNativeVersion` and `maxNativeVersion`
  (optional, from `jskit.mobile.maxNativeVersion`), the native fingerprint and the build time, signed with
  `MOBILE_BUNDLE_SIGNING_KEY` when it is set.

Keep the two `mobile-bundle.*` files out of Git.

The native fingerprint is every installed Capacitor plugin and native runtime with its version. The build records it
for `minNativeVersion` in `jskit.mobile.native`. When the fingerprint changes and `minNativeVersion` was not raised,
the build fails, naming what changed:

```text
The app's native code changed since native 2.4.0 (+@capacitor/camera@9.0.1), and jskit.mobile.minNativeVersion was not
raised: a bundle built now would run on apps without it.
```

Raise `minNativeVersion` to the store version that ships the change; the build then records the new fingerprint. A
bundle that needs newer native code therefore always says so, and older apps are never offered it.

## Publishing and managing bundles

```bash
JSKIT_SERVICE_KEY=... npx jskit mobile-bundle publish --channel production --server https://app.example.com --as ops@example.com
npx jskit mobile-bundle status production --server ... --as ...
npx jskit mobile-bundle withdraw 2.4.0.37 --channel production --server ... --as ...
npx jskit mobile-bundle pin production 2.4.0.36 --server ... --as ...
npx jskit mobile-bundle unpin production --server ... --as ...
npx jskit mobile-bundle pause production --server ... --as ...
npx jskit mobile-bundle resume production --server ... --as ...
```

Each call uses a [service key](/guide/app-setup/service-keys) acting as `--as`. The server refuses every one unless
the app says that user may manage bundles, through the optional `mobile-live-updates.authorize` capability:

```js
// A provider of the app
provides: { authorize: "mobile-live-updates.authorize" },
setup: () => ({ authorize: (actor, { action, channel }) => Boolean(actor) && OPERATORS.has(String(actor.id)) })
```

Without it, no one may (`mobileLiveUpdates.notAllowed`). Publish refuses a manifest the key did not sign
(`mobileLiveUpdates.signatureInvalid`), a zip that is not the one it describes (`mobileLiveUpdates.zipMismatch`) and a
version already on the channel (`mobileLiveUpdates.versionTaken`). The same command runs as a deploy step.

- **Withdraw** (the kill switch): the bundle is never offered again, and devices running it move back on their next
  check, to the newest active bundle below it or, with none, to the screens built into the app. Withdrawing the
  channel's pinned version also unpins the channel, so it offers its newest active bundle again.
- **Pin**: the channel offers this version, and only it, until unpinned; devices on a newer one move back to it.
- **Pause**: the channel offers nothing new until resumed; a withdrawal still moves devices back.
- **Status**: the channel's settings and its newest bundles, with how many devices reported each applied or failed.
  The server never withdraws a bundle by itself.

Channels are `production`, `beta` or another short lowercase name. A device asks on the channel its config names.

## On the phone

On launch, and when the app comes back to the foreground, it asks `GET /api/mobile/bundles/current` with its platform,
native version, bundle version and channel. The server answers in at most four statements, whatever the number of
bundles:

- `upToDate`;
- `update`, with the newest active bundle (or the pinned one) whose native range includes the app;
- `updateRequired`, when the channel's newest bundle needs a newer native app: the app shows
  [please update](/guide/app-extras/mobile-capacitor#please-update);
- `revert`, to an older bundle or the built-in screens, after a withdrawal or a pin.

The app checks the offered manifest's signature against `config.mobile.liveUpdate.publicKey` and that it matches the
offer, downloads the zip in the background (the plugin checks its SHA-256), and sets it as the next bundle. It never
replaces the screens mid-session: the next cold launch starts it, or a resume after `resumeAfterMinutes` away, and
never while a form holds unsaved edits (every form of `@jskit-ai/http-web` registers with
`@jskit-ai/kernel/client`'s `pageHasUnsavedEdits`).

Once the first screen is up (the router's first navigation, which waits for the session check), the app tells the
plugin the bundle started well. A bundle that does not within `readyTimeout` is rolled back by the plugin to the last
good one, and the app reports `POST /api/mobile/bundles/report` (`failed`, or `applied` for one that started).

## Minimum versions

Every request from the app carries `x-jskit-bundle-version` beside `x-jskit-app-version`. Two floors:

- `APP_MIN_VERSION_IOS` and `APP_MIN_VERSION_ANDROID`, the native floor: 426 `mobile_update_required`, and the app
  shows "please update", to update from the store.
- `APP_MIN_BUNDLE_VERSION`, the bundle floor: 426 `mobile_bundle_update_required`. The app fetches the current bundle
  and starts it at once, behind a full-screen "Updating…" (`mobile.web.updating`, placed in `shell.status`); when no
  bundle it can run exists, it shows "please update". A phone that can't reach the server or fetch the bundle stays on
  "Updating…", which says so and offers Try again (`liveUpdates.updateFailed`, `liveUpdates.forceUpdate()`), rather
  than sending the person to a store that has nothing newer for it.

The 426 names which in `x-jskit-update-required` (`native` or `bundle`).

## What the stores allow

These are the stores' rules as of 2026-12-03 (Apple's App Review Guidelines page says "Last Updated: October 16, 2026";
the other two pages show no date). Read them again before relying on them.

Apple Developer Program License Agreement, section 3.3.1(B), "Executable Code"
(<https://developer.apple.com/support/terms/apple-developer-program-license-agreement/>):

> Interpreted code may be downloaded to an Application but only so long as such code: (a) does not change the primary
> purpose of the Application by providing features or functionality that are inconsistent with the intended and
> advertised purpose of the Application (b) does not bypass signing, sandbox, or other security features of the OS; and
> (c) for Applications distributed on the App Store, does not create a store or storefront for other Applications.

Apple App Review Guidelines 2.5.2 (<https://developer.apple.com/app-store/review/guidelines/>):

> Apps should be self-contained in their bundles, and may not read or write data outside the designated container area,
> nor may they download, install, or execute code which introduces or changes features or functionality of the app,
> including other apps.

Read on its own, 2.5.2 is stricter than 3.3.1(B). So use live updates for fixes and changes within the app's reviewed
purpose and features, and send a new feature through review.

Apple App Review Guidelines 4.7.2:

> Your app may not extend or expose native platform APIs or technologies to the software without prior permission from
> Apple.

The native fingerprint guard means a live bundle never reaches native code the reviewed binary did not already have.

Google Play Developer Program Policy, Device and Network Abuse
(<https://support.google.com/googleplay/android-developer/answer/16273414>):

> An app distributed via Google Play may not modify, replace, or update itself using any method other than Google
> Play's update mechanism. Likewise, an app may not download executable code (such as dex, JAR, .so files) from a source
> other than Google Play. This restriction does not apply to code that runs in a virtual machine or an interpreter where
> either provides indirect access to Android APIs (such as JavaScript in a webview or browser).

> Apps or third-party code, like SDKs, with interpreted languages (JavaScript, Python, Lua, etc.) loaded at run time
> (for example, not packaged with the app) must not allow potential violations of Google Play policies.

## What still goes through review

- Any native change: a plugin added, removed or updated, Capacitor itself, the extras' targets, entitlements,
  permissions and their usage descriptions, the app icon and launch screen, the version and build numbers. The build's
  fingerprint guard catches the plugin and Capacitor changes.
- A change to the app's primary purpose or its advertised features.
- Anything touching purchases that needs new store products.
- Anything the store's own listing describes: screenshots, privacy answers.

## Verification

- `packages/mobile-capacitor/test/bundleSignature.test.js`, `liveUpdateRuntime.test.js`, `versionFloor.test.js`.
- `packages/mobile-live-updates-core/test/bundleRoutes.test.js`.
- `tooling/jskit-catalog/test/mobileBundle.test.js`.
- On real phones: a bundle applied on the next launch, the rollback after a bundle that never calls ready, and a
  revert after a withdrawal, on iOS and Android.
