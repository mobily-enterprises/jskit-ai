# Changelog

## Unreleased

## 0.2.0 - 2026-12-31

- **Breaking.** The presets lint TypeScript files (`.ts`, `.mts`, `.cts`), such as an app's Playwright specs `tests/e2e/*.spec.ts` and the helpers they import, with the same rules as JavaScript, where `eslint .` used to skip every one in silence: `baseConfig` reads them with `@typescript-eslint/parser` (no type-aware rules), and `nodeConfig`, `webConfig`, `vueConfig`, `typedFeaturesConfig`, `clientFeaturesConfig`, `dataAccessConfig` and the formatter rules select them beside the JavaScript they already did. `no-unused-vars` is typescript-eslint's for TypeScript files (`@typescript-eslint/no-unused-vars`, same options), since ESLint's own reports a type's names, such as an interface method's parameter. Declaration files (`**/*.d.ts`) are ignored. `@typescript-eslint/parser`, `@typescript-eslint/eslint-plugin` and `typescript` are dependencies of the preset, so an app needs no setup of its own; an app with TypeScript sources now sees their findings.

## 0.1.262 - 2026-12-29

- `jskit/no-duplicate-helper` and `jskit/named-repeated-type` leave `*.spec.*` and `*.vitest.*` files out of the package sources they compare a file with, as they did `*.test.*` files and as the README says. A helper repeated only in a `reader.spec.js` beside it was reported as a duplicate.
- The data-access rules now check an application's own `src/client/`: only a package's `src/client` (`packages/*/src/client`, `tooling/*/src/client`) is skipped as client code, as the README and the data-access guide say. Server code an app keeps under its root `src/client/` was reported by none of the six rules.
- `typedFeaturesConfig` (and the typed-features warnings of `baseConfig`) and `formatterConfig` leave `*.spec.*` and `*.vitest.*` files alone, as they did `*.test.*` and as the size limits, the client-features rules and the data-access rules already did. A `src/server/reader.spec.js` was held to the typed-features rules and formatted.
- Node 22 is no longer supported: `engines.node` is now `^24.0.0 || ^26.0.0`, the Node versions the verify workflow runs.

## 0.1.261 - 2026-12-12

Entries of the releases up to 0.1.261. Those releases did not date their entries, so they are not split by version.

- `jskit/sql-literal` reads the FROM ending `IS [NOT] DISTINCT FROM` as the comparison it is: `whereRaw("(?? ->> 'lead') is not distinct from null", [column])` was refused with "whereRaw() holds FROM, a statement or a subquery". A subquery after it (`is distinct from (select x from y)`) is still refused.
- New rule `jskit/no-process-state`, part of the typed-features rules (`typedFeaturesConfig`, and as a warning on `**/src/server/**` through `baseConfig`): it reports server state kept in one process's memory, a module-level `new Map()`, `new Set()`, array literal or object literal declared with `let` or `var`, or declared with `const` and changed by a function in the module (a mutating method such as `set`, `add`, `delete`, `push` or `splice`, a written, incremented or deleted member, or `Object.assign` onto it). Every JSKIT app is multi-instance with no sticky routing, so state a later request must find lives in the database or another shared store. A frozen value, a lookup table nothing changes, a table the module's top-level statements fill while it loads, and a `WeakMap` or `WeakSet` are not reported, and neither is a `create*` factory's own collection, which the code alone cannot tell from per-call or per-process data. The finding links the typed-features guide's new [Multi-instance state](https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features#multi-instance-state) section.
- `jskit/allow-comment-form` takes two new reason prefixes: `per-process: <what it is>` for server data that is truly the process's own (a cache built from code, a registry filled at boot, a per-process connection pool), and `multi-instance gap: <what>, tracked` for state a later request must find that one process still keeps, a known gap.
