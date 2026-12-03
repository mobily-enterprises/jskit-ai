# Phone apps

Lets an application's own screens run as an iOS and Android app through
Capacitor 9, with each device capability behind one JSKIT interface and the
server owning notifications, store purchases and live updates.

## Sources

- Main: `packages/mobile-capacitor/src/client/providers/MobileCapacitorClientProvider.js`
- `packages/mobile-capacitor/src/client/native/pluginInterface.js`
- `packages/mobile-capacitor/src/client/runtime/liveUpdateRuntime.js`
- `packages/mobile-capacitor/src/shared/bundleManifest.js`
- `packages/mobile-capacitor/src/server/MobileCapacitorServerProvider.js`
- `packages/http-web/src/client/lib/serverUrl.js`
- `packages/push-core/src/server/PushFeature.js`
- `packages/store-purchases-core/src/server/StorePurchasesFeature.js`
- `packages/mobile-live-updates-core/src/server/LiveUpdatesFeature.js`

## Public contract

`client.mobile` exposes the app shell (platform, foreground changes, keyboard,
haptics, share, system bars, store opening) and one interface per device
capability: secure store, social sign-in, camera, photos, scanner and files
(`uploads.nativeSource`), share-in, the widgets' shared store, Live
Activities, app shortcuts and live updates. Capacitor loads only inside a
native app; on the web every interface answers "unavailable" or does the web's
thing. A missing plugin is reported by its package name.

Every server path a page names goes through `serverUrl()`, which joins it to
`config.mobile.apiBaseUrl` inside an app. Every request from an app carries its
platform, native version and bundle version; the server answers 426 below
`APP_MIN_VERSION_IOS`/`APP_MIN_VERSION_ANDROID` ("please update" from the
store) or below `APP_MIN_BUNDLE_VERSION` (the app fetches its current bundle at
once, or, unable to reach the server, stays on "Updating…" with Try again),
naming which in `x-jskit-update-required`. The server also serves the
Universal Links and App Links files from its configuration.

`push.core` sends one notification to every web push subscription, APNs token
and FCM token of the people named, honouring each person's kinds and quiet
hours, and logs instead of sending outside production. `store-purchases.core`
confirms App Store and Play purchases with the stores, grants each transaction
exactly once into the account its purchase intent named, takes back refunded
and voided orders, and reconciles the stores' financial reports for someone
the application authorizes.

`mobile-live-updates.core` keeps signed bundles of the app's screens per
channel and answers which one a device runs (`upToDate`, `update`,
`updateRequired`, `revert`). Publishing requires the bundle key's signature
and a matching zip; withdrawing, pinning and pausing require the application's
`mobile-live-updates.authorize`. The phone checks the signature against the
key its store build carries, downloads in the background, never replaces the
screens mid-session or over unsaved edits, and reports a bundle the plugin
rolled back.

## Implementation map

- `packages/mobile-capacitor/src/client/runtime/apiRequestClient.js`: the
  app-aware fetch that adds the app's headers and reports a 426's kind.
- `packages/auth-web/src/client/runtime/appTokenStore.js`: the app's tokens,
  refreshed once at a time.
- `packages/mobile-live-updates-core/src/server/liveUpdates.js`: the "what is
  current" decision and the operator operations.
