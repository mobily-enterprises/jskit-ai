# @jskit-ai/store-purchases-web

App Store and Google Play purchases inside a JSKIT app built with `@jskit-ai/mobile-capacitor`, beside
`@jskit-ai/store-purchases-core` on the server. It reaches StoreKit 2 and Play Billing through
`@capgo/native-purchases` (^9.0.0, which the app installs) and only collects: the server confirms every transaction
with its store, records it and grants it, and the phone finishes it only after that.

`client.store-purchases`: `offers()` (the products with the store's own title and price), `buy({ productId, subjectId })`
(the server's intent first, then the store's purchase with it as the account token, then the server's confirmation),
and `restore()`. Transactions the store delivers itself (renewals, Ask to Buy approvals) are confirmed as they arrive.
`useStoreProducts(storePurchases)` loads the offers for a screen. On the web it answers that purchases are made in the
app; the web pays through `@jskit-ai/payments-web`.
