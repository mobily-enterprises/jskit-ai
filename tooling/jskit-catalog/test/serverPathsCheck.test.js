import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkServerPaths, formatServerPathsReport } from "../scripts/server-paths.mjs";

// An app with these files, each path under its root.
async function withApp(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-server-paths-"));
  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), content);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const findings = async (root) => (await checkServerPaths({ projectRoot: root })).findings.map(({ file, line, rule }) => `${file}:${line} ${rule}`);

test("jskit check names each place an HTML page or a Markdown source reaches the server around http-web", async () => {
  await withApp({
    "index.html": [
      "<!doctype html>",
      "<link rel=\"icon\" href=\"/favicon.ico\">",
      "<link rel=\"preload\" href=\"/api/bootstrap\">",
      "<script type=\"module\">",
      "  fetch(\"/api/visits\");",
      "  navigator.serviceWorker.register(\"/sw.js\");",
      "  import(\"@capacitor/camera\");",
      "</script>",
      "<script type=\"module\" src=\"/src/main.js\"></script>",
      ""
    ].join("\n"),
    "src/pages/help.md": "# Help\n\nDownload [the report](/api/reports/latest).\n\n```html\n<img src=\"/api/sample\">\n```\n",
    "packages/billing/src/client/receipt.html": "<img src='/api/receipts/1'>\n",
    "public/offline.html": "<!-- readable-check: allow server-path-binding - platform object: the web build's offline page, served by the server itself -->\n<a href=\"/api/status\">Status</a>\n",
    // Documentation outside the app's pages, and a dependency's page, are not the app's.
    "docs/api.md": "[sessions](/api/session)\n",
    "src/node_modules/widget/index.html": "<img src=\"/api/x\">\n"
  }, async (root) => {
    assert.deepEqual(await findings(root), [
      "index.html:3 client/server-path-binding",
      "index.html:5 client/no-raw-network",
      "index.html:6 client/no-service-worker",
      "index.html:7 client/no-native-plugin-import",
      "packages/billing/src/client/receipt.html:1 client/server-path-binding",
      "src/pages/help.md:3 client/server-path-binding"
    ]);
    const report = formatServerPathsReport(await checkServerPaths({ projectRoot: root }));
    assert.match(report, /^index\.html:3 {2}client\/server-path-binding {2}href="\/api\/ names a server path/mu);
    assert.match(report, /client-features#server-addresses-in-templates/u);
    assert.match(report, /JSKIT pages: 6 error\(s\)\./u);
  });
});

test("jskit check passes an app whose pages reach the server only through code", async () => {
  await withApp({
    "index.html": "<!doctype html>\n<div id=\"app\"></div>\n<script type=\"module\" src=\"/src/main.js\"></script>\n",
    "src/pages/about.md": "# About\n\nSee [settings](/settings) and the [API guide](https://example.com/api/guide).\n"
  }, async (root) => {
    const result = await checkServerPaths({ projectRoot: root });
    assert.deepEqual(result.findings, []);
    assert.equal(formatServerPathsReport(result), "JSKIT pages name no server path and reach no server outside http-web in 2 HTML and Markdown file(s).");
  });
  await withApp({}, async (root) => {
    assert.equal((await checkServerPaths({ projectRoot: root })).ok, true);
  });
});

test("jskit check names a server path in any srcset candidate, not only the first", async () => {
  await withApp({
    "index.html": [
      "<!doctype html>",
      "<img srcset=\"/a.png 1x, /api/img 2x\">",
      "<img srcset='/api/img 1x'>",
      "<img srcset=\"/a.png 1x, /b.png 2x\" src=\"/a.png\">",
      ""
    ].join("\n")
  }, async (root) => {
    assert.deepEqual(await findings(root), ["index.html:2 client/server-path-binding", "index.html:3 client/server-path-binding"]);
  });
});
