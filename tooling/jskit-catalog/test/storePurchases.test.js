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
  await assert.rejects(runStorePurchases(["reconcile", "--source", "itunes"], { env: {} }), /--report is required/u);
});

test("jskit store-purchases reconcile refuses an unknown source, environment or a plain http server before sending anything", async () => {
  const sent = [];
  const fetchImpl = async (url) => {
    sent.push(String(url));
    return new Response(JSON.stringify({ reconciled: 0, differences: [] }), { status: 200 });
  };
  const env = { JSKIT_SERVICE_KEY: "svk_test" };
  const args = (overrides) => {
    const options = { source: "google_play", report: "earnings.csv", server: "https://app.example.com", as: "7", from: "2026-11-01", before: "2026-12-01", ...overrides };
    return ["reconcile", ...Object.entries(options).flatMap(([name, value]) => [`--${name}`, value])];
  };
  await assert.rejects(runStorePurchases(args({ source: "itunes" }), { env, fetchImpl }), /^Error: --source is app_store or google_play\./u);
  await assert.rejects(runStorePurchases(args({ environment: "staging" }), { env, fetchImpl }), /^Error: --environment is production or sandbox\./u);
  await assert.rejects(
    runStorePurchases(args({ server: "http://shop.example" }), { env, fetchImpl }),
    /^Error: --server is https, as it is sent the service key; plain http only to localhost, 127\.0\.0\.1 or \[::1\]\./u
  );
  await assert.rejects(runStorePurchases(args({ server: "not a url" }), { env, fetchImpl }), /^Error: --server is a URL/u);
  assert.deepEqual(sent, []);
});

test("jskit store-purchases reconcile sends to a plain http server on this machine", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jskit-store-reconcile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const report = path.join(dir, "financial.csv");
  await writeFile(report, "Vendor Identifier\n");
  const sent = [];
  for (const server of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]) {
    const code = await runStorePurchases(
      ["reconcile", "--source", "app_store", "--report", report, "--server", server, "--as", "7", "--from", "2026-11-01", "--before", "2026-12-01", "--environment", "sandbox"],
      {
        env: { JSKIT_SERVICE_KEY: "svk_test" },
        write: () => {},
        fetchImpl: async (url, init) => {
          sent.push([String(url), JSON.parse(init.body).environment]);
          return new Response(JSON.stringify({ reconciled: 0, differences: [] }), { status: 200 });
        }
      }
    );
    assert.equal(code, 0);
  }
  assert.deepEqual(sent, [
    ["http://localhost:3000/api/store-purchases/reconcile", "sandbox"],
    ["http://127.0.0.1:3000/api/store-purchases/reconcile", "sandbox"],
    ["http://[::1]:3000/api/store-purchases/reconcile", "sandbox"]
  ]);
});

test("jskit store-purchases prints its usage, exiting 0 when asked for help and 1 for anything else", async () => {
  for (const [argv, code] of [[["help"], 0], [["--help"], 0], [["bogus"], 1], [[], 1]]) {
    const output = [];
    assert.equal(await runStorePurchases(argv, { write: (text) => output.push(text) }), code, JSON.stringify(argv));
    assert.match(output.join(""), /^jskit store-purchases reconcile --source app_store\|google_play --report <file>[\s\S]*exits 1 when there\nis any\.\n$/u);
  }
});

test("jskit store-purchases reconcile refuses with the server's status and its reason when the server refuses the report", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jskit-store-reconcile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const report = path.join(dir, "financial.csv");
  await writeFile(report, "Vendor Identifier\n");
  const argv = ["reconcile", "--source", "app_store", "--report", report, "--server", "https://app.example.com", "--as", "7", "--from", "2026-11-01", "--before", "2026-12-01"];
  const output = [];
  for (const [status, body, refusal] of [
    [403, JSON.stringify({ error: "not allowed to reconcile", message: "ignored", code: "ignored" }), "The server refused the report (403): not allowed to reconcile."],
    [422, JSON.stringify({ message: "the report has no rows", code: "ignored" }), "The server refused the report (422): the report has no rows."],
    [409, JSON.stringify({ code: "reconcile_running" }), "The server refused the report (409): reconcile_running."],
    [502, "<html>Bad gateway</html>", "The server refused the report (502): no reason given."]
  ]) {
    const fetchImpl = async () => new Response(body, { status });
    await assert.rejects(runStorePurchases(argv, { env: { JSKIT_SERVICE_KEY: "svk_test" }, fetchImpl, write: (text) => output.push(text) }),
      { message: refusal });
  }
  assert.deepEqual(output, [], "a refused report prints no reconciliation");
});
