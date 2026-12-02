# Changelog

## Unreleased

- Takes tar 8.0.5 (GHSA-25mm-r35j-6hgm: tar before 8.0.0). The readers of package archives (the published tarball and the candidate compared with it, and the manifest of a custom pack command's tarball) read each entry's body in tar 8's awaited `onEntry`, since tar 8's entries are no longer streams.
- Every npm the release starts (its registry lookups, packs and downloads, the lockfile refresh, `whoami`, `publish`, `dist-tag` and `pin`'s install) runs with `npm_config_update_notifier=false`. The lookups, packs and downloads use a new `--cache`, which holds no record of an earlier update check, so each of them also asked the registry for a newer npm.
