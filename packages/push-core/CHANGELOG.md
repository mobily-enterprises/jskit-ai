# Changelog

## Unreleased

- Code that takes a clock (`now`, `clock`) reads `Date.now()` at each call by default instead of keeping the function it found when it was made, so node:test's mock timers, which replace `Date` later, reach objects made before the mock.
- `web-push` is loaded at the first web push send, not as the server starts, where it added about 110–130 ms to every start of an app, sent or not.
- `push.sendEach(notifications)` sends several notifications, each to its own people with its own fields, in the same statements as one `push.send`, and answers their outcomes summed. A notification's `hiddenBody` is shown in place of `body` to a person who hides text (it was empty). `GET /api/push`'s devices carry their `tokenHash`, so a client can tell which is this one.
- Its migrations declare `"after": ["@jskit-ai/users-core"]`: they create a key to `users` with their tables, and ran before users-core created it on a new database (path order), which MySQL and PostgreSQL refuse.
- Quiet hours with one end are refused with the empty end in `details.fieldErrors` (`quietFrom` or `quietTo`, codes `push.settings.quietFromRequired` and `push.settings.quietToRequired`), so the field shows it. The refusals of a browser subscription, an unknown push service and an unknown time zone now say what the person can do.
- The manifest's `jskit.capabilities.requires` lists `runtime.env` and `runtime.logger`, which `PushFeature` requires; without them an app's server stopped at start-up.
- A deleted account's devices and settings are forgotten on `account.deleting`.
- `push.updateLiveActivity({ token, environment, event, data, ... })` updates or ends an iOS Live Activity through APNs' `liveactivity` push type; logged outside production.
- New package: the `push.core` capability (`PushFeature`). A registry of people's devices (`push_devices`: web push subscriptions, APNs and FCM tokens), each person's notification settings (`push_settings`), and `push.send()`, which reaches every device of the people it names through web push (VAPID, `web-push` 4.0.0), APNs (HTTP/2 with a `.p8` key) or FCM HTTP v1 (a service account), honours each person's settings, forgets gone devices and logs instead of sending outside `APP_ENV=production`. Routes for the signed-in person's devices and settings under `/api/push`. Run `npm run db:migrate` for its two tables.
