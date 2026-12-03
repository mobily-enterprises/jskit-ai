---
id: mobile/ios-app-intents
title: iOS App Intents and Shortcuts
summary: App Intents that Siri, Shortcuts and Spotlight run, answered from the shared store or opening one of the app's pages.
keywords: app intents, ios, iphone, mobile, shortcuts, siri, spotlight
requires: @jskit-ai/mobile-capacitor, capacitor-widget-bridge, @capacitor/ios
---

# iOS App Intents and Shortcuts

## Use when

Use this pattern when people should reach a few of the app's actions by voice, from the Shortcuts app or from
Spotlight: a quick answer ("how many unread?") or opening a page ("new message").

## Do not use when

Do not use it for actions that need the server and the person's session from outside the app; an intent here answers
from the shared store or opens the app.

## Product decisions

Choose the few intents, their phrases, and for each whether it answers from the shared store or opens a page.

## Framework APIs

App Intents are Swift in the app's own target, in the committed `ios/App` project; no plugin is involved. An intent
that answers reads the same App Group the widget pattern uses (`config.mobile.sharedStore.group`, written by
`mobile.sharedStore.set`), so give the app target the App Groups capability. An intent that opens a page opens the
app's own scheme (`config.mobile.auth.customScheme`), which `@jskit-ai/mobile-capacitor`'s launch routing turns into an
ordinary route.

## Example files

`example/ios/App/App/Intents/UnreadCountIntent.swift` (an answering intent and an opening one) and
`ExampleShortcuts.swift` (the `AppShortcutsProvider` with their phrases). Replace `group.com.example.app` and
`exampleapp`.

## Variation points

The intents, their phrases and titles, and the pages they open.

## Invariants

- An intent reads only the shared store, or opens one of the app's own pages.
- Opened pages arrive through launch routing, like any link.

## Verification

On an iPhone: ask Siri each phrase, run each from the Shortcuts app, find them in Spotlight.

## Avoid

- server calls from an intent without the app
- an intent that opens another site or scheme
