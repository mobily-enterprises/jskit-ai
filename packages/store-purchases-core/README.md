# @jskit-ai/store-purchases-core

App Store and Google Play purchases, decided by the app's own server. The phone only collects (StoreKit 2's signed
transaction, Play's purchase token, through `@jskit-ai/store-purchases-web`); this package confirms each purchase
with its store's own server, records it in a money ledger, grants it into `@jskit-ai/payments-core` exactly once, and
takes the grant back when the store refunds or revokes it.

## Products

Declare them in `integrations.json` at `extensions.storePurchases`, beside `extensions.payments`:

```json
{
  "storePurchases": {
    "version": 1,
    "products": {
      "credits-100": { "kind": "consumable", "appStoreProductId": "com.example.credits100", "playProductId": "credits_100", "grant": { "credits": 100 }, "commission": { "app_store": 0.15, "google_play": 0.15 } },
      "pro-monthly": { "kind": "subscription", "appStoreProductId": "com.example.pro.monthly", "playProductId": "pro_monthly", "grant": { "plan": "pro" } }
    }
  }
}
```

A product grants exactly what its web counterpart grants (a `payments-core` plan, or a number of credits), whatever its
store price. `commission` is the rate the app expects per store (0.3 when not given): the ledger's first, estimated
commission and proceeds. A product without a grant, or with a plan `extensions.payments` does not declare, stops
startup naming it.

## The application's billing slot

The app provides `store-purchases.billing`: its `payments-core` service and validated configuration, the
`extensions.storePurchases` document, `merchantScope(environment)` (`"sandbox"` or `"live"`, without `subjectId`), and
the same `authorize(actor, { subjectId, action })` its web checkout uses. `action` is `"checkout"` for a purchase
intent and `"reconcile"` for importing a report.

`@jskit-ai/payments-core` is an optional peer: install it when the billing slot provides its service. An app that
provides an object of its own leaves it out, with its tables and providers: it answers the methods its products use,
`grantCredits`, `revokeGrant` and `inspect` for credits, and `applyStoreSubscription` for plans.

## Settings

| Store | Settings |
| --- | --- |
| App Store | `STORE_APPLE_ISSUER_ID`, `STORE_APPLE_KEY_ID`, `STORE_APPLE_PRIVATE_KEY` (an App Store Connect API key with In-App Purchase access), `STORE_APPLE_BUNDLE_ID`, `STORE_APPLE_APP_ID` (the app's numeric Apple id) |
| Google Play | `STORE_GOOGLE_SERVICE_ACCOUNT` (a service account's JSON key with access to the app in the Play Console), `STORE_GOOGLE_PACKAGE_NAME`, `STORE_GOOGLE_NOTIFICATION_AUDIENCE` (the audience the Pub/Sub push subscription signs its token for), and optionally `STORE_GOOGLE_NOTIFICATION_SERVICE_ACCOUNT` (the email of the account the push subscription authenticates as; the Play service account's when unset: a notification signed for any other account is refused) |

A store is on when all of its settings are set; some without the rest stop startup.

## How a purchase counts

1. `POST /api/store-purchases/intents { productId, subjectId }`: the signed-in person may buy for that account
   (`authorize`), and the server answers a UUID, used as Apple's `appAccountToken` and Google's `obfuscatedAccountId`.
2. The phone buys with it, then sends `POST /api/store-purchases/apple/transactions { signedTransaction }` or
   `POST /api/store-purchases/google/purchases { productId, purchaseToken }`.
3. Apple: the signed transaction is verified to Apple Root CA - G3 (with revocation checks in production), then read
   again from the App Store Server API. Google: `purchases.products.get` or `purchases.subscriptionsv2.get`.
4. It counts only with an intent this server issued for that product. Without one it is recorded as unattributed,
   grants nothing and is logged for support.
5. One ledger row per store transaction, created once; the grant's reference (`store:<source>:<transactionId>`) makes
   it once too. Then Google's purchase is acknowledged (a consumable consumed), and the app finishes Apple's.

Store notifications arrive at `POST /api/store-purchases/apple` (App Store Server Notifications V2) and
`POST /api/store-purchases/google` (real-time developer notifications by Pub/Sub push). Renewals grant, expiries end
access, and refunds or revocations take the grant back with `payments-core`'s `revokeGrant`: a spent grant leaves a
negative balance that later grants pay off. Events: `storePurchases.confirmed`, `storePurchases.renewed`,
`storePurchases.refunded` (with `units` and `balanceAfter`, for the app's own policy) and `storePurchases.expired`,
each once per transaction.

Only `APP_ENV=production` takes real purchases. Elsewhere a production transaction is refused before anything is
recorded. A production server records sandbox transactions (App Review buys in the sandbox) against the sandbox
payment environment, so sandbox and production never mix.

See `docs/sandbox-and-test-tracks.md` and `docs/reconciliation.md`.
