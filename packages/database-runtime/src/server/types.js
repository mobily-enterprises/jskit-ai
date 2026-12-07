// The types of the database capabilities, for features that require them.

/** @typedef {ReturnType<typeof import("./database.js").createDatabase>} RuntimeDatabase */
/** @typedef {ReturnType<typeof import("./rateLimits.js").createDatabaseRateLimits>} DatabaseRateLimits The `runtime.http.rate-limits` this package provides: routes' rate-limit counts in the application's database, which every server shares. */
/** @typedef {import("knex").Knex} RuntimeKnex A Knex client: the one `runtime.database` shares, or one an application passes in. */
/** @typedef {import("knex").Knex.Transaction} RuntimeKnexTransaction A Knex transaction: the `trx` a repository or service call runs in. */
/** @typedef {import("knex").Knex.QueryBuilder} RuntimeKnexQueryBuilder A Knex query that a hook or helper narrows. */

/**
 * The `runtime.database.driver` capability: the shared exports of the
 * installed dialect package (`@jskit-ai/database-runtime-mysql` or
 * `@jskit-ai/database-runtime-postgres`). Each driver package implements this
 * contract; `runtime.database` reads its dialect from it.
 * @typedef {object} RuntimeDatabaseDriver
 * @property {string} DIALECT_ID The dialect id: "mysql2" or "pg".
 */

export {};
