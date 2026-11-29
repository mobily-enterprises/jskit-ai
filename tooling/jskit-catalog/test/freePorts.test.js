import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import test from "node:test";
import { reservePort } from "../../testUtils/browserFixture.mjs";

// The ports the system gives listen(0) and outgoing connections: Linux's ip_local_port_range, elsewhere IANA's dynamic
// range.
function ephemeralRange() {
  const file = "/proc/sys/net/ipv4/ip_local_port_range";
  const [low, high] = existsSync(file) ? readFileSync(file, "utf8").trim().split(/\s+/u).map(Number) : [49152, 65535];
  return { low, high };
}

function bindable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

// A test hands a port to a server it starts in another process, which binds it later. A port from the system's
// ephemeral range can be given meanwhile to any other process's listen(0), as every test file running beside it starts
// servers that way: the whole check jskit-board-a2 failed when port 42114 already answered as the browser test
// launcher started.
test("a port reserved for a child server is free, and outside the range the system gives listen(0)", async () => {
  const { low, high } = ephemeralRange();
  const port = await reservePort();
  assert.ok(port < low || port > high, `port ${port} is in the system's ephemeral range ${low}-${high}`);
  assert.equal(await bindable(port), true, `port ${port} is not free`);
});
