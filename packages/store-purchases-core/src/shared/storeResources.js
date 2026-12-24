import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource";

const dateTime = Object.freeze({ type: "dateTime", storage: { writeSerializer: "datetime-utc" } });

/**
 * A purchase intent: before buying, the server records who buys which product for which subject, under a random UUID
 * the store carries back (Apple's appAccountToken, Google's obfuscatedAccountId). The buyer owns it.
 */
const storeIntentResource = defineTableResource({
  name: "storePurchaseIntents",
  tableName: "store_purchase_intents",
  ownership: "user",
  foreignKeys: [{ columns: ["userId"], referencedTableName: "users" }],
  schema: {
    userId: { type: "id", required: true, search: true },
    token: { type: "string", required: true, maxLength: 36, search: true },
    subjectId: { type: "string", required: true, maxLength: 200 },
    productId: { type: "string", required: true, maxLength: 120 },
    expiresAt: { ...dateTime, required: true },
    createdAt: dateTime,
    updatedAt: dateTime
  }
});

/**
 * The money ledger: one row per store transaction, keyed `<source>:<environment>:<transactionId>`, with its money
 * facts, the grant it made, its refund, and what reconciliation matched. Only this package's system context reaches it.
 */
const storeLedgerResource = defineTableResource({
  name: "storePurchaseLedger",
  tableName: "store_purchase_ledger",
  ownership: "system",
  idProperty: "id",
  schema: {
    id: { type: "string", primary: true, required: true, maxLength: 255 },
    source: { type: "string", required: true, maxLength: 16, search: true },
    environment: { type: "string", required: true, maxLength: 16, search: true },
    transactionId: { type: "string", required: true, maxLength: 200, search: true },
    originalTransactionId: { type: "string", nullable: true, maxLength: 200 },
    purchaseToken: { type: "string", nullable: true, maxLength: 1000 },
    purchaseTokenHash: { type: "string", nullable: true, maxLength: 64, search: true },
    productId: { type: "string", nullable: true, maxLength: 120, search: true },
    storeProductId: { type: "string", required: true, maxLength: 200, search: true },
    storefront: { type: "string", nullable: true, maxLength: 16 },
    buyerUserId: { type: "string", nullable: true, maxLength: 64 },
    subjectId: { type: "string", nullable: true, maxLength: 200 },
    attributed: { type: "boolean", required: true },
    priceMilli: { type: "integer", nullable: true },
    currency: { type: "string", nullable: true, maxLength: 3 },
    priceStatus: { type: "string", required: true, maxLength: 16 },
    commissionRate: { type: "number", nullable: true },
    commissionMilli: { type: "integer", nullable: true },
    proceedsMilli: { type: "integer", nullable: true },
    moneyStatus: { type: "string", required: true, maxLength: 16, search: true },
    purchasedAt: { ...dateTime, required: true, search: true },
    expiresAt: { ...dateTime, nullable: true },
    refundState: { type: "string", nullable: true, maxLength: 16, search: true },
    refundedAt: { ...dateTime, nullable: true, search: true },
    refundReason: { type: "string", nullable: true, maxLength: 64 },
    grantReference: { type: "string", nullable: true, maxLength: 150 },
    takeBackReference: { type: "string", nullable: true, maxLength: 150 },
    acknowledgedAt: { ...dateTime, nullable: true },
    reportName: { type: "string", nullable: true, maxLength: 200 },
    reportPeriod: { type: "string", nullable: true, maxLength: 32 },
    reportTaxMilli: { type: "integer", nullable: true },
    reportProceedsMilli: { type: "integer", nullable: true },
    payoutPeriod: { type: "string", nullable: true, maxLength: 32 },
    createdAt: dateTime,
    updatedAt: dateTime
  },
  searchSchema: {
    ids: { type: "array", oneOf: ["id"], filterOperator: "in" },
    transactionIds: { type: "array", oneOf: ["transactionId"], filterOperator: "in" },
    purchasedFrom: { type: "dateTime", oneOf: ["purchasedAt"], filterOperator: ">=" },
    purchasedBefore: { type: "dateTime", oneOf: ["purchasedAt"], filterOperator: "<" },
    refundedFrom: { type: "dateTime", oneOf: ["refundedAt"], filterOperator: ">=" },
    refundedBefore: { type: "dateTime", oneOf: ["refundedAt"], filterOperator: "<" }
  }
});

export { storeIntentResource, storeLedgerResource };
