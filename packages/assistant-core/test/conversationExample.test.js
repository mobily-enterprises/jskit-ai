import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { download, upload } from "../examples/conversation/attachments.js";
import { testEnvironment } from "../../../tooling/test-support/testEnvironment.mjs";

const serverFile = fileURLToPath(new URL("../examples/conversation/server.js", import.meta.url));
const storageModule = fileURLToPath(new URL("./fixtures/exampleConversationStorage.js", import.meta.url));

/** An upload request as Node's server hands it over: headers, then the body's chunks. */
function uploadRequest(headers, text) {
  return { headers, async *[Symbol.asyncIterator]() { yield Buffer.from(text); } };
}

function downloadHeaders(id) {
  let headers = null;
  download({ writeHead: (_status, value) => { headers = value; }, end() {} }, id);
  return headers;
}

/** The example server on a free port, its history held by the test's storage module. */
async function startExample(t, historyTurns) {
  const child = spawn(process.execPath, [serverFile], {
    env: testEnvironment({ PORT: "0", ASSISTANT_STORAGE_MODULE: storageModule, EXAMPLE_HISTORY_TURNS: String(historyTurns), ASSISTANT_INTEGRATIONS: "" }),
    stdio: ["ignore", "pipe", "inherit"]
  });
  t.after(() => child.kill());
  let output = "";
  for await (const chunk of child.stdout) {
    output += chunk;
    const address = output.match(/http:\/\/127\.0\.0\.1:(\d+)/u);
    if (address) return Number(address[1]);
  }
  throw new Error(`The example server stopped before listening: ${output}`);
}

/** POST /api/messages with its JSON body written as `parts`, a pause between them; the streamed lines. */
function sendMessage(port, parts) {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port, method: "POST", path: "/api/messages",
      headers: { "content-type": "application/json", "content-length": parts.reduce((total, part) => total + part.length, 0) } }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { text += chunk; });
      response.on("end", () => resolve(text.split("\n").filter(Boolean)));
    });
    outgoing.on("error", reject);
    (async () => {
      for (const part of parts) {
        outgoing.write(part);
        // The server reports nothing as it reads, so the pause is what makes it read the split character in two reads.
        // jskit-test: fixed-wait - the network latency between body chunks this client simulates
        await delay(50);
      }
      outgoing.end();
    })().catch(reject);
  });
}

test("the example refuses HTML and script uploads and serves every text attachment as plain text", async () => {
  for (const mediaType of ["text/html", "TEXT/HTML", "text/javascript", "text/xml", "image/svg+xml"]) {
    await assert.rejects(upload(uploadRequest({ "x-file-name": "page.html", "x-file-type": mediaType }, "<script>alert(1)</script>")),
      /accepts plain text, Markdown, CSV, JSON, PNG, JPEG, WebP and GIF/u, mediaType);
  }
  for (const [mediaType, served] of [["text/plain", "text/plain; charset=utf-8"], ["text/markdown", "text/plain; charset=utf-8"],
    ["text/csv", "text/plain; charset=utf-8"], ["application/json", "text/plain; charset=utf-8"], ["image/png", "image/png"]]) {
    const receipt = await upload(uploadRequest({ "x-file-name": "file", "x-file-type": mediaType }, "content"));
    assert.equal(downloadHeaders(receipt.attachmentId)["Content-Type"], served, mediaType);
  }
});

test("the example saves a character split across body chunks intact and streams only the pending turn, whatever the history", async t => {
  const body = Buffer.from(JSON.stringify({ messageId: "emoji-message", text: "Ship 🚢 arrives", configuration: { tone: "concise" } }));
  const split = body.indexOf(Buffer.from("🚢")) + 2;
  // The same send over a history of 3 turns and of 200, each on an example server of its own.
  const [few, many] = await Promise.all([3, 200].map(async historyTurns => {
    const port = await startExample(t, historyTurns);
    const lines = await sendMessage(port, [body.subarray(0, split), body.subarray(split)]);
    const events = lines.map(line => JSON.parse(line));
    assert.deepEqual(events[0], { type: "accepted" }, lines[0]);
    assert.deepEqual(events.filter(event => event.type === "error"), []);
    const settled = events.at(-1);
    assert.equal(settled.type, "snapshot");
    assert.equal(settled.turns.length, historyTurns + 1);
    assert.equal(settled.turns.at(-1).user.text, "Ship 🚢 arrives", "the emoji is saved intact");
    const streamed = lines.slice(1, -1);
    assert.ok(streamed.length > 10, `the reply streamed in pieces (${streamed.length})`);
    return { history: Buffer.byteLength(lines.at(-1)), largest: Math.max(...streamed.map(line => Buffer.byteLength(line))) };
  }));
  assert.ok(many.history > 10 * few.history, `the 200-turn history (${many.history} bytes) is far larger than the 3-turn one (${few.history})`);
  assert.ok(many.largest < 8 * 1024, `each streamed event carries the pending turn (largest ${many.largest} bytes)`);
  assert.equal(many.largest, few.largest,
    `each streamed event carries the pending turn, not the history: the largest is ${few.largest} bytes at 3 turns and ${many.largest} at 200`);
});
