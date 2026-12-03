import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runStorePurchases } from "../scripts/store-purchases.mjs";

test("jskit store-purchases reconcile sends the report with the service key and prints the differences", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jskit-store-reconcile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const report = path.join(dir, "earnings_202611.csv");
  await writeFile(report, "Description,Transaction Type\nGPA.1,Charge\n");
  const sent = [];
  const output = [];
  const code = await runStorePurchases(
    ["reconcile", "--source", "google_play", "--report", report, "--server", "https://app.example.com", "--as", "7", "--from", "2026-11-01", "--before", "2026-12-01"],
    {
      env: { JSKIT_SERVICE_KEY: "svk_test" },
      write: (text) => output.push(text),
      fetchImpl: async (url, init) => {
        sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ reconciled: 1, differences: [{ kind: "missing_in_ledger", reference: "GPA.2" }] }), { status: 200 });
      }
    }
  );
  assert.equal(code, 1, "a difference fails the command");
  assert.equal(sent[0].url, "https://app.example.com/api/store-purchases/reconcile");
  assert.deepEqual([sent[0].headers.authorization, sent[0].headers["act-as-user"]], ["Bearer svk_test", "7"]);
  assert.deepEqual({ ...sent[0].body, report: undefined }, { source: "google_play", environment: "production", reportName: "earnings_202611.csv", report: undefined, from: "2026-11-01", before: "2026-12-01" });
  assert.match(output.join(""), /Reconciled 1 ledger row\(s\)[\s\S]*missing_in_ledger: GPA\.2/u);
  await assert.rejects(runStorePurchases(["reconcile", "--source", "google_play", "--report", report, "--server", "https://a", "--as", "7", "--from", "x", "--before", "y"], { env: {} }), /JSKIT_SERVICE_KEY/u);
  await assert.rejects(runStorePurchases(["reconcile", "--source", "itunes"], { env: {} }), /--report is required|--source is app_store/u);
});
