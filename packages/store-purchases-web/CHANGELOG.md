# Changelog

## Unreleased

- `buy()` answers `{ status: "cancelled" }` when the person closes the store's sheet (`@capgo/native-purchases`' "User cancelled" on iOS, `USER_CANCELED` on Android), where it rejected with "The store didn't finish the purchase. Try again.". Products that failed to load are asked for again on the next `products()` or `offers()`, where the failure was kept until the app restarted.
- A store sheet that fails or is closed, a failed restore and prices that don't load reject with the person's words (`jskit.storePurchases.device.purchaseUnfinished`, `restoreFailed`, `offersFailed`) instead of the store plugin's own text.
- New package: the `client.store-purchases` capability (`StorePurchasesClientProvider`) and the `storePurchases.device` interface over `@capgo/native-purchases` ^9.0.0 (an optional peer): store prices, buying with the server's purchase intent as Apple's appAccountToken and Google's obfuscatedAccountId, restoring, and each transaction confirmed by `@jskit-ai/store-purchases-core` before it is finished.
