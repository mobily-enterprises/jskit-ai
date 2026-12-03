import { createSchema } from "json-rest-schema";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";

const productsInput = deepFreeze({ schema: createSchema({}), mode: "replace" });

const createIntentInput = deepFreeze({
  schema: createSchema({
    productId: { type: "string", required: true, minLength: 1, maxLength: 120 },
    subjectId: { type: "string", required: true, minLength: 1, maxLength: 200 }
  }),
  mode: "create"
});

const appleTransactionInput = deepFreeze({
  schema: createSchema({
    signedTransaction: { type: "string", required: true, minLength: 1, maxLength: 20000 }
  }),
  mode: "create"
});

const googlePurchaseInput = deepFreeze({
  schema: createSchema({
    productId: { type: "string", required: true, minLength: 1, maxLength: 200 },
    purchaseToken: { type: "string", required: true, minLength: 1, maxLength: 1000 }
  }),
  mode: "create"
});

const reconcileInput = deepFreeze({
  schema: createSchema({
    source: { type: "string", required: true, enum: ["app_store", "google_play"] },
    environment: { type: "string", required: true, enum: ["sandbox", "production"] },
    reportName: { type: "string", required: true, minLength: 1, maxLength: 200 },
    report: { type: "string", required: true, minLength: 1, maxLength: 20_000_000 },
    // The report's period, for Apple's totals: the purchases from `from` to before `before` (ISO dates).
    from: { type: "string", required: true, minLength: 10, maxLength: 30 },
    before: { type: "string", required: true, minLength: 10, maxLength: 30 }
  }),
  mode: "create"
});

export { appleTransactionInput, createIntentInput, googlePurchaseInput, productsInput, reconcileInput };
