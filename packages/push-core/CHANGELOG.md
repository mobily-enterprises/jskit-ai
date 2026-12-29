# Changelog

## Unreleased

## 0.1.53 - 2026-12-29

- A device token that moves to the caller from another person now makes room as a new device does, so the caller keeps at most 20 devices, the oldest going (it skipped the trim and could pass 20). Devices made in the same instant are listed later id first.
- Turned-off kinds longer than 2000 characters joined (what `push_settings.kinds_off` holds) are refused with 400 `push.settings.kindsOffTooLong` on the `kindsOff` field, instead of failing the write.
- A shorter wait heard from a push service never shortens a longer one another server already wrote to `push_pauses`: the end only moves later.
- A person's first settings saved through two servers or tabs at once both answer: the save whose insert loses runs again and patches the winner's row, where PostgreSQL answered a unique-key error.
- A request to Apple, Google or a browser's push service with no answer within 10 seconds fails that device's send (`failed`, "<service> did not answer within 10000 ms") instead of holding `push.send` and every later batch forever; the APNs stream is cancelled. Each sender takes `timeoutMs`. A 503 from APNs (ServiceUnavailable, Shutdown) now holds back sends as a 429 does, as this changelog already said, instead of counting a failure against each device, which forgot healthy iOS devices after five sends during an outage.

## 0.1.52 - 2026-12-23

Entries of the releases up to 0.1.52. Those releases did not date their entries, so they are not split by version.

- A "slow down" answer (429 or 503 with its wait) from Apple, Google or a browser's push service now holds back every server of the app, not only the one that heard it: the wait is kept in the new `push_pauses` table (one row per kind), which each server reads once per send. Run `npm run db:migrate` for it. A device's failure count is now added in the database (`failures = failures + 1`), so failures that two sends record at once, on one server or two, all count, and the fifth in a row forgets the device on whichever server sends it.
- Code that takes a clock (`now`, `clock`) reads `Date.now()` at each call by default instead of keeping the function it found when it was made, so node:test's mock timers, which replace `Date` later, reach objects made before the mock.
- `web-push` is loaded at the first web push send, not as the server starts, where it added about 110–130 ms to every start of an app, sent or not.
- `push.sendEach(notifications)` sends several notifications, each to its own people with its own fields, in the same statements as one `push.send`, and answers their outcomes summed. A notification's `hiddenBody` is shown in place of `body` to a person who hides text (it was empty). `GET /api/push`'s devices carry their `tokenHash`, so a client can tell which is this one.
- Its migrations declare `"after": ["@jskit-ai/users-core"]`: they create a key to `users` with their tables, and ran before users-core created it on a new database (path order), which MySQL and PostgreSQL refuse.
- Quiet hours with one end are refused with the empty end in `details.fieldErrors` (`quietFrom` or `quietTo`, codes `push.settings.quietFromRequired` and `push.settings.quietToRequired`), so the field shows it. The refusals of a browser subscription, an unknown push service and an unknown time zone now say what the person can do.
- The manifest's `jskit.capabilities.requires` lists `runtime.env` and `runtime.logger`, which `PushFeature` requires; without them an app's server stopped at start-up.
- A deleted account's devices and settings are forgotten on `account.deleting`.
- `push.updateLiveActivity({ token, environment, event, data, ... })` updates or ends an iOS Live Activity through APNs' `liveactivity` push type; logged outside production.
- New package: the `push.core` capability (`PushFeature`). A registry of people's devices (`push_devices`: web push subscriptions, APNs and FCM tokens), each person's notification settings (`push_settings`), and `push.send()`, which reaches every device of the people it names through web push (VAPID, `web-push` 4.0.0), APNs (HTTP/2 with a `.p8` key) or FCM HTTP v1 (a service account), honours each person's settings, forgets gone devices and logs instead of sending outside `APP_ENV=production`. Routes for the signed-in person's devices and settings under `/api/push`. Run `npm run db:migrate` for its two tables.
