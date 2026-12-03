# Changelog

## Unreleased

- The manifest's `jskit.capabilities.requires` lists `runtime.env` and `runtime.logger`, which `StorePurchasesFeature` requires; without them an app's server stopped at start-up.
- New package: the `store-purchases.core` capability (`StorePurchasesFeature`). Purchase intents checked with the application's own `authorize`; App Store transactions verified to Apple's root with `@apple/app-store-server-library` 3.1.0 and read again from the App Store Server API; Google Play purchases read from the Play Developer API; a money ledger (`store_purchase_ledger`) with one row per transaction; grants into `payments-core` exactly once; refunds and revocations taken back with `revokeGrant`; App Store Server Notifications V2 and Play real-time developer notifications; reconciliation with the stores' financial reports through `POST /api/store-purchases/reconcile` and `jskit store-purchases reconcile`. Run `npm run db:migrate` for its two tables.
