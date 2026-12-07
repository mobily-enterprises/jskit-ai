/**
 * The statements a Knex runs on realtime_deliveries, read from Knex's `query` events, and a wait until none is
 * running, so a test that moves mocked timers on counts each timer's statements after they ran.
 * @param {import("knex").Knex} knex
 */
function countStatements(knex) {
  const statements = [];
  let running = 0;
  knex.on("query", ({ sql }) => {
    running += 1;
    statements.push(sql);
  });
  knex.on("query-response", () => { running -= 1; });
  knex.on("query-error", () => { running -= 1; });
  const onTable = (kind) => statements.filter((sql) => sql.trim().toLowerCase().startsWith(kind) && sql.includes("realtime_deliveries")).length;
  return {
    reads: () => onTable("select"),
    deletes: () => onTable("delete"),
    reset() {
      statements.length = 0;
    },
    /** Resolves once no statement has run for several turns of the event loop. */
    async settled() {
      for (let quiet = 0; quiet < 5;) {
        await new Promise((resolve) => setImmediate(resolve));
        quiet = running === 0 ? quiet + 1 : 0;
      }
    }
  };
}

/**
 * Moves mocked timers and the test's clock on, 500 ms at a time, letting each timer's statements finish.
 * @param {import("node:test").TestContext} t
 * @param {{ at: number }} clock
 * @param {ReturnType<typeof countStatements>} statements
 * @param {number} ms
 */
async function elapse(t, clock, statements, ms) {
  for (let elapsed = 0; elapsed < ms; elapsed += 500) {
    clock.at += 500;
    t.mock.timers.tick(500);
    await statements.settled();
  }
}

export { countStatements, elapse };
