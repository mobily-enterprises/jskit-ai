# @jskit-ai/push-core

Notifications to people's browsers and phones, on the server: one device registry, one send call that reaches every
device through its own service (web push, Apple's APNs, Google's FCM), and each person's notification settings.
`@jskit-ai/push-web` registers devices and shows the settings on the client.

## Package shape

`PushFeature` provides `push.core` and owns two `user`-owned tables, created by its migrations
(`npm run db:migrate`):

- `push_devices`: a person's devices, each a browser subscription or an APNs or FCM token, unique per kind; at most 20
  a person, the oldest going.
- `push_settings`: the kinds a person turned off, whether text shows, and quiet hours in their time zone.

## Sending

```js
// requires: { push: "push.core" }
await push.send({ userIds: [authorId], kind: "message", title: "Ada", body: "Lunch?", url: "/chats/7", group: "chat-7", badge: 3 });
```

A send reads the people's devices and settings in a few statements whatever their number, skips a kind someone turned
off or their quiet hours, sends a title alone to someone who hides text, forgets a device its service no longer knows
(or after five failures in a row), and pauses a sender its service throttles. It answers
`{ devices, sent, gone, failed, skipped, logged }`.

Only `APP_ENV=production` sends; development, test and staging log each send ("push notification") and send nothing.

## Settings

Each sender is on when all of its settings are set:

- web push: `PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY`, `PUSH_VAPID_SUBJECT` (`mailto:` or an `https:` address);
- APNs: `PUSH_APNS_KEY` (the `.p8` key's text), `PUSH_APNS_KEY_ID`, `PUSH_APNS_TEAM_ID`, `PUSH_APNS_TOPIC` (the bundle id);
- FCM: `PUSH_FCM_SERVICE_ACCOUNT` (the service account's JSON key).

Some of a sender's settings without the rest stop startup, naming the missing ones.

## Routes

Signed in, each running its action on the caller's own rows: `GET /api/push`, `POST /api/push/devices`,
`POST /api/push/devices/forget`, `DELETE /api/push/devices/:id`, `PUT /api/push/settings`.

The guide's [Push notifications](https://mobily-enterprises.github.io/jskit-ai/guide/app-extras/push-notifications) page
covers the rest.
