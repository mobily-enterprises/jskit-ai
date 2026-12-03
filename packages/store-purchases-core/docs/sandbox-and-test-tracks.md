# Trying store purchases before release

Nothing here charges real money. Outside `APP_ENV=production` the server refuses a production transaction outright.

## App Store

1. **In-app purchases.** In App Store Connect, under the app's Monetization, create each product with the
   `appStoreProductId` your `extensions.storePurchases` names (Consumable, Non-Consumable or Auto-Renewable
   Subscription in a subscription group). Fill in its price and review information so its status is Ready to Submit.
2. **An API key.** Users and Access → Integrations → In-App Purchase: generate a key. Its issuer id, key id and the
   `.p8` file are `STORE_APPLE_ISSUER_ID`, `STORE_APPLE_KEY_ID` and `STORE_APPLE_PRIVATE_KEY`. The app's bundle id and
   its numeric Apple id (App Information) are `STORE_APPLE_BUNDLE_ID` and `STORE_APPLE_APP_ID`.
3. **Notifications.** App Information → App Store Server Notifications: set both the Production and the Sandbox URL
   to `https://<your server>/api/store-purchases/apple`, version 2.
4. **Sandbox testers.** Users and Access → Sandbox → Test Accounts: add an Apple Account that has never bought
   anything for real. On the test iPhone, Settings → App Store → Sandbox Account: sign in with it. Purchases from a
   development or TestFlight build then go to the sandbox, renew fast (a monthly subscription every five minutes) and
   can be refunded from Settings → App Store → Sandbox Account → Manage.
5. **Locally, without App Store Connect.** In Xcode, File → New → File → StoreKit Configuration File, synced with the
   app's products, then Product → Scheme → Edit Scheme → Run → Options → StoreKit Configuration. Purchases are signed
   locally (environment `Xcode`), which the server's verifier does not trust: use it to try the screens, and the
   sandbox to try the server.

## Google Play

1. **Products.** In the Play Console, Monetize → Products: create each one-time product and subscription with the
   `playProductId` your `extensions.storePurchases` names, and activate it.
2. **A service account.** In Google Cloud, create a service account and a JSON key (`STORE_GOOGLE_SERVICE_ACCOUNT`);
   in the Play Console, Users and permissions: invite its email with View financial data and Manage orders and
   subscriptions for the app. `STORE_GOOGLE_PACKAGE_NAME` is the app's package name.
3. **Notifications.** In Google Cloud Pub/Sub, create a topic, grant `google-play-developer-notifications@system.gserviceaccount.com`
   Publisher on it, and set it in the Play Console under Monetization setup → Real-time developer notifications. Add a
   push subscription to `https://<your server>/api/store-purchases/google` with authentication on, a service account of
   your own, and an audience: that audience is `STORE_GOOGLE_NOTIFICATION_AUDIENCE`. Use the Play service account here,
   or name the one you use in `STORE_GOOGLE_NOTIFICATION_SERVICE_ACCOUNT` (its email): a notification signed for any
   other account is refused, since Google signs a token for any audience for any account.
4. **License testers.** Setup → License testing: add the testers' Google accounts. Their purchases are test purchases
   (no charge, the ledger's `sandbox` environment).
5. **A test track.** Upload a build to Internal testing and add the same testers; Play Billing only works for an app
   installed from a Play track with the same package name and signature.

## What to try on each store

- Buy a credit pack for your own account, and for a second account you may and may not buy for (the intent's refusal).
- Restore purchases on a second device.
- Refund: the balance drops by the pack, below zero when the credits were spent, and `storePurchases.refunded` arrives.
- A subscription renews (new ledger rows, renewal credits) and expires (access ends).
