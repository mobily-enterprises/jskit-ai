# Push notifications

`@jskit-ai/push-core` (server) and `@jskit-ai/push-web` (client) send notifications to the browsers and phones people
use: one registry of their devices, one server call that reaches each device through its own service, and each
person's settings. A browser receives web push through JSKIT's service worker; an app built with
[Mobile Capacitor](/guide/app-extras/mobile-capacitor) receives Apple's APNs on iOS and Google's FCM on Android through
`@capacitor/push-notifications` (^9), which the app installs.

## Install

```bash
npx jskit add @jskit-ai/push-core @jskit-ai/push-web
npm run db:migrate
```

`jskit add` puts the JSKIT packages in `package.json` at the application's catalog version and installs them
([Add a JSKIT package](/guide/app-setup/upgrading-jskit#add-a-jskit-package)).

The migrations create two `user`-owned tables: `push_devices` (each device's kind, `webpush`, `apns` or `fcm`, and its
token, unique per kind; at most 20 a person, the oldest going) and `push_settings` (the kinds a person turned off,
whether text shows, quiet hours and their time zone).

## Settings for each service

Each sender is on when every one of its settings is set, and off when none is; some without the rest stop the server's
startup, naming the missing ones.

| Service | Settings |
| --- | --- |
| Web push | `PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY` (a VAPID key pair: `npx web-push generate-vapid-keys`), `PUSH_VAPID_SUBJECT` (`mailto:` or an `https:` address the push services can reach you at) |
| APNs | `PUSH_APNS_KEY` (the `.p8` key's text; `\n` in one line is read as line breaks), `PUSH_APNS_KEY_ID`, `PUSH_APNS_TEAM_ID`, `PUSH_APNS_TOPIC` (the app's bundle id) |
| FCM | `PUSH_FCM_SERVICE_ACCOUNT` (the Firebase project's service account JSON key) |

Keep each as a secret of its environment. A device registered by a development build from Xcode holds a sandbox APNs
token, which goes to Apple's sandbox host; set `config.push.apnsEnvironment: "sandbox"` in that build's config.

## What `APP_ENV` does

Only `APP_ENV=production` sends. Development, test and staging read the same devices and settings and log each send
with `logSideEffect()` as a "push notification" (the kind, the title and how many devices), and send nothing. Staging
follows JSKIT's rule for everything but email and SMS, so a real notification is tried on production, or on a phone
whose build points at it.

## Sending

A feature that requires `push.core` sends one notification to the people it is for. Sending runs as background work
([Data access: Background work](/guide/framework/data-access#background-work)), never inside one person's request: the
request saves what happened (a new message) and answers, and the job that picks it up sends. Each request to a push
service may take at most 10 seconds (`SEND_TIMEOUT_MS`); one that takes longer counts as failed for that device, so a
stalled service never holds a send.

```js
// requires: { push: "push.core" }; called from the feature's background job, never from a request
await push.send({
  userIds: recipients,
  kind: "message",          // one of config.push.kinds, which people turn on or off
  title: chat.title,
  body: message.preview,    // left out for a person who hides text
  hiddenBody: "New message", // shown in its place to a person who hides text
  url: `/chats/${chat.id}`, // the app's own page a tap opens
  group: `chat-${chat.id}`, // threads them: iOS thread id, Android tag, web push topic
  badge: unread,            // the app icon's count; a browser that can sets it too, and 0 clears it
  channel: "messages",      // the Android channel
  category: "MESSAGE",      // an action set the app's iOS and Android projects declare
  actions: [{ action: "reply", title: "Reply" }] // a browser's buttons
});
```

A send reads the people's devices and settings in a few statements however many there are, then:

- skips a person who turned the kind off, or is in their quiet hours (across midnight too, in their time zone);
- sends ten devices at a time, each through its kind's sender;
- forgets a device its service no longer knows (web push 404 or 410, APNs `Unregistered` or `BadDeviceToken`, FCM
  `UNREGISTERED`) and one that failed five times in a row;
- pauses a sender its service throttles (429 or 503) until its `Retry-After`.

It answers `{ devices, sent, gone, failed, skipped, logged }`.

`push.sendEach(notifications)` sends several notifications, each to its own people with its own fields (a new
message's unread count differs from one person to the next), in the same few statements as one send, and answers their
outcomes summed: `sent` counts deliveries, `gone` and `failed` count devices. It runs in background work too, as
`push.send` does.

### Live Activities

`push.updateLiveActivity({ token, environment, event, data, alert, staleAt, dismissAt })` updates (`event: "update"`)
or ends (`"end"`) one of the app's iOS Live Activities through APNs' `liveactivity` push type, with the push token the
app sent for it (`mobile.liveActivities.pushTokens()`); each update carries every value the activity's layout reads.
It needs the APNs settings, and outside production it is logged, never sent
([iOS Live Activity](/patterns/mobile/ios-live-activity)).

## The client

`PushClientProvider` provides `client.push`, which a component reads with `usePushClient()`:

- `enable()` asks the device's permission, only ever from the person's own action (a switch, a button), registers it
  and tells the server; `disable()` forgets it. `enable({ label })` names the device in the person's list (by default
  the browser's platform). A browser subscribed before the app used push-web counts as registered.
- `isCurrent(device)` answers whether a device from `GET /api/push`'s `devices` (each carries its `kind` and
  `tokenHash`) is this one, so a page can mark "This device".
- `onTap(handler)` hears each tapped notification after its page opens: `{ url, action, input, data }`, with the button
  tapped and the text a reply typed. A tap opens only one of the app's own paths, never another site.
- Every sign-out forgets this device on the server first, while the session still holds, so the next person on a shared
  browser or phone gets none of the last person's notifications. When that fails (offline), the sign-out says so and
  **Try again** retries it.

The settings section, `push.web.settings.section`, turns this device on or off, lists the kinds from
`config.push.kinds`, text shown or not, quiet hours, and the devices that get notifications. Place it in the account
settings:

```js
// config/public.js
config.push = {
  kinds: [{ id: "message", label: "New messages" }, { id: "mention", label: "Mentions" }],
  android: { channels: [{ id: "messages", name: "Messages", importance: 4 }] }
};
```

```js
// src/placement.js
addPlacement({
  id: "push.settings",
  target: "account-settings:sections",
  kind: "component",
  surfaces: ["account"],
  order: 350,
  componentToken: "push.web.settings.section",
  props: { value: "push", title: "Notifications" }
});
```

`users-web` gives the `push` section its icon and its line in the list ("Notifications on your phones and browsers").

### The service worker

A browser receives web push through JSKIT's service worker, `/jskit-sw.js`, which the server serves with
`Service-Worker-Allowed: /` and `Cache-Control: no-cache`. It shows each notification and opens its page; it caches
nothing. It sets the app icon's count from a notification's `badge` where the browser can (`setAppBadge`), and shows
the icon and badge image an app's own worker names before loading it:

```js
// public/sw.js
self.JSKIT_PUSH = { icon: "/icons/icon-192.png", badge: "/icons/badge-72.png" };
importScripts("/jskit-sw.js");
```

 An app that needs a worker of its own (an offline page, cached build files) writes it at its site's root, sets
`config.push.serviceWorker` to its path, and loads JSKIT's first:

```js
// public/sw.js
importScripts("/jskit-sw.js");
```

### Inside the app

Install `@capacitor/push-notifications@^9.0.2` and run `npx cap sync`. iOS needs the Push Notifications capability
(`aps-environment` in the entitlements, as the iOS pattern shows) and Android a Firebase project's
`google-services.json` in `android/app/`. Android's channels are created from `config.push.android.channels` before
the device registers. A notification's buttons on iOS and Android come from the action set (`category`) the app's own
native project declares.

## Routes

Signed in, each running its action on the caller's own rows: `GET /api/push` (the public key, the services the server
sends to, the devices and the settings), `POST /api/push/devices`, `POST /api/push/devices/forget`,
`DELETE /api/push/devices/:id` and `PUT /api/push/settings`. A browser's endpoint must be a known push service's
(Google's, Mozilla's, Apple's or Microsoft's), over HTTPS on its default port, with no credentials, or it is refused
(400, `push.device.endpointRefused`), so the server never POSTs to an address someone chose. A browser subscription
moves to another account only with its own keys (otherwise 409, `push.device.taken`); a phone's token moves to whoever
signs in on that phone.
