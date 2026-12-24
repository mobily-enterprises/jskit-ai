import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { createSchema } from "json-rest-schema";

const ACTION_READ_MONTHLY_TOTALS = "invoices.rollup.monthly-totals.read";

/** The fields every invoice rollup query shares, spread first into each definition: they run on the admin surface. */
const ROLLUP_QUERY = Object.freeze({
  version: 1,
  kind: "query",
  channels: ["api", "assistant", "internal"],
  surfaces: ["admin"]
});

/** Which page of monthly totals to read, from 1. */
const monthlyTotalsInputValidator = deepFreeze({
  schema: createSchema({
    page: { type: "integer", required: true, min: 1 }
  })
});

/** @param {{ invoiceRollup: import("./types.js").InvoiceRollup }} dependencies */
function createInvoiceRollupActions({ invoiceRollup }) {
  return Object.freeze([
    Object.freeze({
      ...ROLLUP_QUERY,
      id: ACTION_READ_MONTHLY_TOTALS,
      input: monthlyTotalsInputValidator,
      output: null,
      execute: (input, context) => invoiceRollup.totalsByMonth(input, { context })
    })
  ]);
}

export { ACTION_READ_MONTHLY_TOTALS, createInvoiceRollupActions };
