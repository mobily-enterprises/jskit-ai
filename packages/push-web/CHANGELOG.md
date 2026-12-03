# Changelog

## Unreleased

- The manifest marks `push.core` install-time only (`jskit.capabilities.installRequires`): the client calls push-core's routes and no server feature of push-web requires it, so start-up no longer logs it as a requirement no feature has.
- New package: the `client.push` capability (`PushClientProvider`). Registers this browser through JSKIT's own service worker (`/jskit-sw.js`, served by `PushWebFeature`) or this phone through `@capacitor/push-notifications` ^9 (an optional peer) with `@jskit-ai/push-core`, asks permission only from the person's own action, opens a tapped notification's own page and tells the app's `onTap` handlers, forgets this device before every sign-out, and provides the account settings section `push.web.settings.section`.
