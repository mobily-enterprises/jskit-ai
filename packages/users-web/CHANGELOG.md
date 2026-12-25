# Changelog

## Unreleased

- The Delete account section (`users.web.account.delete`) emits `refused` with `{ status, code, message, field, error }` for each refusal (the server's, a wrong password's included), which a placement's props reach as `onRefused`; `useDeleteAccount` takes the same as its optional `refused` option. The refusal still shows beside the password or in the snackbar as before.
- A `returnTo` naming any account settings section (`/account/preferences`, or the same path on another of the app's origins) is ignored like one naming `/account` itself, so the settings' close and Done leave the settings for the app's start instead of landing on another section.
- Account settings feedback and the settings' load error are shown in the language active when they show: the runtime hands http-web message keys, so a language switched while the settings stay open (from `useAccountLocale()`) no longer leaves "Profile updated." and the other save, removal and load messages in the language the page opened in.
- Reading the settings again (window focus, `account.settings.changed`) no longer pushes the page down: its progress bar lies over the top of the settings instead of being inserted above them.

## 0.2.177 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.177. Those releases did not date their entries, so they are not split by version.

- Account settings look lighter by default, at every width: the account's name is title-medium (it was headline-small), each section's row is led by its icon alone in `on-surface-variant`, 56dp tall or 64dp with its summary (it was a tonal tile in a 72dp row), the open row's pill holds its icon and bold label in `on-secondary-container`, the open section's heading is its icon and its title in title-medium (it was a tile and title-large), and its form is drawn flat on the surface: inside it `ProfileClientElement` defaults to its plain surface instead of a bordered card. `ProfileClientElement` puts the avatar and its actions on one line, the fields under them, and no longer shows "Preview size: 64 px" under the avatar (the messages `jskit.users.accountSettings.profile.previewSizePrefix` and `previewSizeSuffix` are gone). The pattern's Preferences section sets its fields two to a row, so each label shows whole.
- The settings' look is the app's to set through its Vuetify defaults, as it sets Vuetify's own components: the named parts `AccountSettingsHeader`, `AccountSettingsList`, `AccountSettingsListItem`, `AccountSettingsForm` and `ProfileClientElement` take their props from `defaults.<Name>` (the pattern lists each part's props), and a part's sub-defaults reach the Vuetify components inside it.
- The language field shows a saved locale's name when the list doesn't offer it, with JSKIT's default list too: an account saved as "en" (the server's default) showed the bare code "en" beside options such as "English (US)". It is offered as "English" after them.

- On expanded and large windows, account settings lead with their way out in the top app bar, as on phones: a close (X) labelled "Close", which leaves the settings in one step for the page they were opened from, or, opened from a pasted link with no page before them, for the link's `returnTo`, else the app's start. The only way out there was a small Done action at the bar's far end, with nothing at its start. Beside the list the settings are one screen (`ShellListDetail`'s new `in-place`): its rows switch the section in place, as tabs do (each replaces the address), the screen's close stays the bar's over the open form's Cancel, and the browser's Back also leaves in one step. Done shows only where Up can't go back (no parent, or a returnTo on another origin). Phones are unchanged. `accountSettings.browser.test.js` opens the settings from a page and from a pasted link, moves between sections on a wide window and leaves by the bar and by Back.

- The account settings' profile section (the `users/account-settings` pattern) and `ProfileClientElement` offer replacing and removing the profile picture only when the settings' `profile.avatar.mode` is `"upload"`, the app's `users.avatars` (an absent mode is `"upload"`, as before); without a picture or Gravatar they show the person's initials.
- The Security section says "Your email address isn't confirmed." with **Send a confirmation link** when the account's address is unconfirmed (`emailConfirmed: false`), and shows the link itself in development.
- A Security section, `users.web.account.security`, changes the password from the account settings: the current password, the new one twice, field refusals beside their fields, other sessions signed out (said only when the provider did). The app places it at `account-settings:sections` with `value: "security"` and `usesSharedRuntime: true`; it explains instead when the account has no password or password sign-in is off.
- An account settings section gets its placement's own props (all but `value`, `title`, `icon`, `summary` and `usesSharedRuntime`, which the account settings read), beside `runtime`: `storeSubscriptions: false` on `users.web.account.delete`'s placement now reaches it, where 0.2.119 dropped it.
- The account deletion section draws its buttons with the app's UI kit (`useShellUi()`'s Button), as JSKIT's sign-in screens do: Delete account and the confirmation in the danger tone, Cancel as text. An app that provides its own kit gets its own buttons there; the confirmation still stays focusable and reads "Deleting your account…" while it runs.
- The account deletion section (`users.web.account.delete`) leaves out its store subscriptions notice with `storeSubscriptions: false` in its placement's `props`, for an app that sells no subscriptions.
- The avatar picture beside the account's name in Settings has an empty `alt`: it is decorative beside the name, which a screen reader already reads.
- The account deletion section (its state in `useDeleteAccount`) asks an account with an authenticator app for its code (`auth-web`'s `SecondFactorDialog`) and then deletes it; before, it showed the server's request for a code with no way to give one. A wrong password shows beside the password field, which takes focus when the form opens; Confirm sends one request however often it is pressed and reads "Deleting your account…" while it runs; an Apple sheet that fails or is closed shows the server's words rather than the sheet's; Cancel forgets the password and any refusal. A refusal other than the password's shows in the shell's snackbar rather than an alert above the buttons, and Delete account carries the delete icon.
- `users.web.account.delete`, the account settings section that deletes the account (with the store subscriptions notice and, inside the app, a fresh Apple authorization code from the phone's sheet), and the `delete-account` section's icon and summary.
- The account settings know `push-web`'s section, `push`: its icon (`$notifications`) and its line in the list, "Notifications on your phones and browsers" (`jskit.users.accountSettings.summary.push`).
- The open section's row in the account settings section list carries Material 3's active indicator, the `secondary-container` pill as tall as the row, with its icon and bold label in `on-secondary-container`, which no other row has; the icon stands out of the pill at least 3:1 for any seed, in light and dark. With `AccountSettingsListItem`'s `iconTile` (off by default), the open section's tile is filled `primary` with its icon in `on-primary`, and every other row's stays `primary-container` with its icon in `on-primary-container`. `primary-container` shares the pill's tone (90 in light, 30 in dark), so it would show on the pill only where a seed's hues differ (1.01:1 for the default seed in light); `primary` (40, 80 in dark) stands out of it at least 3:1 for any seed, in light and dark. In 0.2.140 the open section's tile had no fill of its own and its icon was in `on-secondary-container`, so the tile disappeared into the pill (#504). The `users/account-settings` pattern says the same.
- Account settings' forms follow the guide's edit-form rule (#504). **Behaviour change:** leaving a section's form with edits the person has not saved asks first: its close, Done, another section and the browser's Back open a "Discard unsaved changes?" dialog (Keep editing stays; Discard gives the form its saved values back and goes on; new message keys `jskit.users.accountSettings.discard.title`, `.text`, `.keepEditing` and `.confirm`), and closing or reloading the tab asks through the browser. The runtime answers `hasUnsavedEdits` and `discardEdits()` for its three forms, and each of `profile`, `preferences` and `notifications` its own `hasUnsavedEdits` (a ref; http-web's new `useAddEdit()` `hasUnsavedEdits`). The `users/account-settings` pattern's Profile, Preferences and Notifications sections are edit forms: each calls shell-web's `useShellPageClose()`, so the bar's Up arrow is its close (X), Cancel, which leaves for the list (Sign-in methods, no form, keeps the arrow), and its Save says what it saves (**Save profile**, **Save preferences**, **Save notifications**) and stays off until a field changes. Upgrading: an app's copy of the pattern's sections keeps working and already asks before unsaved edits are left; copy the sections' `useShellPageClose()` call and their Save's `label` and `disabled` for the close and the named Save that waits for a change. The question names the section ("Your changes to Profile will be lost."), its text 16dp under its headline. The section list's account header shows the account as saved (the runtime's new `account.saved` and `account.initials`), not the name the person is typing. On an expanded or large window, the list's own page (`/account`, the first section beside the list) draws the same bar as that section's page: the close (X) as the way out and no Done, where it had Up to the list's parent.
- Each entry of the account settings section list is headed by its icon, on every window (in `on-surface-variant`, or on a tonal tile with `AccountSettingsListItem`'s `iconTile`). An `account-settings:sections` placement names its icon in `props.icon`, an icon alias such as `"$mail"`; users-web's own sections have theirs (Profile `$person`, Preferences `$tune`, Notifications `$notifications`, Sign-in methods `$key`) and any other section without one has the settings icon, so an app that names none sees an icon on every entry. Under its title each entry says what the section holds, the link's accessible description: a placement names it in `props.summary` (plain text, a message key or `{ key, fallback }`), users-web's own sections have theirs (new message keys `jskit.users.accountSettings.summary.profile`, `.preferences`, `.notifications` and `.signInMethods`), and any other section without one shows its title alone. Where the list is alone, on compact and medium windows, each entry ends in a chevron, as it opens a page. `resolveAccountSettingsSections()` and `normalizeAccountSettingsSectionEntry()` answer each section's `icon` and `summary` (#504).
- The account settings section list is headed by the account: its avatar in `primary-container` with the account control's initials (auth-web's `personInitials`, so one letter for a one-word name), its name in `text-title-medium` and its email (`data-testid="account-settings-account"`), on every window, lined up with the list's icons and, on a phone, with the page's margin. The line of copy above the list ("Global profile, preferences, notifications, and account controls.") is gone, and with it the message `jskit.users.accountSettings.subtitle`. The open section's label is bold, and its icon joins its `secondary-container` pill, in `on-secondary-container`. Each entry is a Material 3 list item: its title in body-large (it was label-large) and its summary in body-medium, 56dp tall or 64dp with a summary. The account's avatar is 40px, centred over the entries' icons, its name on the entries' titles. Beside the list, the open section is headed by its icon and its title in title-medium, an `h2` (`data-testid="account-settings-section-heading"`), and its content is at most 600px wide; a section open alone, on compact and medium windows, adds no heading, and the app bar's title is the section's (it was "Account settings", which the list keeps). The `users/account-settings` pattern's sections save from the app bar: each section's Save is a primary `ShellPageAction` (`type="submit"`, `form` naming the section's form) in its own `ShellPageActions`, busy while it saves, in place of a button at the foot of the form. Its profile section shows its avatar in `primary-container` (it was `surface-variant`) with **Change avatar** (**Add avatar** without one, both a filled tonal button in `secondary-container`) and Remove beside it, no "Preview size" caption, a leading icon on Display name (`$person`), and the email as a detail row to read rather than a read-only field: the address first, then "Email" and "Managed by your sign-in account", its icon and text on Display name's keylines. The sections' fields are Material 3's 56dp outlined fields (they were `density="comfortable"`, 48px), and the sections have no side padding of their own (they had 16px), so their content starts at the page's margin. Upgrading: an app's copy of the pattern's sections keeps working; copy the sections' `ShellPageActions` and form ids to move Save to the bar (#504).

- Account settings read again (an `account.settings.changed` event, the window regaining focus, Retry) keep what the person changed and has not saved in each section, and take every other field. Before, each read and each section's save wrote all three forms, so a live update, or saving one section, replaced unsaved edits in every section. Each form now takes the settings through its own `useAddEdit()` runtime (http-web's `applyLoaded`), and a section's save answer becomes the settings read (`setQueryData`), which every form takes the same way. The runtime's `profile`, `preferences` and `notifications` each have `conflicts` (a ref of `{ key, value }`, the fields whose server value changed under the person's change), `acceptServerValue(key)` and `keepOwnValue(key)`, and the account-settings pattern's sections show them at the end of their form with http-web's `EditConflictNotice`; their fields stay editable while the settings are read again. The pattern now requires `@jskit-ai/http-web`. Upgrading: an app's copy of the pattern's sections keeps working and now keeps edits; to say when the server changed a field and to keep fields open during the read, copy the sections' `conflictItems` and `<EditConflictNotice>` and drop `isRefreshing` from the fields' `readonly` and `disabled`.
- The account-settings pattern's Save buttons keep keyboard focus while their section saves and then reloads (shell-web's `v-pending`), instead of becoming disabled for the reload, which dropped focus to the page body.
- Account settings read their operations from users-core's `userProfileContract` and `userSettingsContract`.
- Account settings sections are pages in Material 3's list-detail layout (shell-web's `ShellListDetail`): `/account` lists the sections and `/account/<section>` opens one, instead of `?section=` on one page. `AccountSettingsClientElement` reads the route's `section` param and links each section to its path, keeping `returnTo`; on compact and medium windows it shows the list or one section, whose Up returns to the list, and on expanded and large windows the list beside the open section (or the first section on the list's own page), where the bar's close (X) is the way out. The `users/account-settings` pattern adds `src/pages/account/[section].vue`, with parent `"/"`. Upgrading: add that page beside `src/pages/account/index.vue`, and change links to `/account?section=<value>` into `/account/<value>`.
- Account settings have one way out: on a page with the shell's Up arrow (one that declares a parent) there is no Done action beside it, which read as a second back control. Done shows only where Up can't go back: a page without a parent, or a `returnTo` on another of the app's origins.
- Account settings use Material 3's label type and single-column form: the section list's titles are body-large (16px) instead of Vuetify's 13px nav title, and `ProfileClientElement`'s and the pattern's display name and email each take the form's full width, so a long email no longer truncates in a half-width column.
- The profile form's Save button, and the account-settings pattern's Save buttons, keep 16dp from the last field in every section; they touched it, as fields hide their empty details. The pattern's Avatar size select takes the same column width as the fields beside it.
- The account settings section list marks the selected section with Material 3's pill indicator in `secondary-container`, as the shell's navigation does, instead of a grey rectangle; its hover and pressed state layers are pills too.
- The account-settings pattern ships the account surface's layout, `src/pages/account.vue` (`ShellLayout` around `<RouterView />`, `meta.jskit.surface: "account"`), so the settings page's title, Up arrow and Done action show in the top app bar, with no navigation bar, rail or drawer on a surface that has no navigation. An app whose account page renders under no layout copies it; until then `jskit check` reports `nav/missing-shell-layout` on the page.
- The account settings page and the account-settings pattern's sections sit directly on the page, without bordered sheets, and the section list has no extra border or tint.
- The account settings page has no in-page title or Back button: it gives the shell's top app bar its title (`useShellPageTitle`) and, where Up can't go back, a Done action (`ShellPageAction`) that returns to `returnTo`, another of the app's origins included, as Back did. Message keys: `jskit.users.accountSettings.back` is removed and `jskit.users.accountSettings.done` ("Done") is new. The pattern's section buttons no longer set a fixed height; they are Material 3's 40dp buttons inside material-web's 48dp touch target.
- Account settings text uses Vuetify 4's Material 3 type classes (`text-body-medium`, `text-title-large`, ...) instead of Material 2 ones, which Vuetify 4 no longer styles, and the account settings page pattern declares its title and its parent (the home surface's root). Upgrading: see the guide's [Move an app to the Material 3 defaults](https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/material-3-migration).

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".
- Account settings (sections, preferences, avatar upload, toasts) are translated; the language select offers `config.languages`; `useAccountLocale()` exposes the signed-in user's saved locale.
- Without `config.languages` the language select keeps JSKIT's built-in list unchanged; language names follow the app's language (English without one).

### New message keys (49)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.users.accountSettings.title`
- `jskit.users.accountSettings.subtitle`
- `jskit.users.accountSettings.back`
- `jskit.users.accountSettings.loadFailedTitle`
- `jskit.users.accountSettings.loadFailed`
- `jskit.users.accountSettings.retry`
- `jskit.users.accountSettings.noSections`
- `jskit.users.accountSettings.profile.title`
- `jskit.users.accountSettings.profile.previewSizePrefix`
- `jskit.users.accountSettings.profile.previewSizeSuffix`
- `jskit.users.accountSettings.profile.replaceAvatar`
- `jskit.users.accountSettings.profile.removeAvatar`
- `jskit.users.accountSettings.profile.selectedFilePrefix`
- `jskit.users.accountSettings.profile.displayName`
- `jskit.users.accountSettings.profile.email`
- `jskit.users.accountSettings.profile.emailHint`
- `jskit.users.accountSettings.profile.save`
- `jskit.users.accountSettings.profile.saved`
- `jskit.users.accountSettings.profile.saveFailed`
- `jskit.users.accountSettings.profile.initialsFallback`
- `jskit.users.accountSettings.avatar.removed`
- `jskit.users.accountSettings.avatar.removeFailed`
- `jskit.users.accountSettings.avatar.uploaded`
- `jskit.users.accountSettings.avatar.uploadInvalidResponse`
- `jskit.users.accountSettings.avatar.uploadFailed`
- `jskit.users.accountSettings.avatar.uploadRestriction`
- `jskit.users.accountSettings.avatar.editorUnavailable`
- `jskit.users.accountSettings.avatar.refreshFailed`
- `jskit.users.accountSettings.avatar.secureRequestFailed`
- `jskit.users.accountSettings.preferences.saved`
- `jskit.users.accountSettings.preferences.saveFailed`
- `jskit.users.accountSettings.preferences.theme.system`
- `jskit.users.accountSettings.preferences.theme.light`
- `jskit.users.accountSettings.preferences.theme.dark`
- `jskit.users.accountSettings.preferences.locale.enUS`
- `jskit.users.accountSettings.preferences.locale.enGB`
- `jskit.users.accountSettings.preferences.locale.itIT`
- `jskit.users.accountSettings.preferences.locale.esES`
- `jskit.users.accountSettings.preferences.dateFormat.system`
- `jskit.users.accountSettings.preferences.dateFormat.mdy`
- `jskit.users.accountSettings.preferences.dateFormat.dmy`
- `jskit.users.accountSettings.preferences.dateFormat.ymd`
- `jskit.users.accountSettings.preferences.numberFormat.system`
- `jskit.users.accountSettings.preferences.numberFormat.commaDot`
- `jskit.users.accountSettings.preferences.numberFormat.dotComma`
- `jskit.users.accountSettings.preferences.numberFormat.spaceComma`
- `jskit.users.accountSettings.notifications.saved`
- `jskit.users.accountSettings.notifications.saveFailed`
- `jskit.users.homeTools.label`

</details>
