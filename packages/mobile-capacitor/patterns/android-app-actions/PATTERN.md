---
id: mobile/android-app-actions
title: Android app shortcuts and widget
summary: App icon shortcuts (static and from the screens) and a Home Screen widget fed by the shared store.
keywords: android, app actions, app shortcuts, appwidget, home screen, mobile, quick actions, shortcuts, widget
requires: @jskit-ai/mobile-capacitor, @capawesome/capacitor-app-shortcuts, capacitor-widget-bridge, @capacitor/android
---

# Android app shortcuts and widget

## Use when

Use this pattern for actions on the app's icon (a long press, Google Assistant's app actions) and a Home Screen widget
showing something from the app.

## Do not use when

Do not use it for actions that need the server without opening the app.

## Product decisions

Choose the static shortcuts, the dynamic ones the screens set, the widget's content and the pages taps open.

## Framework APIs

```bash
npm install @capawesome/capacitor-app-shortcuts@^8.0.3 capacitor-widget-bridge@^9.0.0
npx cap sync android
```

Static shortcuts: `res/xml/shortcuts.xml`, and in `AndroidManifest.xml` inside the main activity
`<meta-data android:name="android.app.shortcuts" android:resource="@xml/shortcuts" />`. Each opens the app's own scheme,
which launch routing turns into a route. Dynamic shortcuts come from the screens through `mobile.appShortcuts.set([{
id, title, path }])` (the `client.mobile` capability); tapping one opens its `path`, an app path only. The same call
sets iOS's Home Screen quick actions.

The widget: `SummaryWidget.kt`, its `res/xml/summary_widget_info.xml` and `res/layout/summary_widget.xml`, declared in
the manifest:

```xml
<receiver android:name=".SummaryWidget" android:exported="false">
    <intent-filter><action android:name="android.appwidget.action.APPWIDGET_UPDATE" /></intent-filter>
    <meta-data android:name="android.appwidget.provider" android:resource="@xml/summary_widget_info" />
</receiver>
```

and named in `config/public.js` so writes reload it:

```js
config.mobile = { ...config.mobile, sharedStore: { group: "group.com.example.app", androidWidgets: ["com.example.app.SummaryWidget"] } };
```

The screens write with `mobile.sharedStore.set("summary", { title, unread })`, as on iOS.

## Example files

`example/android/app/src/main/res/xml/shortcuts.xml`, `res/xml/summary_widget_info.xml`,
`res/layout/summary_widget.xml` and `java/com/example/app/SummaryWidget.kt`. Replace `com.example.app`,
`group.com.example.app` and `exampleapp`; add `shortcut_new_message` to `res/values/strings.xml`.

## Variation points

Shortcuts, the widget's layout and content, and the pages taps open.

## Invariants

- Shortcuts and the widget open only the app's own pages, through its scheme or `path`.
- The widget reads only the shared store; it never calls the server.

## Verification

On an Android phone: long-press the icon for each shortcut, add the widget, change its content in the app and see it
reload, tap it.

## Avoid

- a shortcut that opens another site or app
- network requests from the widget
