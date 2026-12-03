---
id: mobile/ios-widget
title: iOS widget
summary: A WidgetKit Home Screen widget fed by what the app's screens write to a shared store.
keywords: app group, home screen, ios, iphone, mobile, shared store, widget, widgetkit
requires: @jskit-ai/mobile-capacitor, capacitor-widget-bridge, @capacitor/ios
---

# iOS widget

## Use when

Use this pattern when a glance at the Home Screen should show something from the app (unread messages, today's next
booking, a balance) without opening it.

## Do not use when

Do not use it for anything that must be live to the second (a Live Activity is for that), or for private content on a
shared device.

## Product decisions

Choose what the widget shows (a small JSON value), its sizes, and the page a tap opens (`widgetURL`, the app's scheme).

## Framework APIs

```bash
npm install capacitor-widget-bridge@^9.0.0
npx cap sync ios
```

In Xcode, add a Widget Extension target (`SummaryWidget`) to the app's committed `ios/App` project, and give both the
app and the extension the App Groups capability with the same group. Set the group in `config/public.js`:

```js
config.mobile = { ...config.mobile, sharedStore: { group: "group.com.example.app" } };
```

The screens write with `mobile.sharedStore.set(key, value)` (the `client.mobile` capability): JSON, at most 64 KB a
value, refused above, into the group's UserDefaults; each write asks every widget to reload. On the web it does
nothing. The widget reads the same key with `UserDefaults(suiteName:)`.

## Example files

`example/ios/App/SummaryWidget/SummaryWidget.swift` (the widget: provider, view and configuration) and
`example/src/widgetSummary.js` (what the screens call). Replace `group.com.example.app` and `exampleapp`.

## Variation points

The value's shape, the widget's sizes and views, and the page a tap opens.

## Invariants

- The widget reads only the shared store; it never calls the server.
- The app and the widget share one App Group, named in `config.mobile.sharedStore.group`.
- Values stay small: the store refuses more than 64 KB.

## Verification

On an iPhone: add the widget, change what it shows in the app, see it update; tap it and land on the page it names.

## Avoid

- network requests from the widget
- a second App Group, or different groups for the app and the widget
- secrets or tokens in the shared store
