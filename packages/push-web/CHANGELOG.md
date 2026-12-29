# Changelog

## Unreleased

## 0.1.66 - 2026-12-29

- The notifications section's "Notifications on this device" switch is on only while the server still lists this device (`isCurrent` over `GET /api/push`'s devices): removing this device's own row from the list turns the switch off, where it stayed on though no notification would arrive.

## 0.1.65 - 2026-12-23

Entries of the releases up to 0.1.65. Those releases did not date their entries, so they are not split by version.

- A tapped notification opens its page in the app's open window even when the browser refuses to focus it (no user activation): `/jskit-sw.js` posts `jskit-push-tap` all the same, where the refusal ended the tap.
- `/jskit-sw.js` shows the icon and badge image an app's worker sets in `self.JSKIT_PUSH = { icon, badge }` before loading it, and sets the app icon's count from a notification's `badge` (`setAppBadge`; 0 clears it) where the browser can. `enable({ label })` names the device. `isCurrent(device)` answers whether a device from `GET /api/push` is this one. A browser subscribed before the app used push-web is found by its push manager subscription, so it shows as on.
- The notifications section (`PushSettingsSection`, its state in `usePushSettings`) keeps its form on screen and the person's unsaved edits when the device switch is turned or a device is removed; only the first load shows the skeleton. A failed save reads "Your notification settings weren't saved. Try again." and a failed removal "{label} wasn't removed. Try again." (they read "didn't load"), in the shell's snackbar rather than an alert pushing the form down. Each device row and the empty list carry the notifications icon. A quiet hours end the server refuses shows beside that field. Remove sends one request however often it is pressed, and Remove, Save ("Saving…") and the device switch stay focusable while they run (`v-pending`).
- The manifest marks `push.core` install-time only (`jskit.capabilities.installRequires`): the client calls push-core's routes and no server feature of push-web requires it, so start-up no longer logs it as a requirement no feature has.
- New package: the `client.push` capability (`PushClientProvider`). Registers this browser through JSKIT's own service worker (`/jskit-sw.js`, served by `PushWebFeature`) or this phone through `@capacitor/push-notifications` ^9 (an optional peer) with `@jskit-ai/push-core`, asks permission only from the person's own action, opens a tapped notification's own page and tells the app's `onTap` handlers, forgets this device before every sign-out, and provides the account settings section `push.web.settings.section`.
