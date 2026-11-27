# Changelog

## Unreleased

- Every npm the release starts (its registry lookups, packs and downloads, the lockfile refresh, `whoami`, `publish`, `dist-tag` and `pin`'s install) runs with `npm_config_update_notifier=false`. The lookups, packs and downloads use a new `--cache`, which holds no record of an earlier update check, so each of them also asked the registry for a newer npm.
