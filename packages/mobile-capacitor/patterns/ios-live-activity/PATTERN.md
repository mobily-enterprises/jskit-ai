---
id: mobile/ios-live-activity
title: iOS Live Activity
summary: A Live Activity on the Lock Screen and in the Dynamic Island, started by the app and updated by the app or the server.
keywords: activitykit, dynamic island, ios, iphone, live activity, lock screen, mobile, push
requires: @jskit-ai/mobile-capacitor, @capgo/capacitor-live-activities, @jskit-ai/push-core, @capacitor/ios
---

# iOS Live Activity

## Use when

Use this pattern for something happening now that the person follows for minutes or hours: a delivery, a ride, a
match, a timer, a long job.

## Do not use when

Do not use it for lasting information (a widget is for that), or for anything that lasts more than about eight hours.

## Product decisions

Choose what the activity shows on the Lock Screen and in the Dynamic Island (its JSON layout and data), when it starts
and ends, and whether the server updates it.

## Framework APIs

```bash
npm install @capgo/capacitor-live-activities@^2.0.0
npx cap sync ios
```

Follow the plugin's iOS setup in its README: a Widget Extension target named `LiveActivities` (iOS 16.1 or later), the
App Groups capability on the app and the extension, `NSSupportsLiveActivities` in the app's `Info.plist`, the
`CapgoLiveActivitiesShared` library linked into the extension, the plugin's `CapgoLiveActivityWidget.template.swift`
copied in with the App Group set, and the Push Notifications capability on the app for server updates. This pattern's
`LiveActivitiesBundle.swift` is the extension's entry point.

From the screens, `mobile.liveActivities` (the `client.mobile` capability): `supported()`, `start({ layout,
dynamicIslandLayout, data })` answering the activity's id, `update(id, data)`, `end(id, data)`, and `pushTokens()`.
From the server, with the token the app sent and push-core's APNs settings:

```js
await push.updateLiveActivity({ token, environment: "production", event: "update", data: { title, minutes: 2 } });
await push.updateLiveActivity({ token, event: "end", data: { title, minutes: 0 }, dismissAt: Date.now() + 60_000 });
```

Each update replaces the activity's whole `data`. Outside `APP_ENV=production` the server logs it and sends nothing.

## Example files

`example/ios/App/LiveActivities/LiveActivitiesBundle.swift` and `example/src/deliveryActivity.js` (a layout, starting
the activity and sending its push token to an app route of its own, then again from `mobileRuntime.onResume` whenever
ActivityKit has given a new one).

## Variation points

The layout, the data, the start and end moments, and whether the server updates it.

## Invariants

- Each update carries every value the layout reads.
- The push token is sent to the server again whenever it changes; ActivityKit gives it after start.
- Server updates go through push-core, which follows `APP_ENV`.

## Verification

On an iPhone: start the activity, see it on the Lock Screen and in the Dynamic Island, update it from the app and from
the server, end it.

## Avoid

- updates that send part of the data
- polling the server from the activity (it cannot)
- an activity that never ends
