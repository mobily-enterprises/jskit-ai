# Changelog

## Unreleased

## 0.2.64 - 2026-12-29

- Fix: `validateUploadMimeType` with a policy that names no `allowedMimeTypes` (for example `{ maxUploadBytes }` or `{ allowedMimeTypes: [] }`) checks the default image types (`DEFAULT_IMAGE_UPLOAD_POLICY`) instead of accepting every type, so `application/pdf` or `text/html` is refused with `uploads.file.typeNotAllowed`. An app that wants other types names them in `allowedMimeTypes`.

## 0.2.63 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.63. Those releases did not date their entries, so they are not split by version.

- Fix: a file larger than `readSingleMultipartFile`'s `maxBytes` is refused as too large (`uploads.file.tooLarge`) by `readUploadBuffer` instead of being kept cut short at `maxBytes`. @fastify/multipart ends such a file's stream early with `truncated` set, without an error, so its first `maxBytes` bytes were read as the whole file; users-core's avatar upload kept a cut 5 MB image the same way.
- Code that takes a clock (`now`, `clock`) reads `Date.now()` at each call by default instead of keeping the function it found when it was made, so node:test's mock timers, which replace `Date` later, reach objects made before the mock.
- A phone source that fails other than by the person cancelling (the camera or photos refused, the scanner or file picker failing) rejects with the person's words (`jskit.uploads.nativeSource.*Failed`) instead of the plugin's own text.

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".

### New message keys (7)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.uploads.file.invalid`
- `jskit.uploads.file.tooLarge`
- `jskit.uploads.file.empty`
- `jskit.uploads.file.typeNotAllowed`
- `jskit.uploads.file.tooMany`
- `jskit.uploads.file.required`
- `jskit.uploads.file.fieldNotAllowed`

</details>

### Codes (7)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `uploads.file.invalid` | Upload is invalid. |
| `uploads.file.tooLarge` | {label} file is too large. Maximum allowed size is {maxMb}MB. |
| `uploads.file.empty` | {label} file is empty. |
| `uploads.file.typeNotAllowed` | {label} must be one of: {types}. |
| `uploads.file.tooMany` | {label} upload allows only one file. |
| `uploads.file.required` | {label} file is required. |
| `uploads.file.fieldNotAllowed` | {label} field "{field}" is not allowed. |
