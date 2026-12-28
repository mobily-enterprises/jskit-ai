import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createPackageTestKnex, createTestResourceRuntime, expectFlatQueries, expectScoped } from "@jskit-ai/resource-runtime/test";

const variations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../patterns/feature-package/example/variations");
const [{ invoiceResource }, { createInvoiceRollup }] = await Promise.all([
  import(path.join(variations, "invoiceResource.js")),
  import(path.join(variations, "ownedTableRepository.js"))
]);

// The feature package pattern's invoice rollup on a real handle, as its Verification asks: SQLite in memory, or on a
// DB_CLIENT=pg or mysql2 run a schema or database of its own (createPackageTestKnex).
async function rollupFixture(t) {
  const knex = await createPackageTestKnex(t, { environment: process.env });
  const runtime = await createTestResourceRuntime({ knex, createTables: true });
  const { invoices } = await runtime.own("feature.invoice-rollup", [invoiceResource]);
  const systemContext = runtime.declareSystemScope("feature.invoice-rollup", "tests")("check the rollup's scope");
  return { knex, invoices, systemContext, rollup: createInvoiceRollup({ invoices }) };
}

const workspace = (id) => ({ context: { workspace: { id: String(id) } } });

function invoicesOf(count) {
  return Array.from({ length: count }, (_, index) => ({
    status: index % 2 === 0 ? "paid" : "open",
    amount: 10,
    issuedAt: `2026-0${1 + (index % 3)}-15T12:00:00.000Z`
  }));
}

test("the invoice rollup totals each month's invoices by status, one page of groups at a time", async (t) => {
  const { invoices, rollup } = await rollupFixture(t);
  await invoices.createMany(invoicesOf(12), { ...workspace(1), returning: "none" });

  const { rows, page } = await rollup.totalsByMonth({ page: 1 }, workspace(1));
  assert.equal(page.size, 50);
  assert.equal(page.number, 1);
  assert.equal(page.hasMore, false);
  assert.deepEqual(
    rows.map((row) => [String(row.month).slice(0, 7), row.status, Number(row.invoices), Number(row.amount)]),
    [
      ["2026-01", "open", 2, 20], ["2026-01", "paid", 2, 20],
      ["2026-02", "open", 2, 20], ["2026-02", "paid", 2, 20],
      ["2026-03", "open", 2, 20], ["2026-03", "paid", 2, 20]
    ]
  );
});

test("the invoice rollup never reads another workspace's invoices", async (t) => {
  const { invoices, rollup, systemContext } = await rollupFixture(t);
  const totals = await expectScoped({
    environment: process.env,
    handles: [invoices],
    systemContext,
    owners: [workspace(1), workspace(2)],
    seed: (owner) => invoices.createMany(invoicesOf(6), { ...owner, returning: "none" }),
    run: (owner) => rollup.totalsByMonth({ page: 1 }, owner)
  });
  assert.equal(totals.rows.reduce((sum, row) => sum + Number(row.invoices), 0), 6);
});

test("the invoice rollup sends as many statements for many invoices as for a few", async (t) => {
  const { knex, invoices, rollup } = await rollupFixture(t);
  let owner = 0;
  await expectFlatQueries({
    knex,
    environment: process.env,
    sizes: [6, 300],
    seed: async (size) => {
      owner += 1;
      await invoices.createMany(invoicesOf(size), { ...workspace(owner), returning: "none" });
      return workspace(owner);
    },
    run: (seeded) => rollup.totalsByMonth({ page: 1 }, seeded)
  });
});
