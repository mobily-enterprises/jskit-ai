# Reconciling the ledger with the stores' reports

The ledger first records each purchase's price as the store reported it (Apple: the signed transaction's `price` and
`currency`; Google: none until its report, `awaiting_report`) and the commission and proceeds estimated from the rate
`extensions.storePurchases` declares (`estimated`). The stores are seller of record: they collect sales tax and VAT and
pay out later (Apple about a month after each fiscal month ends, Google monthly). Their financial reports say what was
really kept and paid.

## Download the reports

- **Apple:** App Store Connect → Payments and Financial Reports → the fiscal month → Download the single financial
  report for all countries or regions (tab-separated). Apple's financial reports list sales per product, country and
  price, with no transaction ids, so they are matched as totals per product for the period against the ledger's
  purchases of every storefront: a one-region report would differ for every product sold in other regions. A
  purchase counts in the period it was made, and its refund in the period it was refunded, as Apple counts them.
- **Google:** Play Console → Download reports → Financial → Earnings → the month (a ZIP holding a CSV). It lists each
  order's charge, Google's fee, the tax and any refund by order id, so it is matched per order.

## Send them to the server

Make a service key for a user your app's `authorize(actor, { action: "reconcile" })` lets reconcile, then:

```bash
JSKIT_SERVICE_KEY=svk_... npx jskit store-purchases reconcile \
  --source google_play --report earnings_202611.csv \
  --server https://app.example.com --as finance@example.com \
  --from 2026-11-01 --before 2026-12-01
```

`--server` must be an `https` address; plain `http` is accepted only for `localhost`, `127.0.0.1` or `[::1]`, so the
service key never crosses a network unencrypted. `--environment sandbox` reconciles license testers' purchases instead
of production ones. Each matched row gets the report's figures (`reportTaxMilli`, `reportProceedsMilli`, Google's fee
as the commission, the price when the ledger had none), its report and period, and `moneyStatus: "reconciled"`. The
command prints each difference and exits 1 when there is any:

| Difference | Meaning |
| --- | --- |
| `missing_in_ledger` | The report has an order the server never recorded (a purchase it never heard of). |
| `missing_in_report` | The ledger has purchases of a product in the period that the report does not (Apple). |
| `amount_mismatch` | The ledger's price and the report's differ (Google). |
| `units_mismatch` | The ledger's purchases of a product and the report's units differ (Apple). |
| `refund_unknown` | The report refunds an order the server never saw refunded. |

Reports are imported by hand; fetching them automatically is not part of this package.
