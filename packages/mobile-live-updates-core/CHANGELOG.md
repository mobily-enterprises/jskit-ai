# Changelog

## Unreleased

- The manifest's `jskit.capabilities.requires` lists `runtime.env` and `runtime.http`, which `LiveUpdatesFeature` requires; without them an app's server stopped at start-up.
- On MySQL and MariaDB, `mobile_bundles` and `mobile_bundle_channels` take the collation of the application's tables already there, not the database's default, through `mobile_bundles_initial-collation.cjs`, which runs `mobile_bundles_initial` first.
- A channel pinned to a bundle that needs a newer native app than the device's answers `updateRequired` (with its `minNativeVersion`), as the channel's newest bundle does, instead of `upToDate`.
- New package. `LiveUpdatesFeature` provides `mobile-live-updates.core` and owns `mobile_bundles` and `mobile_bundle_channels` (system-owned, created by `mobile_bundles_initial`). A device asks `GET /api/mobile/bundles/current` which bundle to run on its channel (`upToDate`, `update`, `updateRequired`, `revert`), downloads it from `GET /api/mobile/bundles/:id/download` and reports `POST /api/mobile/bundles/report`. An operator's service key publishes a signed bundle (`POST /api/mobile/bundles`, checked against `MOBILE_BUNDLE_PUBLIC_KEY` and the zip's SHA-256) and withdraws, pins, unpins, pauses and lists them, when the app's `mobile-live-updates.authorize` lets the user it acts as; without that capability no one may. Zips are kept through `runtime.storage`.
