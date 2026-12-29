# Changelog

## Unreleased

## 0.1.64 - 2026-12-29

- `restore()` confirms every restored transaction even when the server refuses one, so the others are still granted and finished; it then rejects with the first refusal, where it stopped at the first one and left the rest unconfirmed.
- `buy()` refuses a product the catalogue lacks, or one with no store id for the phone (`appStoreProductId` on iOS, `playProductId` on Android), with `jskit.storePurchases.purchase.productUnavailable` ("This product can't be bought in the app.") before asking the server for an intent, where it opened an intent and then failed with "The store didn't finish the purchase. Try again.".

## 0.1.63 - 2026-12-23

Entries of the releases up to 0.1.63. Those releases did not date their entries, so they are not split by version.

- `buy()` answers `{ status: "cancelled" }` when the person closes the store's sheet (`@capgo/native-purchases`' "User cancelled" on iOS, `USER_CANCELED` on Android), where it rejected with "The store didn't finish the purchase. Try again.". Products that failed to load are asked for again on the next `products()` or `offers()`, where the failure was kept until the app restarted.
- A store sheet that fails or is closed, a failed restore and prices that don't load reject with the person's words (`jskit.storePurchases.device.purchaseUnfinished`, `restoreFailed`, `offersFailed`) instead of the store plugin's own text.
- New package: the `client.store-purchases` capability (`StorePurchasesClientProvider`) and the `storePurchases.device` interface over `@capgo/native-purchases` ^9.0.0 (an optional peer): store prices, buying with the server's purchase intent as Apple's appAccountToken and Google's obfuscatedAccountId, restoring, and each transaction confirmed by `@jskit-ai/store-purchases-core` before it is finished.
