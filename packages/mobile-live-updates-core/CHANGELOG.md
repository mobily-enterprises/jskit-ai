# Changelog

## Unreleased

- New package. `LiveUpdatesFeature` provides `mobile-live-updates.core` and owns `mobile_bundles` and `mobile_bundle_channels` (system-owned, created by `mobile_bundles_initial`). A device asks `GET /api/mobile/bundles/current` which bundle to run on its channel (`upToDate`, `update`, `updateRequired`, `revert`), downloads it from `GET /api/mobile/bundles/:id/download` and reports `POST /api/mobile/bundles/report`. An operator's service key publishes a signed bundle (`POST /api/mobile/bundles`, checked against `MOBILE_BUNDLE_PUBLIC_KEY` and the zip's SHA-256) and withdraws, pins, unpins, pauses and lists them, when the app's `mobile-live-updates.authorize` lets the user it acts as; without that capability no one may. Zips are kept through `runtime.storage`.
