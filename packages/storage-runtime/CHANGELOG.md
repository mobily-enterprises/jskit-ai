# Changelog

## Unreleased

- **Fix.** With `JSKIT_STORAGE_DRIVER=s3`, `runtime.storage`'s `getKeys` and `clear` see every object, not only the first 1,000. S3 answers a listing 1,000 keys at a time: JSKIT's listing under `JSKIT_STORAGE_S3_PREFIX` read one page, and without a prefix unstorage's `s3` driver read one page of the whole bucket. Both now list with ListObjectsV2 and follow its continuation token to the end, with S3's `prefix` parameter set to the base. `clear` deletes what it listed with DeleteObjects, 1,000 keys a request, and refuses naming each key S3 did not delete; the access key needs no new permission (`s3:ListBucket` and `s3:DeleteObject`).

## 0.1.310 - 2026-12-31

- Released for its dependencies' updates; no changes of its own.

## 0.1.309 - 2026-12-23

Entries of the releases up to 0.1.309. Those releases did not date their entries, so they are not split by version.

- `JSKIT_STORAGE_S3_PREFIX` puts every `runtime.storage` key under a folder in the S3 bucket, such as `jskit`, so JSKIT can share a bucket with another application. It is normalised to no leading slash and exactly one trailing `/`. Reads, writes and deletes go to `<prefix>/<key>`. `getKeys` and `clear` list with S3's `prefix` parameter, so they never return or remove objects outside the prefix; before this, unstorage's `s3` driver listed the whole bucket. A key, or a prefix, with a `.` or `..` part refuses, because the URL would resolve it outside the prefix. Unset, or only slashes, keeps keys at the bucket's root as before.

- In staging and production (`APP_ENV=staging` or `APP_ENV=production`), `runtime.storage` no longer quietly keeps files in a folder on each machine, where an upload, profile picture or mobile live-update bundle one instance saved is missing on the others. Startup refuses unless `JSKIT_STORAGE_DRIVER=s3` with its `JSKIT_STORAGE_S3_*` settings, or `JSKIT_STORAGE_DRIVER=fs` with `JSKIT_STORAGE_FS_STAGING_OR_PRODUCTION_ACK=true`, the operator's word that `JSKIT_STORAGE_FS_BASE_PATH` is a folder every instance shares or that the app runs as one instance only. The error says which setting is missing and names both fixes. Only `true` acknowledges. Development and test keep `fs` as the default. Breaking for a staging or production deployment that relied on the default: set one of the two before upgrading.

- `JSKIT_STORAGE_DRIVER=s3` keeps `runtime.storage` in an S3 bucket, or an S3-compatible store such as R2 or MinIO, through unstorage's own `s3` driver, so copies of an app on several servers share their uploads and profile pictures. Its settings are `JSKIT_STORAGE_S3_BUCKET`, `JSKIT_STORAGE_S3_REGION`, `JSKIT_STORAGE_S3_ACCESS_KEY_ID` and `JSKIT_STORAGE_S3_SECRET_ACCESS_KEY`, required, and `JSKIT_STORAGE_S3_ENDPOINT`, AWS's regional address when empty. A missing required one refuses at startup, naming each and no value, and the driver the storage shows names the secret `[redacted]`. The package now installs `aws4fetch`, which unstorage's `s3` driver signs its requests with and declares only as an optional peer. The new README says what the driver does not do: it lists only a bucket's first 1,000 objects, so `getKeys` and `clear` are short past that, and `getMeta` has no size or time.
