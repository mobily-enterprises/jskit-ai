# Changelog

## Unreleased

## 0.2.159 - 2026-12-29

- When no rewarded ad is available, the gate keeps showing the translated `jskit.rewarded.gate.adUnavailable` message; the delivery's English rejection that follows `onUnavailable()` no longer replaces it.

## 0.2.158 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.158. Those releases did not date their entries, so they are not split by version.

- The rewarded gate is a Material 3 basic dialog (Vuetify `v-dialog` and `v-card`, theme colour roles and type, text buttons) instead of hand-coloured HTML; it still waits for the person's choice.

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".

### New message keys (11)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.rewarded.gate.eyebrow`
- `jskit.rewarded.gate.defaultTitle`
- `jskit.rewarded.gate.defaultDescription`
- `jskit.rewarded.gate.loading`
- `jskit.rewarded.gate.startFailed`
- `jskit.rewarded.gate.watch`
- `jskit.rewarded.gate.notNow`
- `jskit.rewarded.gate.close`
- `jskit.rewarded.gate.adUnavailable`
- `jskit.rewarded.gate.invalidState`
- `jskit.rewarded.gate.alreadyActive`

</details>

### Codes (2)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `rewarded.gate.invalidState` | Rewarded gate returned an invalid state. |
| `rewarded.gate.alreadyActive` | A Rewarded gate is already active. |
