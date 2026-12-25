# Changelog

## Unreleased

## 0.1.254 - 2026-12-23

Entries of the releases up to 0.1.254. Those releases did not date their entries, so they are not split by version.

- **Breaking.** `defineTableResource` checks a `type: "blob"` field: it needs `maxBytes`, the most bytes a value holds, as a whole number from 1, and takes no `search`, `indexed`, `unique`, `sortable`, `defaultTo` or `belongsTo`; `maxBytes` on any other field is refused, pointing a string to `maxLength`. A blob was a field json-rest-schema passed through unchecked, of any size, read by every list. Upgrading: give each blob field `maxBytes`, no more than its column holds (MySQL's and MariaDB's `BLOB` holds 65,535 bytes, `MEDIUMBLOB` 16 MiB), and drop its `search`, `indexed`, `unique`, `sortable`, `defaultTo` or `belongsTo`; another field's `maxBytes` becomes a string's `maxLength`, or goes.
- `defineTableResource` checks `foreignKeys`, the table's real database foreign keys in json-rest-api's shape (`{ columns, referencedTableName, referencedColumns?, name?, deleteRule?, updateRule? }`): `columns` name schema fields, `referencedColumns` the other table's columns (required for a key over several columns, `id` otherwise), and any other key is refused. json-rest-api receives it as before; from 3.1.0 it relies on it to skip a visibility query per linked type in a system context, so `jskit test --databases` checks each declaration against the database.
