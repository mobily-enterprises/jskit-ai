# @jskit-ai/push-web

Notifications on the client, beside `@jskit-ai/push-core`: registers this browser (through JSKIT's own service worker,
`/jskit-sw.js`) or this phone (through `@capacitor/push-notifications` ^9, which the app installs) with the server,
shows the account settings section, and opens a tapped notification's page.

- `client.push` (`usePushClient()` in a component): `enable()` asks permission (only from the person's own action) and
  registers this device; `disable()` forgets it; `onTap(handler)` hears each tapped notification and its button.
- Signing out forgets this device first, so the next person on it gets none of the last person's notifications.
- `push.web.settings.section` is the settings section; place it at `account-settings:sections`.
- `config.push` in `config/public.js`: `kinds` (`[{ id, label }]`), `android.channels`, and `apnsEnvironment`
  (`"sandbox"` for a development build from Xcode).

The guide's [Push notifications](https://mobily-enterprises.github.io/jskit-ai/guide/app-extras/push-notifications)
page covers the rest.
