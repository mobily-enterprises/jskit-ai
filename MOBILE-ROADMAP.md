# JSKIT Mobile Roadmap

## Purpose

JSKIT apps ship to the App Store and Google Play as real apps: Capacitor 9,
the web screens bundled in the app (`webDir`, never `server.url`), and around
them the platform's own way of doing each thing (sign-in, the session,
purchases, notifications, the camera and files, sharing, links, widgets, Live
Activities, App Intents and the back button). Everything that isn't one app's
own goes into JSKIT, so every JSKIT app gets it. Mercbot is the first app on it.

This file replaces the earlier Android-first roadmap, whose stage 1 (the
`config.mobile` contract, launch routing, auth callback completion and the
Android pattern) is done. The plan that carries the work, item by item, is the
session plan "JSKIT real iOS and Android apps (Capacitor 9)".

## Hard Boundary

Always keep these true unless the roadmap is explicitly changed:

- JSKIT remains a server + web UI platform.
- JSKIT mobile support does not mean a native UI abstraction layer.
- JSKIT mobile support does not mean a React Native equivalent.
- JSKIT mobile support does not create a second route system.
- Mobile launch URLs must normalize into normal JSKIT router paths.
- iOS and Android are both targets, on one Capacitor major (9).

## The owner's decisions

- **Capacitor 9**, every Capacitor package of an app on that major.
- **Established plugins behind JSKIT's own interface.** Official
  `@capacitor/*` where one exists, otherwise Capgo's and Capawesome's public
  plugins, each pinned to the line JSKIT supports (`jskit check`'s
  `capacitor/plugins`). JSKIT writes no native plugin; apps never import one.
  JSKIT's own native code appears only in the optional extras' patterns (the
  share extension, widgets, Live Activities, App Intents), in each app's
  project.
- **The server decides.** Device plugins only collect (a token, a signed
  transaction, an identity token, a file). JSKIT's own server code issues and
  revokes app tokens and confirms every purchase with Apple's and Google's
  servers, with no third-party purchase service.
- **Web pays with its own provider; the apps pay through the stores.** A
  confirmed store purchase grants into `payments-core`'s subscription access
  and credits, the same grant wherever bought; a store refund takes it back,
  even when spent.
- **Each app commits its `ios/` and `android/` projects.** Signing material
  stays in the build service's secrets; iOS builds run on a cloud Mac.
- **Live updates are self-hosted**: signed bundles from the app's own server;
  store releases only for native changes.

## Stages

1. **Prototype (about a week), on real phones:** iOS and Android apps from the
   package, native sign-in onto a Keychain or Keystore token session, live
   updates and a WebSocket on that session, one native notification. It
   proves the session design before anything depends on it.
2. **Foundations:** the app runtime, the plugin interface and the iOS pattern;
   `serverUrl()`; the native session; native sign-in and Sign in with Apple;
   streams, sockets and signed links.
3. **The rest:** notifications; store purchases; camera, photos and files;
   links; the platform extras' patterns; account deletion inside the app;
   enforcement (lint, `jskit check` and an app-like browser test target);
   self-hosted live updates.

## Done

- `config.mobile` with its `ios` section, launch routing, auth callback
  completion, the Android and iOS patterns.
- Capacitor 9 throughout, with `jskit check` and `jskit update` refusing an
  app on Capacitor 7 or 8 until it migrates.
- The device plugin interface (`appShell`), the back stack, resume and pause,
  the splash screen, `jskit build --mobile`, and the native version floor with
  its "please update" screen.

## What Must Never Happen

- no second route system for mobile
- no scattered direct Capacitor or plugin calls in feature packages or apps;
  each goes through JSKIT's interface
- no fake promise that JSKIT is a native UI framework
- no live update that changes the app's reviewed purpose or reaches native code
  the reviewed binary does not have
- no claim of broad mobile support before one real app ships through it on
  both stores
