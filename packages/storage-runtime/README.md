# @jskit-ai/storage-runtime

Provides `runtime.storage`: an [unstorage](https://unstorage.unjs.io) storage
over the driver the environment selects. Uploads and avatars
(`@jskit-ai/uploads-runtime`, `@jskit-ai/users-core`) keep their files in it,
through `setItemRaw`, `getItemRaw` and `removeItem`.

## Drivers

`JSKIT_STORAGE_DRIVER` selects one; any other value refuses at startup.

| Driver | Files live | Settings |
| --- | --- | --- |
| `fs` (default in development and test) | in a folder on this machine | `JSKIT_STORAGE_FS_BASE_PATH`, `data/storage` under the app by default; in staging and production also `JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK=true` (below) |
| `memory` | in the process, gone when it stops | none; for tests |
| `s3` | in an S3 bucket or an S3-compatible store (R2, MinIO) | below |

`s3` passes its settings to unstorage's own `s3` driver:

| Setting | Required | Meaning |
| --- | --- | --- |
| `JSKIT_STORAGE_S3_BUCKET` | yes | the bucket's name |
| `JSKIT_STORAGE_S3_REGION` | yes | its region; `auto` for Cloudflare R2 |
| `JSKIT_STORAGE_S3_ENDPOINT` | no | the store's address, for R2, MinIO or another S3-compatible store; AWS's `https://s3.<region>.amazonaws.com` when empty |
| `JSKIT_STORAGE_S3_ACCESS_KEY_ID` | yes | the access key's id |
| `JSKIT_STORAGE_S3_SECRET_ACCESS_KEY` | yes | the access key's secret |
| `JSKIT_STORAGE_S3_PREFIX` | no | a folder in the bucket that every key goes under, such as `jskit`, for a bucket shared with another application; the bucket's root when empty |

A required setting that is missing refuses at startup with
`JSKIT_STORAGE_DRIVER=s3 needs <settings>, which are not set.`, naming each
one and no value. The secret stays out of logs: S3's errors carry none, and the
driver the storage shows (`storage.getMount().driver.options`) names it
`[redacted]`. Keep the settings in the environment, never in Git.

The driver addresses an object as `<endpoint>/<bucket>/<key>` (path style), a
key such as `users/avatars/7/avatar` becoming that path, and signs each request
with AWS Signature Version 4 through `aws4fetch`, which this package installs
for it. The access key needs `s3:GetObject`, `s3:PutObject`,
`s3:DeleteObject` and `s3:ListBucket` on the bucket.

### A bucket shared with another application

Set `JSKIT_STORAGE_S3_PREFIX`, and every key goes under that folder: with
`jskit`, `users/avatars/7/avatar` is the object `jskit/users/avatars/7/avatar`.
The value is normalised: no leading slash and exactly one `/` before the key,
so `jskit`, `/jskit` and `jskit/` are the same, and a value of only slashes
means no prefix. A value with a `.` or `..` part refuses at startup.

With a prefix, reads, writes and deletes reach only objects under it, and a
key with a `.` or `..` part (plain or as `%2e`) refuses before any request,
because the URL would resolve it outside the prefix. `getKeys` and `clear`
list with S3's `prefix` parameter, so they never see or remove another
application's objects, and return keys without the prefix. The
access key can then be limited to `<prefix>/*` for objects, and to that
prefix for `s3:ListBucket`.

Without `JSKIT_STORAGE_S3_PREFIX`, keys start at the bucket's root, as before.

### Listing and clearing

`getKeys(base)` and `clear()` read every page of the listing
(ListObjectsV2, which S3 answers 1,000 keys at a time, followed by its
continuation token), with S3's `prefix` parameter set to the base, so they
see every object however many the bucket holds. unstorage 1.17.5's own `s3`
driver reads only the listing's first page, of the whole bucket whatever base
is asked for, so JSKIT lists instead of it, with the same credentials.
`clear()` deletes what it listed with DeleteObjects, 1,000 keys a request, and
refuses naming each key S3 did not delete.

Without a prefix, give the storage a bucket of its own: its keys start at the
bucket's root, and `clear()` removes every object in the bucket.

### What `s3` does not do

- `getMeta()` returns only the object's `x-amz-meta-*` headers, with no size
  or modification time.

JSKIT's own packages never list, clear or read metadata; they save, read and
remove files by key, which `s3` does in full.

## More than one server

Copies of an app on several servers share their files only through `s3`: with
`fs`, a file one server saved is missing on the others, unless
`JSKIT_STORAGE_FS_BASE_PATH` is a folder every server mounts.

So in staging and production (`APP_ENV=staging` or `APP_ENV=production`)
nothing picks `fs` for you. The app starts only with one of:

- `JSKIT_STORAGE_DRIVER=s3` and its settings, or
- `JSKIT_STORAGE_DRIVER=fs` and `JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK=true`,
  your word that `JSKIT_STORAGE_FS_BASE_PATH` is a folder every instance
  shares, or that the app runs as one instance only. Only `true` gives it.

Without either, startup refuses with an error that says which setting is
missing and names both fixes. `JSKIT_STORAGE_DRIVER=memory` is not checked.
Development and test keep `fs` as the default and ignore the
acknowledgement. See
[Run on more than one server](https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/more-than-one-server).
