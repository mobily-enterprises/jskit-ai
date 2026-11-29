import net from "node:net";

// Ports for a server a test starts in another process, which binds them later. A port listen(0) gives comes from the
// system's ephemeral range (Linux 32768-60999, elsewhere 49152-65535), from which the kernel gives every other
// listen(0) and outgoing connection theirs, so once the test closes it another test's server can take it before the
// child binds it. These come from 20000-32000, below either range, as `jskit browser tests`' own ports do: there only
// a chooser that checks a port first binds it.
const FIRST_PORT = 20000;
const END_PORT = 32000;

function listenOn(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(null));
    server.listen(port, host, () => resolve(server));
  });
}

/**
 * The first of `count` consecutive ports free on `host`, each checked by binding it.
 * @param {number} count
 * @param {string} [host]
 */
async function freeConsecutivePorts(count, host = "127.0.0.1") {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const base = FIRST_PORT + Math.floor(Math.random() * (END_PORT - FIRST_PORT - count));
    const held = [];
    while (held.length < count) {
      const server = await listenOn(base + held.length, host);
      if (!server) break;
      held.push(server);
    }
    await Promise.all(held.map((server) => new Promise((resolve) => server.close(resolve))));
    if (held.length === count) {
      return base;
    }
  }
  throw new Error(`No ${count} consecutive free ports on ${host} between ${FIRST_PORT} and ${END_PORT}.`);
}

/**
 * A port free on `host`, for a server a test starts in another process.
 * @param {string} [host]
 */
function freePort(host = "127.0.0.1") {
  return freeConsecutivePorts(1, host);
}

export { freeConsecutivePorts, freePort };
