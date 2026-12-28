---
title: "Recipe: file uploads and images"
description: Let people attach photos and files to records in a JSKIT app, edited and compressed in the browser, stored through runtime.storage and served only to people allowed to see them.
---

# Let people add photos and files to `<APP_NAME>`

People attach photos and files to the records they work on. A photo is cropped
and compressed in the browser before it uploads; every file is checked by its
real bytes and size, stored in the app's storage (a folder on one server, a
bucket when there are several), shown or downloaded only by people allowed to
see its record, and removed with it. Every refusal says what was wrong.

## When to propose it

- "Upload photos", "attach files", "add documents", "receipts", "a picture
  for each product".
- "Profile pictures" beyond the account's avatar, "a gallery".
- "Where do the files go when we have two servers?"

## How to answer the person

Propose the simple way first: "People pick a photo or file on the record; a
photo can be cropped and is made smaller before it uploads. The files live in
the app's own storage, a folder on the server today and a storage bucket once
the app runs on more than one server, and only people who can see the record
can open them."

Then say: "There are other options if you want to discuss." They are uploads
straight from the browser to a bucket with short-lived signed addresses for
very large files (app-owned; JSKIT has no piece for it), an image service or
CDN that makes sizes on the fly, and video, which needs its own processing.

## Product decisions (defaults)

- What attaches to what: files on the app's main record; photos only
  (JPEG, PNG, WebP) unless documents are asked for, then PDF too.
- Size: 5 MB a photo (`DEFAULT_IMAGE_UPLOAD_MAX_BYTES`), 10 MB a document;
  at most 10 files a record.
- Who sees: whoever may see the record; who deletes: its author and those who
  may edit the record.
- Photos are edited (crop, rotate) and compressed before upload.
- A file goes when its record goes.

## Make a careful saved plan first

Write a careful saved plan first, then implement it item by item, proving each
one:

1. Install `@jskit-ai/uploads-runtime`, `@jskit-ai/storage-runtime` and, for
   photos, `@jskit-ai/uploads-image-web`. Choose the storage driver per
   environment: `fs` on one server, `s3` where copies run on more than one.
2. Add the attachments migration and table resource, holding each file's
   storage key and facts, never its bytes.
3. Give the record's owner feature the attachments table and the upload, list,
   read and delete operations, and make deleting the record delete its files.
4. Add the two routes the CRUD routes cannot serve: the multipart upload and
   the file's bytes.
5. Add the upload control: the image runtime for photos, a file input for
   documents; show photos through signed links.
6. Word every refusal (too large, wrong type, too many) and the empty state.

## Technical details

The steps below were followed from a fresh `app/shell-foundation` app with the
`database/mysql-application`, local sign-in, `@jskit-ai/users-core` and the
`crud/crud-feature-package` books example; where they name `books`, put the
app's own record.

- **Storage:** `@jskit-ai/storage-runtime` provides `runtime.storage`; the
  driver is `JSKIT_STORAGE_DRIVER` (`fs` by default in development and test,
  `s3` with the `JSKIT_STORAGE_S3_*` settings, `memory` for tests), and copies
  on several servers share files only through `s3`
  ([Run on more than one server, Files](/guide/app-setup/more-than-one-server#files)).
  With `APP_ENV=staging` or `production` the server refuses to start until
  the driver is chosen: `JSKIT_STORAGE_DRIVER=s3` with its settings, or
  `JSKIT_STORAGE_DRIVER=fs` with `JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK=true`
  (a folder every copy shares, or one copy only); `JSKIT_STORAGE_FS_BASE_PATH`
  is the folder, `data/storage` under the app by default.
- **The table:** a file people upload goes to storage and the table keeps its
  key; a `blob` field is only for a few bytes the record itself needs
  ([Layer 1](/guide/framework/data-access#layer-1-the-table-resource)). The
  attachments table resource has the record's ownership and its owner column
  (`userId`, hidden, for `ownership: "user"`), the record id, the storage key,
  the original name, the detected type and the size. The record id field
  takes `search: true`: a read filtered on a field without it is refused (422
  `Field not allowed`). Its migration, in the app's `migrations/`, references
  the record's table (`onDelete("CASCADE")`) and keeps `storage_key` unique.
- **Where the code lives:** the record's owner feature (its
  `defineCrudFeature`) owns the attachments table too, so a record's delete
  removes its attachment rows in its own transaction and no capability points
  back at it
  ([Two features that need each other](/guide/framework/data-access#two-features-that-need-each-other)).
  It adds `owns: [attachmentResource]`,
  `requires: { uploads: "runtime.uploads", storage: "runtime.storage" }` (also
  listed in its `package.json` `jskit.capabilities.requires`),
  `decorateRepository` with the attachment queries on
  `resources.<attachments resource name>` (`create`, `get`, `queryAll` by
  record id, `delete`, `deleteWhere` by record id), and `decorateService` with
  the four operations and its own `delete`: it reads the record's storage keys,
  deletes the attachment rows and then the record
  (`service.delete(recordId, txOptions)`) in one `repository.withTransaction`,
  and deletes the files after it commits. The upload, list, read and delete
  operations are the feature's `actions`. List and delete declare a CRUD
  `route` (`GET /:recordId/attachments`, `DELETE
  /:recordId/attachments/:attachmentId` with `statusCode: 204`). Upload and
  read declare none: a CRUD action route builds its input from the request
  without waiting, so it cannot read a multipart file, and it answers JSON, not
  a file's bytes.
- **The two routes:** a small `defineFeature` in the same package requires the
  record feature's capability, `runtime.http` and `runtime.uploads`, and in
  `setup` registers both on `http.router`, each with `auth: "required"`, the
  `actionId` it runs and the CRUD feature's own `surface`. Without the surface
  the action refuses with 403 `ACTION_SURFACE_FORBIDDEN`. A workspace app's
  routes take the workspace route path and validators, as
  [Workspace-scoped features and routes](/guide/app-setup/multi-homing#workspace-scoped-features-and-routes)
  shows. The package lists the routes feature as a second server provider.

  ```js
  router.register("POST", "/api/books/:recordId/attachments", {
    auth: "required",
    surface: "home",
    actionId: ACTION_UPLOAD_ATTACHMENT,
    meta: { tags: ["books"], summary: "Uploads a file to a book." },
    advanced: { fastifySchema: { consumes: ["multipart/form-data"] } }
  }, async function uploadBookAttachment(request, reply) {
    const filePart = await uploads.readSingleMultipartFile(request, { fieldName: "file", required: true, label: "File", maxBytes });
    reply.code(201).send(await request.executeAction({
      actionId: ACTION_UPLOAD_ATTACHMENT,
      input: { recordId: request.params.recordId, stream: filePart.stream, fileName: filePart.fileName }
    }));
  });
  ```

- **Upload:** `runtime.uploads` (from `@jskit-ai/uploads-runtime`, whose
  provider registers multipart support) carries every upload function as a
  member: `uploads.readSingleMultipartFile`, `uploads.readUploadBuffer`,
  `uploads.detectCommonMimeTypeFromBuffer`, `uploads.validateUploadMimeType`,
  `uploads.buildUploadFieldError` and `uploads.createUploadStorageService`.
  The route reads the file with `readSingleMultipartFile(request, options)`
  (`fieldName`, `required`, `label`, `maxBytes`) and runs the upload action
  with the stream. The action's input declares the stream as
  `stream: { type: "none", required: true }`, beside `recordId` and
  `fileName`, and its `channels` are `["api", "internal"]`, since a stream
  never reaches the assistant. The service first reads the record through its
  handle (`repository.get(recordId, {}, options)`), so a record the caller
  can't see answers 404, and counts its files. A refusal before the file is
  read calls `stream.resume()`. It then reads the stream with
  `readUploadBuffer(stream, { maxBytes, fieldName, label })`, checks the real
  bytes with `detectCommonMimeTypeFromBuffer` and
  `validateUploadMimeType(mimeType, policy, { fieldName, label })`, and saves
  with `saveFile({ storageKey, buffer })` of
  `createUploadStorageService({ storage })`. The server makes the key from the
  owner, the record and a random id (`books/<userId>/<recordId>/<randomUUID()>`),
  never from the file's name. When writing the row fails, it deletes the saved
  file. `detectCommonMimeTypeFromBuffer` knows JPEG, PNG and WebP and answers
  `application/octet-stream` for anything else, so for PDFs the app checks the
  leading bytes (`%PDF-`) itself. `@jskit-ai/uploads-runtime` 0.2.53's
  `readUploadBuffer` keeps the first `maxBytes` bytes of a larger multipart
  file as the whole file; the version after it refuses that file as too large
  (`uploads.file.tooLarge`).
  users-core's avatar upload (`/api/settings/profile/avatar`) is the working
  example of the route and the stream.
- **Read and delete:** the `GET /api/books/:recordId/attachments/:attachmentId`
  route runs the read action, which reads the attachment through its handle in
  the request's context, so a file of a record the caller can't see answers 404
  like a missing one. The route sends the bytes from `readFile(storageKey)`
  with the stored type, `Content-Disposition` `inline` for images and
  `attachment` for anything else, `X-Content-Type-Options: nosniff` and
  `Cache-Control: private, no-store`. Deleting the row and the file happen in
  one action: the row in a transaction, the file after it commits. The answer
  of an upload or list names the file's facts, never its storage key.
- **Client, photos:** `createImageUploadRuntime`
  (`@jskit-ai/uploads-image-web/client/composables/createImageUploadRuntime`)
  for a record's photos, with `endpoint`, `fieldName`, `maxNumberOfFiles`,
  `allowedMimeTypes`, `maxUploadBytes` (one shared policy module, imported by
  the server and the client) and `resolveRequestHeaders` sending the session's
  `csrf-token` (from `/api/session`). `createManagedImageAssetRuntime` fits one
  image field, as users-web's account avatar is. Import
  `@jskit-ai/uploads-image-web/client/styles` once in the component, never in
  a module a Node test imports (Node cannot load its CSS). The runtime sets
  Uppy up only where `window` exists; a client test sets `globalThis.window`
  and passes a stand-in Uppy as `dependencies.UppyClass`.
- **Showing a photo:** an `<img>` sends no `Authorization` header, and inside a
  phone app no cookie, so the screen shows each photo through a signed link:
  `signedUrls(paths)` from `@jskit-ai/http-web/client`, one request for a
  screen's photos
  ([Streams, sockets and signed links](/guide/framework/client-features#streams-sockets-and-signed-links)).
  `npm run lint` reports a `src` written with the server path
  (`jskit/server-path-binding`).
- **Client, documents:** a file input whose `FormData` goes through the app's
  JSKIT HTTP client, which sends a `FormData` body as it is; the list of
  attachments is an ordinary `useList()` or CRUD list.
- **Inside a phone app** (an app built with
  [Mobile Capacitor](/guide/app-extras/mobile-capacitor)), the same fields take
  files from the phone's own sources. `@jskit-ai/uploads-runtime`'s
  `UploadsNativeSourceProvider` gives the page its `uploads.nativeSource`:
  the camera and the system photo picker (`@capacitor/camera`, no full library
  permission), document scanning (`@capgo/capacitor-document-scanner`) and the
  document picker (`@capgo/capacitor-file-picker`), each present only when the
  app installed its plugin (^9). An image field's runtime answers them as
  `nativeSources` (`"camera"`, `"photos"`, `"scan"`, `"files"`); offer a button
  for each that calls `pickFrom(source)`, which adds the chosen files to the
  same Uppy, so its type, size and count checks, the editor and the upload are
  the web's. A document field calls `getNativeSource().pick(source, { accept,
  multiple })` and puts the `File` objects it answers into its `FormData`.
  The app's `Info.plist` names why it uses the camera
  (`NSCameraUsageDescription`). Uploads go through JSKIT's HTTP client, so they
  carry the app's session.
- **Shared into the app:** with `@capgo/capacitor-share-target`, what another
  app shares (Android's `SEND` intent; on iOS, the
  [share extension pattern](/patterns/mobile/ios-share-extension)) waits in
  `mobile-capacitor`'s share inbox (`client.mobile-share-in`), which opens the
  app's page at `config.mobile.shareIn.path`. That page calls `takeShared()`
  once and hands `files` to its upload field.
- **Refusals** carry their field error from `buildUploadFieldError`, shown
  beside the control; a lost connection is reported through JSKIT's request
  recovery.

## Proof

Prove each behaviour at the cheapest level, never against development data
and never against a real bucket: tests use `JSKIT_STORAGE_DRIVER=memory`, given
in the test server's test-only environment, built as
[Data access, Tests](/guide/framework/data-access#tests) shows
(`createServer({ runtimeEnv: { ...runtimeEnv, JSKIT_STORAGE_DRIVER: "memory" } })`).

- **Server tests** (`jskit test --databases`, in files named
  `<name>.integration.test.js`, through `app.inject`, each person signed in as
  [Data access, Tests](/guide/framework/data-access#tests) shows): upload, list,
  read and delete as the author; a reader without access gets 404 reading and
  uploading; too large and wrong-type files refused with their field error, a
  file whose name says `.jpg` but whose bytes are not refused; an eleventh file
  refused; the answer names no storage key; the file goes with its record; a
  signed link (`POST /api/session/links`) opens the photo with no cookie;
  listing a record's attachments takes the same number of statements at 2 and
  10 files (`expectFlatQueries()`, `sizes: [2, 10]`, 10 being the most a record
  holds).
- **Client tests:** the upload control's states (pending, refused, done).
- **Browser tests** (`npm run test:e2e`): attach a photo with
  `setInputFiles`, crop it, see it on the record; at 390 and 1280 px.

## Leftovers for the person

- The bucket and its access key for staging and production when the app runs
  on more than one server.
- Uploading real photos from their own phones: the camera, the photo picker,
  a scan, the document picker, and sharing a photo and a PDF into the app.
