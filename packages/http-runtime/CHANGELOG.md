# Changelog

## Unreleased

## 0.2.68 - 2026-12-29

- **Security.** Inside a Capacitor app, a server path that leaves the server, such as `/\evil.example/collect` (fetch reads `\` as `/`) or `/<tab>/evil.example`, no longer carries the app's token and `x-jskit-client: app` header: a path is judged by resolving it as fetch does, not by its first characters. Through an HTTP client, `appFetch` or `appRequestHeaders`, such a path sent the person's bearer token to that host.
- Inside an app, a 401 from another site (a storage upload address, which never received the token) no longer refreshes the app's tokens and repeats the request, in an HTTP client or `appFetch`: only a 401 from the app's own server does.
- `createTransientRetryHttpClient` retries only a failure on the way: a 502, 503 or 504, or a fetch that rejected. A 200 whose JSON:API document cannot be decoded (its error now has `code: "transport_decode_error"`), and an error with no status (a hook's or a handler's own exception), fail at once instead of being sent three times over 3 s. A `requestStream` that fails after delivering an event is no longer sent again, so no event reaches `onEvent` twice.
- An exception thrown by a stream's `onEvent` rejects `requestStream` (reported to `onFailure` as `stream_error`) instead of going to `onMalformedLine`, whose default dropped it while the stream still reported success. A line that is not JSON still goes to `onMalformedLine`.

## 0.2.67 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.67. Those releases did not date their entries, so they are not split by version.

- A body sent to a JSON:API route declared without `requestType` (one that takes no body, such as users-core's `POST /api/settings/security/logout-others`) is refused as the client's mistake: 400, `jsonapi_request_body_unexpected`, "This request takes no body.". It answered 500 (`jsonapi_request_type_missing`), logged as a server failure with a failure reference, which a security scanner sending `{}` reports as an error-handling finding. Every JSON:API route without `requestType` answers the same way. `jsonApiRouteTransport.test.js` sends such a route `{}` and a resource document.

- **Security.** Inside a Capacitor app the app's token and `x-jskit-client: app` header go only to the app's own server: a server path, or an address on the app credentials' `serverOrigin` (auth-web sets `config.mobile.apiBaseUrl`'s). A request to another site through an HTTP client, `appFetch` or `appRequestHeaders` carried the person's bearer token there. **Behaviour change:** `appRequestHeaders(url)` takes the address the request goes to, and refuses without it.
- `appRequestHeaders()` and `refreshAppCredentials()` (`@jskit-ai/http-runtime/client`) let a request the page sends itself, such as an `XMLHttpRequest` upload that reports its progress, sign in inside an app: the app's headers and token (none on the web), and one token refresh after a 401. The headers carry the sign-in token: send them only to the app's own server.
- `appFetch(url, init)` (`@jskit-ai/http-runtime/client`): the page's fetch for code that reads the response itself. On the web it is `fetch`; inside an app the request carries the app's headers and token and no cookie, and a 401 refreshes the tokens once and tries again, as an HTTP client's request does.
- `isRequestTimeoutError(error)` (new) tells a request stopped by its deadline (a read's 30 seconds, or its own `timeoutMs`), which rejects with the browser's `TimeoutError`, and `isGenericHttpErrorMessage` counts that error as the transport's own wording, so a caller's fallback copy shows instead of the browser's "signal timed out". The rejection itself is unchanged: still that `TimeoutError`, and still not retried.
- `request(url, { response: "file" })` answers a download as `{ blob, fileName, contentType }`: the body as a Blob, the name its `Content-Disposition` gives (the RFC 5987 `filename*` before the plain `filename`, as RFC 6266 asks; null when it names none) and its content type. A refusal is read and thrown as for any request, so a step-up or validation refusal reaches the caller's usual handling. Any other `response` value, and `response: "file"` on `requestStream()`, is refused. Before, the client read a body that was not JSON as `{}`, so a page could not download a file through it and keep its credentials, CSRF token and refusal handling.
- The JSON:API route transport's error document takes the transaction outcome the kernel's error handler passes it (`transactionOutcome`, the wrapper's when the handler answers a refusal a json-rest-api write wrapped), and otherwise the error's own, so a CRUD route's refusal keeps `meta.transactionOutcome`.
- `simplifyJsonApiResult(result, { lookupFieldMap })` and `simplifyJsonApiDocument(document, { lookupFieldMap })` take the field key of a to-one relationship whose key is not its name plus `Id` (`{ owner: "ownerUserId" }`), so a decorated CRUD service reads the record it wrote from its own answer, with its real field keys, instead of reading it again.
- `createTransientRetryHttpClient` marks a `GET`/`HEAD` transient failure whose retries it spent (kernel `markTransientRetriesSpent`), so the app QueryClient's `shouldRetryTransientQueryFailure` does not retry the whole retried call again: one unreachable read is 3 requests and 3 s to the recovery banner instead of 9 requests and 11 s. Which requests it retries, how often and when are unchanged.
- `withStandardErrorResponses` and `withJsonApiErrorResponses` give every route the same error response schemas, frozen all the way down, instead of building new ones for each route, so the kernel strips, copies and keys each of them once per server. `JSON_API_ERROR_DOCUMENT_SCHEMA` is frozen all the way down.

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".
- Error responses include `params`, `messageCode` and `messageParams`; JSON:API `errors[].meta` carries them and the field-error code.
- A request body that fails its schema outside JSON:API returns `validation_failed` with `details.fieldErrors` and `details.fieldErrorCodes`.

### New message keys (4)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.http.request.failedWithStatus`
- `jskit.http.request.networkFailed`
- `jskit.errors.jsonapi_request_body_invalid`
- `jskit.errors.jsonapi_request_type_mismatch`

</details>

### Codes (4)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `http.request.failedWithStatus` | Request failed with status {status}. |
| `http.request.networkFailed` | Network request failed. |
| `jsonapi_request_body_invalid` | JSON:API request body must contain a resource document. |
| `jsonapi_request_type_mismatch` | JSON:API resource type must be {type}. |
