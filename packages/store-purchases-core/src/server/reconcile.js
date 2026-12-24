// Reconciling the ledger with the stores' own financial reports, which the owner downloads: Google Play's earnings
// report (a CSV with a row per order and charge, fee, tax or refund) is matched per order id; Apple's financial report
// (tab-separated, one row per product, country and price for a period, with no transaction ids) is matched as totals
// per product.

const toMilli = (value) => Math.round(Number(String(value ?? "").replace(/,/gu, "")) * 1000);

/** One CSV line's fields, quoted fields included. */
function csvFields(line) {
  const fields = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quoted && character === "\"" && line[index + 1] === "\"") {
      field += "\"";
      index += 1;
    } else if (character === "\"") {
      quoted = !quoted;
    } else if (character === "," && !quoted) {
      fields.push(field);
      field = "";
    } else {
      field += character;
    }
  }
  fields.push(field);
  return fields;
}

function table(text, split) {
  const [header, ...lines] = String(text || "").replace(/^\uFEFF/u, "").split(/\r?\n/u).filter((line) => line.trim());
  const names = split(header).map((name) => name.trim());
  return lines.map((line) => Object.fromEntries(split(line).map((value, index) => [names[index], value.trim()])));
}

/**
 * Google Play's earnings report, folded per order: its charge (in the buyer's currency), Google's fee and the tax (in
 * the merchant's currency), and whether it was refunded.
 * @param {string} text
 */
function parseGoogleEarnings(text) {
  const orders = new Map();
  for (const row of table(text, csvFields)) {
    const orderId = row.Description;
    if (!orderId) continue;
    const order = orders.get(orderId) || { orderId, period: String(row["Transaction Date"] || ""), priceMilli: null, currency: null, feeMilli: 0, taxMilli: 0, proceedsMilli: 0, refunded: false };
    const merchant = toMilli(row["Amount (Merchant Currency)"]);
    const type = row["Transaction Type"];
    if (type === "Charge") {
      order.priceMilli = toMilli(row["Amount (Buyer Currency)"]);
      order.currency = row["Buyer Currency"] || null;
    }
    if (type === "Google fee") order.feeMilli += -merchant;
    if (type === "Tax") order.taxMilli += merchant;
    if (/refund/iu.test(type)) order.refunded = true;
    order.proceedsMilli += merchant;
    orders.set(orderId, order);
  }
  return [...orders.values()];
}

/**
 * Apple's financial report, totalled per product: units sold less units returned, and the partner share (proceeds).
 * @param {string} text
 */
function parseAppleFinancial(text) {
  const products = new Map();
  for (const row of table(text, (line) => line.split("\t"))) {
    const productId = row["Vendor Identifier"];
    const quantity = Number(row.Quantity);
    if (!productId || !Number.isFinite(quantity)) continue;
    const total = products.get(productId) || { productId, period: `${row["Start Date"]}..${row["End Date"]}`, units: 0, proceedsMilli: 0, currency: row["Partner Share Currency"] || null };
    total.units += quantity;
    total.proceedsMilli += toMilli(row["Extended Partner Share"] || Number(row["Partner Share"]) * quantity);
    products.set(productId, total);
  }
  return [...products.values()];
}

/**
 * Google: each report order against its ledger row. Answers the ledger changes and the differences.
 * @param {ReturnType<typeof parseGoogleEarnings>} orders
 * @param {ReadonlyArray<Record<string, any>>} rows The ledger rows of those orders.
 * @param {string} reportName
 */
function matchGoogle(orders, rows, reportName) {
  const byOrder = new Map(rows.map((row) => [row.transactionId, row]));
  const changes = [];
  const differences = [];
  for (const order of orders) {
    const row = byOrder.get(order.orderId);
    if (!row) {
      differences.push({ kind: "missing_in_ledger", reference: order.orderId });
      continue;
    }
    if (row.priceMilli !== null && order.priceMilli !== null && row.priceMilli !== order.priceMilli) {
      differences.push({ kind: "amount_mismatch", reference: order.orderId, ledger: row.priceMilli, report: order.priceMilli });
    }
    if (order.refunded && !row.refundState) differences.push({ kind: "refund_unknown", reference: order.orderId });
    changes.push({
      id: row.id,
      priceMilli: row.priceMilli ?? order.priceMilli,
      currency: row.currency ?? order.currency,
      priceStatus: "reported",
      commissionMilli: order.feeMilli,
      reportTaxMilli: order.taxMilli,
      reportProceedsMilli: order.proceedsMilli,
      moneyStatus: "reconciled",
      reportName,
      reportPeriod: order.period.slice(0, 7),
      payoutPeriod: order.period.slice(0, 7)
    });
  }
  return { changes, differences };
}

/**
 * Apple: each product's report total against the ledger's net units of that product in the period, as Apple's report
 * counts them: purchases made in the period (attributed or not) less refunds made in it, whenever their purchase was.
 * Answers the matched products, each with its proceeds per unit, and the differences.
 * @param {ReturnType<typeof parseAppleFinancial>} totals
 * @param {ReadonlyArray<{ storeProductId: string, units: number }>} units The period's net units per store product.
 */
function matchApple(totals, units) {
  if (!Array.isArray(units) || units.some((entry) => typeof entry?.storeProductId !== "string" || !Number.isInteger(entry.units))) {
    throw new TypeError("matchApple(totals, units) takes the period's net units per store product, [{ storeProductId, units }], " +
      "not the period's ledger rows: count them with the ledger's unitsInPeriod() and mark the matched products' rows reconciled.");
  }
  const byProduct = new Map(units.map((entry) => [entry.storeProductId, entry.units]));
  const matched = [];
  const differences = [];
  for (const total of totals) {
    const ledgerUnits = byProduct.get(total.productId) ?? 0;
    byProduct.delete(total.productId);
    if (ledgerUnits !== total.units) {
      differences.push({ kind: "units_mismatch", reference: total.productId, ledger: ledgerUnits, report: total.units });
      continue;
    }
    matched.push({ productId: total.productId, share: ledgerUnits ? Math.round(total.proceedsMilli / ledgerUnits) : 0, period: total.period });
  }
  for (const [productId, ledgerUnits] of byProduct) {
    if (ledgerUnits) differences.push({ kind: "missing_in_report", reference: productId, ledger: ledgerUnits });
  }
  return { matched, differences };
}

export { matchApple, matchGoogle, parseAppleFinancial, parseGoogleEarnings };
