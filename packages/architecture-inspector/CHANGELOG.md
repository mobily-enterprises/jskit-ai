# Changelog

## Unreleased

- The call cache resolves every member call the checker cannot resolve again on each run (argument flow, `defineFeature` injection and `receiver-name`), and a reused file whose such calls now resolve otherwise is resolved again, so a warm run gives the same calls as a cold one when another file passes a second value or declares a second function of the same name.
- The call cache names cached calls by their index in the file's call order rather than their start offset, so calls that start together (`make().execute(first)`) keep their own call sites in a reused file. The cache schema is `jskit.architecture-calls-cache.v4`; an earlier cache means one cold run.
- A `useCommand` whose `buildCommandOptions` returns a `method` that is not a literal matches any method, as the built method overrides `writeMethod` and POST at runtime, instead of being matched as POST.
- `--api-base-path` (library option `apiBasePath`) no longer prefixes a `router.register` path built from `resolveScopedApiBasePath`, which already carries the API base path.
