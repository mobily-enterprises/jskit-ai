<!-- Generated from `packages/agent-docs/site/guide/framework/translation.md`. -->

# Translating a JSKIT app

JSKIT ships every screen, message and error in English and can show all of them
in another language. An app supplies translation files only: it never copies or
overrides JSKIT components to translate them. An app that supplies no
translations looks and behaves exactly as an English-only app.

## How it fits together

- Every JSKIT package with user-visible text ships `locales/en.json`, a nested
  catalog under its own namespace: `jskit.auth.*`, `jskit.users.*`,
  `jskit.shell.*`, `jskit.http.*`, and so on.
- JSKIT components translate through the app's
  [vue-i18n](https://vue-i18n.intlify.dev/) instance when the app supplies one,
  and through the bundled English otherwise. `vue-i18n` is an optional peer
  dependency; install it only when the app is translated.
- The server never decides the language of an error. Every error response
  carries a stable `code`, its `params` and the English `message`; the client
  renders the code in the user's language.
- Choosing and switching the language is the app's job. JSKIT components follow
  vue-i18n's active locale.

## Pass the app's vue-i18n instance

Create the instance in composition mode and give it to the client bootstrap:

```js
import { createI18n } from "vue-i18n";
import { bootstrapClientShellApp } from "@jskit-ai/kernel/client";
import it from "./locales/it/jskit.json" with { type: "json" };

const i18n = createI18n({
  legacy: false,
  locale: "en",
  fallbackLocale: "en",
  messages: { it }
});

await bootstrapClientShellApp({ /* existing options */, i18n });
```

The bootstrap installs the instance (unless `appPlugins` already does) and
merges every installed package's English into its `en` messages. The app's own
`en` messages win, so an app can reword a JSKIT text by defining the same key.
JSKIT refuses a legacy-mode instance (`createI18n({ legacy: true })`).

## Add a language

1. Write the merged English of the app's installed JSKIT packages to a file for
   translators:

   ```bash
   npx jskit i18n export it
   ```

   This creates `src/locales/it/jskit.json`. Running it again after upgrading
   JSKIT adds new keys in English and keeps every existing translation.
2. Translate the values. Keep every `{placeholder}` exactly; plural messages
   keep the same number of `|`-separated choices as the English.
3. Check the file against the installed packages:

   ```bash
   npx jskit i18n check it
   ```

   It reports missing and extra keys, invalid messages, placeholder and plural
   mismatches, and (as warnings) values still identical to the English. It exits
   non-zero when keys are missing, a message is invalid or placeholders differ,
   so it can run in CI.
4. Load the file into the vue-i18n instance under its locale code, as above.

Missing keys fall back to English, so a partly translated language still works.

### Message syntax

JSKIT catalogs use a subset of vue-i18n's syntax, and translations must too:

- named placeholders: `Use at least {min} characters.`
- literal text in quotes for the characters `{ } @ $ |`: `support{'@'}example.com`
- plural choices separated by `|`, chosen by `count`:
  `{count} file | {count} files` (one | other) or
  `no files | one file | {count} files` (zero | one | other)

Linked messages (`@:key`), list placeholders (`{0}`) and HTML are not used.

## Use the user's saved language

Account preferences store the user's language in `user_settings.locale` as a
BCP 47 code (for example `it-IT`). The "Language / locale" select offers the
app's configured languages:

```js
// config/public.js
config.languages = [
  { code: "en-US", name: "English (US)" },
  { code: "it-IT", name: "Italiano" }
];
```

Each `name` may also be a message key. A saved locale that is not among the
configured languages stays selectable under its language name. Without
`config.languages` the select keeps JSKIT's built-in list, unchanged.

JSKIT never switches the app's language itself. `useAccountLocale()` from
`@jskit-ai/users-web/client` is a read-only ref holding the signed-in user's
saved locale (`""` when nobody is signed in); it updates after sign-in and after
the preferences are saved. Follow it in the app:

```js
import { watch } from "vue";
import { useAccountLocale } from "@jskit-ai/users-web/client";

watch(useAccountLocale(), (locale) => {
  if (locale) i18n.global.locale.value = pickSupportedLocale(locale);
}, { immediate: true });
```

`pickSupportedLocale` is the app's own choice, for example `it-IT` → `it` when
the app ships only `src/locales/it/jskit.json`.

## How errors are shown

Every error response from a JSKIT HTTP API has a `code` and `params` next to
the English `message`:

```json
{ "error": "Invalid email or password.", "code": "auth.login.invalidCredentials", "params": {} }
```

- Codes added for translation are dotted (`<namespace>.<area>.<name>`) and
  render from the key `jskit.<code>`.
- Older codes such as `ACTION_PERMISSION_DENIED` or `not_found` keep their
  values and render from `jskit.errors.<code>`.
- Validation errors keep `details.fieldErrors` (English) and add
  `details.fieldErrorCodes: { field: { code, params } }`.
- A schema's field `messages` may give a message as a string or as
  `{ code, message, params }` (see below); the coded form travels as that
  field's code.
- Where one code covers several different sentences (for example
  `connector_input_invalid`), the response also has `messageCode` and
  `messageParams` for the exact sentence.

The client translates a code only when the English the server sent is JSKIT's
English for that code. An app's own sentence under JSKIT's shared code is shown
exactly as written, and so is any text whose code has no catalog entry. That is
why each refusal an app throws
[carries its own code](typed-features.md#refusals-carry-their-own-code).

App code that shows errors uses the same helper JSKIT's components use:

```js
import { useJskitText } from "@jskit-ai/kernel/client";

const { serverMessage, fieldErrorMessages } = useJskitText();
const message = serverMessage(error);          // translated, or the English sent
const fieldMessages = fieldErrorMessages(error); // { field: text }
```

To give the app's own errors codes, throw them with a code and params, register
the app's English with `registerJskitMessages` from `@jskit-ai/kernel/client`
(a code is translated only when the English the server sent equals the English
registered for it), and add the translations to its vue-i18n messages under the
key the code maps to. English only in the vue-i18n messages translates nothing:
the person sees the English the server sent.

```js
throw new AppError(409, "That slug is taken.", { code: "app.project.slugTaken" });
// en: { jskit: { app: { project: { slugTaken: "That slug is taken." } } } }
```

### Field messages in schemas

A field's `messages` in a resource or command schema map a validation keyword
(or `default`) to the message shown when that check fails. A plain string is
sent as written and is never translated. To make it translatable, give the
coded form instead: the code, the English (exactly the catalog's English with
the params filled in) and any params.

```js
const NAME_MESSAGES = Object.freeze({
  required: { code: "app.project.nameRequired", message: "Name is required." },
  maxLength: { code: "app.project.nameTooLong", message: "Use at most 80 characters.", params: { max: 80 } }
});

const schema = {
  name: { type: "string", required: true, maxLength: 80, messages: NAME_MESSAGES }
};
// en: { jskit: { app: { project: {
//   nameRequired: "Name is required.", nameTooLong: "Use at most {max} characters." } } } }
```

The app's English for these codes is registered with `registerJskitMessages`,
as for its own errors above; a code whose English is not registered is shown as
the English the server sent.

The server still sends the English in `details.fieldErrors` and adds the code
and params to `details.fieldErrorCodes`, so an untranslated app shows exactly
the English it showed before. The failed check's own params (for example
`limit`) are sent too, and the coded entry's `params` win over them. JSKIT's
own schemas use this form, which is why their field messages translate.
With json-rest-schema 1.0.18 or later, which checks them, an array field's
`minItems` and `maxItems` failures send `kernel.validation.field.minItems` and
`kernel.validation.field.maxItems` with `{ min | max, actual }`, and its
`messages.minItems` and `messages.maxItems` override them.

## Placement labels

A placement `label` or `title` may be a message key, `{ key, fallback, params }`
or plain text. JSKIT's menus, tabs, profile menu and account-settings sections
translate a key and show any other string as written:

```js
{ label: "jskit.users.accountSettings.menuLabel" }
{ label: { key: "app.menu.reports", fallback: "Reports" } }
{ label: "Reports" }
```

## Content the app ships as data

Names and descriptions in records the app seeds or ships, such as a
catalogue's items or a library's templates, are the app's own text. Prefer
storing their message key (`app.templates.starter.name`) with the English in
the app's `en` messages, and show the field with `text()` from
`useJskitText()`, the helper placement labels use: it translates a key and
shows any other string as written. Stored English cannot follow the user's
language, and matching it back to a key breaks once someone edits it. When a
person renames their own copy, the field takes what they wrote and shows it as
written. Server code that writes such a field into an email or an export
resolves the key with `createServerI18n` (see [Emails](#emails)).

## Dates and numbers

JSKIT formats dates, times, numbers and relative times with `Intl` in the
active vue-i18n locale. Without an instance, each text keeps the format it had
before translation support (usually the browser's default).
App code can use the same helpers from `useJskitText()`: `formatDate`,
`formatTime`, `formatDateTime`, `formatNumber` and `formatRelativeTime`.

## Emails

The server reads the same `src/locales/<code>/jskit.json` files the client
uses, so translating a JSKIT email's keys there translates the email too. It
looks for the exact locale (`it-IT`), then the language (`it`), then English.

- The workspace invitation email (`jskit.workspaces.inviteEmail.*`) is rendered
  in the recipient's saved `user_settings.locale` when the recipient already
  has an account, and in English otherwise. Its expiry date is written with
  `Intl` in that locale and the recipient's saved time zone (UTC otherwise).
  The app's invite mailer also receives the chosen `locale`.
- JSKIT's accounts hub (`@jskit-ai/oidc-issuer-core`) sends the account
  confirmation, password recovery, Google link and test emails itself, from
  `jskit.accounts.*`. Hub accounts keep no saved language, so each email
  follows the request that sent it: the app's `ui_locales`, then the browser's
  `Accept-Language`, then English. The hub reads the hub project's
  `src/locales/<code>/jskit.json`; its README has the details.

Server code that renders JSKIT-style messages itself uses the same lookup:

```js
import { createServerI18n } from "@jskit-ai/kernel/server/i18n";

const i18n = createServerI18n({ appRoot, catalogs: [english] });
i18n.t("it-IT", "jskit.workspaces.inviteEmail.subject", { workspace: "Acme" });
```

An app that signs in through JSKIT's accounts hub gets its password-reset
email from the hub, translated as above. With another identity provider
(Supabase, a third-party OIDC issuer) the provider sends it, so its language is
the provider's choice.

## What the app translates itself

JSKIT's catalogs cover JSKIT's own code. These texts belong to the app:

- Vuetify's built-in texts (close buttons, pagination, "No data available").
  Translate them through Vuetify's locale options, or let Vuetify share the
  vue-i18n instance with its `createVueI18nAdapter`.
- Files the app copied from a JSKIT starter or pattern, such as its
  account-settings sections, placement entries and pages. Once copied they are
  app code: give their texts the app's own keys.
- The startup HTML in `index.html` (for example "Loading application…"), shown
  before any JavaScript runs.

## Checks inside JSKIT

Each JSKIT package with a catalog has a test that compiles every message with
vue-i18n, requires every key and dotted code its source uses to exist, rejects
unused keys and refuses a key another package already defines. It also requires
an undotted code sent with fixed English to have its `jskit.errors.<code>`
entry (or a `messageCode`), and a literal `{ code, message }` to send its
catalog's English. A browser test exports a pseudo-locale with
`jskit i18n export`, switches a fixture app to it, and fails on any English left
on the sign-in, registration, password reset, sign-out, profile menu, account
settings and error screens. ESLint's
`@intlify/vue-i18n/no-raw-text` rule rejects untranslated template text in JSKIT
client code.
