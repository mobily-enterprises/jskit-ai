# Repository verification

Coordinates workspace checks, generated documentation and catalogue artifacts,
and the continuous-integration workflows of the JSKIT repository.

## Sources

- Main: `package.json`
- `scripts/agent-docs-outputs.mjs`
- `scripts/build-agent-docs.mjs`
- `scripts/check-generated-files.mjs`
- `.github/workflows/verify.yml`
- `.github/workflows/publish-packages.yml`

## Public contract

`npm run verify` is the local aggregate check for lint, release contracts,
runtime dependency boundaries, CI declarations, package metadata, generated
artifacts, and workspace tests. `npm run agent-docs:build` and
`npm run catalog:build` write the generated documentation and catalogue paths,
and `npm run generated:check` fails on a stale one. Releases run through the
published `@jskit-ai/release` tool, explained in `release.md`; the root
`package.json` `jskitRelease` field declares JSKIT's regeneration step and
nested pattern/example manifests for it.
