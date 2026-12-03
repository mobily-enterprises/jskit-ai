# @jskit-ai/mobile-live-updates-core

New screens for an app's iOS and Android builds without a store release, served by the app's own server. The device
side is `@jskit-ai/mobile-capacitor`'s `mobile.liveUpdate`; the build and publish commands are `jskit build --mobile`
and `jskit mobile-bundle`. The guide's "Live updates" page explains the whole flow and the stores' rules.

## Package shape

`LiveUpdatesFeature` provides `mobile-live-updates.core` and owns two `system`-owned tables, created by its migration
(`npm run db:migrate`):

- `mobile_bundles`: each published bundle, per channel and version, with its signed manifest, where its zip is kept,
  `active` or `withdrawn`, and how many devices reported it applied or failed.
- `mobile_bundle_channels`: a channel's pinned version and whether it is paused.

It requires `runtime.storage` for the zips and reads `MOBILE_BUNDLE_PUBLIC_KEY` (the bundle key's public half, SPKI DER
as base64) to check each published manifest.

## Who manages bundles

Publishing, withdrawing, pinning, pausing and listing take a service key (`credentials: "bearer"`) acting as a user.
The app decides who that may be with the optional `mobile-live-updates.authorize` capability:

```js
// A provider of the app
provides: { authorize: "mobile-live-updates.authorize" },
setup: () => ({ authorize: (actor) => Boolean(actor) && OPERATOR_IDS.has(String(actor.id)) })
```

Without it, every operator call is refused (`mobileLiveUpdates.notAllowed`).
