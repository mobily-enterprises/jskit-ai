---
id: mobile/ios-share-extension
title: iOS share extension
summary: Let people share files, images, links and text from other apps into a JSKIT iOS app, arriving as an upload.
keywords: app group, extension, ios, iphone, mobile, share, share sheet, upload
requires: @jskit-ai/mobile-capacitor, @capgo/capacitor-share-target, @capacitor/ios
---

# iOS share extension

## Use when

Use this pattern when people should be able to pick the app in iOS's share sheet (from Photos, Files, Mail, Safari) and
have what they shared arrive in the app, usually in an upload field. Android needs no extension: the
`mobile/android-application` pattern's `SEND` intent filters do it.

## Do not use when

Do not use it for a web-only app, or when nothing in the app takes files or text from outside.

## Product decisions

Choose the App Group id (`group.<bundle id>`), the types the app accepts (the activation rule in the extension's
`Info.plist`), and the app's page that takes a share (`config.mobile.shareIn.path`, such as `/uploads/shared`).

## Framework APIs

Install the plugin and sync:

```bash
npm install @capgo/capacitor-share-target@^9.0.0
npx cap sync ios
```

In Xcode, add a target (File → New → Target → Share Extension) named `ShareExtension` to the app's committed `ios/App`
project, and give both the app and the extension the App Groups capability with the same group. Replace the extension's
generated files with this pattern's `example/ios/App/ShareExtension/` (`ShareViewController.swift`, `Info.plist`,
`ShareExtension.entitlements`), with the app's own App Group id and URL scheme (`config.mobile.auth.customScheme`).
Set the same group for the plugin in `capacitor.config.json`:

```json
{ "plugins": { "CapacitorShareTarget": { "appGroupId": "group.com.example.app" } } }
```

The extension copies each shared file into the App Group, writes what was shared under `share-target-data` in the
group's UserDefaults, and opens the app with `<scheme>://share`. When the app becomes active the plugin reads it, and
`@jskit-ai/mobile-capacitor`'s share inbox (`client.mobile-share-in`) keeps it and opens
`config.mobile.shareIn.path`. That page's component calls `takeShared()`, which answers `{ title, texts, files }`
(`files` are `File` objects) once, and hands the files to its upload field, which checks and uploads them as any other.

```js
// config/public.js
config.mobile = { ...config.mobile, shareIn: { path: "/uploads/shared" } };
```

## Example files

`example/ios/App/ShareExtension/ShareViewController.swift` (JSKIT's own Swift, no dependency),
`example/ios/App/ShareExtension/Info.plist` (up to ten files or images, one movie, text and one web link) and
`example/ios/App/ShareExtension/ShareExtension.entitlements` (the App Group). Replace `group.com.example.app` and
`exampleapp` directly.

## Variation points

The activation rule (which types and how many), the App Group, the URL scheme and the app's page for shares.

## Invariants

- The app and the extension share one App Group; the plugin's `appGroupId` names it.
- Shared files are copied into the group, never read from the sharing app's own storage after the extension ends.
- What arrives is uploaded through the app's ordinary upload fields and their checks.

## Verification

On an iPhone: share a photo from Photos, a PDF from Files and a link from Safari to the app; each opens the app's share
page with what was shared, and the upload field takes it. Share a type the activation rule excludes: the app is not
offered.

## Avoid

- a second App Group, or none, between the app and the extension
- reading the shared files from their original location
- an upload path for shared files that skips the field's own checks
