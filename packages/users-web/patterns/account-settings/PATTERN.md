---
id: users/account-settings
title: Account settings surface
summary: Compose an account settings route and profile, preference, notification, and sign-in method sections from JSKIT user web components.
keywords: account, notifications, preferences, profile, settings, sign-in methods, oauth, link provider, user, vue
requires: @jskit-ai/users-core, @jskit-ai/users-web, @jskit-ai/shell-web, @jskit-ai/http-web
---

# Account settings surface

## Use when

Use this pattern when authenticated users need to manage their own profile and
account preferences.

## Do not use when

Do not use this pattern for administrator-managed users, authentication
credential storage, or anonymous profile editing.

## Product decisions

Choose editable profile fields, preference vocabulary, notification options,
section order, and which account operations require reauthentication.

## Framework APIs

Use account settings elements and composables from `@jskit-ai/users-web`,
ordinary `useCommand()` mutation behavior, and JSKIT shell placements.

The runtime's `preferences.options.locale` lists the app's `config.languages`
(`[{ code, name }]` in the public app config), or a built-in list when the app
configures none; theme, date and number format options arrive translated. The
saved locale is a canonical BCP 47 code. `useAccountLocale()` from
`@jskit-ai/users-web/client` returns it as a read-only ref (`""` when signed
out), updated at bootstrap and after preferences save. JSKIT does not switch the
app's language; the app does, for example
`watch(useAccountLocale(), (code) => { if (code) i18n.global.locale.value = code; }, { immediate: true })`.
Section titles may be plain text, a message key or `{ key, fallback }`.

The settings are read again on `account.settings.changed`, when the window
regains focus and on Retry, and each form's save answers with them all. Each
section keeps what the person changed and has not saved, and takes every other
field; its fields stay editable while the read runs. A section's `conflicts`
(a ref) lists the fields whose server value changed under the person's change,
as `{ key, value }` with the server's value; `acceptServerValue(key)` takes it
and `keepOwnValue(key)` keeps theirs. The example sections show them at the
end of their form with `EditConflictNotice` from
`@jskit-ai/http-web/client/components/EditConflictNotice`, which takes
`{ key, label, value }` items, `value` the server's value as the field shows it.

Sections are pages of the account surface, in Material 3's list-detail layout
(shell-web's `ShellListDetail`): `/account` is the section list
(`src/pages/account/index.vue`) and `/account/<section>` one section
(`src/pages/account/[section].vue`, its `value`, such as
`/account/preferences`), both rendering `AccountSettingsClientElement`, which
reads the section from the route's `section` param. The section page's parent
is the list, the surface's `"/"`. A phone or medium window shows the list or one
section, and the bar returns from the section to the list (a form's close, a
section that is no form its Up arrow); an expanded or large
window shows the list beside the open section, or beside the first section on
the list's own page, and both draw the same bar. Beside the list the settings
are one screen (`ShellListDetail`'s `in-place`): its rows switch the section in
place, as tabs do (each replaces the address), and the bar leads with the
screen's close (X, "Close"), over the open form's Cancel. It leaves the
settings in one step for the page they were opened from, as the browser's Back
does; opened from a pasted link, with no page before them, for the link's
`returnTo`, else the app's start. A link to a section is its path,
`/account/invites`, with `returnTo` in the query; Done shows only where Up
can't go back.

The section list is headed by the account as saved (`runtime.account.saved`,
while the profile form holds what the person types): its 40px avatar in
`primary-container` with the account control's initials (one letter for a
one-word name), its name in title-medium and its email in body-medium. Each
entry of the list is a Material 3 list item led by its icon in
`on-surface-variant`: its title in body-large, with a line under it in
body-medium saying what the section holds (the link's description; its name is
the title), 56dp tall, 64dp with that line. Each icon sits centred under the
account's avatar and each title starts where its name does, and on a phone
the rows start at the page's margin. A section's placement names them in
`props.icon`, an icon alias such as `"$mail"`, and `props.summary`, plain text,
a message key or `{ key, fallback }`, beside `value` and `title`; the four
example sections have users-web's (`$person`, `$tune`, `$notifications`, `$key`,
and a summary each), and a section that names none has the settings icon and
its title alone. Where the list is alone (compact and medium windows) each entry
ends in a chevron, as it opens a page. The open section's row carries Material
3's active indicator, a `secondary-container` pill as tall as the row with its
icon and bold label in `on-secondary-container`, at least 3:1 against the pill
for any seed. Beside the list, the open section is headed by its icon and its
title in title-medium (an `h2`; the app bar's title, "Account settings", is the
page's `h1`), level with the account's row, and its form keeps a readable
width, at most 600px, drawn flat on the surface: inside it
`ProfileClientElement` defaults to its plain surface. A section open alone
(compact and medium windows) adds no heading: the app bar's title is the
section's, under Up to the list. A section's content starts at the page's
margin, with no side padding of its own. The example Preferences section sets
its fields two to a row from small windows up, so each label shows whole.

The settings' look is the app's to set, through its Vuetify defaults, as it
sets Vuetify's own components (`createVuetify({ defaults })`, after
`createMaterialVuetifyOptions()`'s): no CSS aimed at JSKIT's markup. Each named
part takes its props from `defaults.<Name>`, and a part's sub-defaults (such as
`AccountSettingsList: { VListItem: { ... } }`) reach the Vuetify components
inside it:

| Part | Props, with JSKIT's defaults |
| --- | --- |
| `AccountSettingsHeader` | `avatarSize` (40), `nameClass` (`"text-title-medium"`), `emailClass` (`"text-body-medium"`) |
| `AccountSettingsList` | `density` (`"default"`) |
| `AccountSettingsListItem` | `radius`, the active indicator's corners as a CSS length or a number of pixels (`"9999px"`); `minHeight` (none: 56dp, 64dp with a summary); `density`; `iconTile` (false: true sets the icon on a tonal tile, `primary` on the open row) |
| `AccountSettingsForm` | `headingClass` (`"text-title-medium"`), `iconTile` (false), `flat` (true: `ProfileClientElement` inside draws on the plain surface) |
| `ProfileClientElement` | its props, such as `variant: { surface: "plain" }` |

For example, compact square rows and a smaller name:
`defaults: { ...material.defaults, AccountSettingsHeader: { nameClass: "text-body-large" }, AccountSettingsList: { density: "compact" }, AccountSettingsListItem: { radius: 0 } }`.

A section's form is an edit form, as the guide's forms are. Its Save is the app
bar's primary action: `<ShellPageActions>` holds a
`<ShellPageAction primary label="Save profile" type="submit" form="…">` that
submits the section's form by its id, with `loading` and `pending` while it
saves. Save says what it saves and stays off until a field changes: each form
in the runtime has `hasUnsavedEdits` (a ref), true while a field differs from
what the form last took from the server. The section calls
`useShellPageClose({ label: "Cancel", close: () => navigation.finish() })`, so
the bar's Up arrow is its close (X), which leaves for the list; Sign-in methods,
no form, keeps the arrow. Leaving a form with unsaved edits asks first: its
close, Done, another section and the browser's Back open
`AccountSettingsClientElement`'s "Discard unsaved changes?" dialog (Keep
editing stays; Discard gives the form its saved values back and goes on), and
closing or reloading the tab asks through the browser. The runtime's
`hasUnsavedEdits` and `discardEdits()` cover its three forms; a section with a
form of its own asks the same way only through its own guard. The example profile section shows the
avatar in `primary-container` with **Change avatar** (**Add avatar** without
one), a filled tonal button in `secondary-container`, beside it (only when
`runtime.profile.avatar.mode` is `"upload"` or `"upload-only"`, the app's
`users.avatars`; without a picture or Gravatar, or when the picture fails to
load, the avatar shows the initials), Display name
with its leading icon in Material 3's 56dp outlined field, and the email, which
the sign-in account manages, as a detail row to read: the address first, then
"Email" and who manages it, its icon and text on the field's keylines.

`runtime.signInMethods.methods` lists the auth provider's OAuth sign-in
methods as `{ provider, label, linked, canLink, canUnlink }`, read from the
settings security status. `link(provider)` leaves for the provider through
`GET /api/settings/security/oauth/:provider/start` and comes back to the current
page; `unlink(provider)` sends `DELETE /api/settings/security/oauth/:provider`
and reports the result with the standard toast. `canUnlink` is false for the
account's only sign-in method. Add this section only when the selected auth
provider offers provider linking (`providerLinking` in its capabilities).

## Invariants

- Sections use JSKIT account settings APIs rather than direct HTTP helpers.
- Settings pages and sections do not add headers or standalone headings by
  default.
- Cached resource data hydrates local writable fields immediately.
- Mutation errors use the standard toast and do not push the form down.
- Loading uses layout-stable skeletons, never an indeterminate spinner.
- Pending controls keep stable labels and prevent duplicate submission.
- The route and placement owner agree.
- The account surface renders in its own layout, `src/pages/account.vue`
  (`ShellLayout` around `<RouterView />`, `meta.jskit.surface: "account"`), so
  the settings page's title and Up arrow are in the top app bar. Up (a form's
  close) is the page's only way out, at every width; `AccountSettingsClientElement`
  adds a Done action only where Up can't go back (no parent, or a returnTo on
  another origin).
  With no navigation items, the surface shows no navigation bar, rail or drawer.
- Each section has its own address, `/account/<section>`, served by
  `src/pages/account/[section].vue` with parent `"/"`; nothing selects a
  section through the query.

## Example files

`example/` contains the account surface's layout, the section list's route
(`account/index.vue`), a section's route (`account/[section].vue`) and four
concrete settings sections.
Adapt their fields and copy while retaining the shared account runtime.

## Variation points

Change sections, fields, copy, order, permissions, preference choices, and
notification vocabulary while keeping server-owned validation authoritative.

## Verification

Navigate away and back with warm cache, exercise browser back/forward, save and
clear fields, verify toast errors, inspect skeleton geometry, and test keyboard
operation at compact and expanded widths. At 390 px check that the list and a
section show one at a time and the bar's close (X) returns from a form section
to the list; at 1280 px that the list shows beside the open section, with no Up.
Check that Save stays off until a field changes, and that leaving a changed form
by its close, another section, Back or closing the tab asks first.

## Avoid

- page-local request clients
- inline mutation alerts that shift content
- lazy non-immediate watchers for initial hydration
- copied user repositories or generator source markers
