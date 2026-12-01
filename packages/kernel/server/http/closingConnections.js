/** @typedef {import("../types.js").RuntimeFastify} RuntimeFastify */

/**
 * Once the server's close begins, every answer says `Connection: close`, so its connection ends as soon as the answer
 * is sent. Fastify marks only the requests that arrive after the close began. A request already under way when it
 * began (a host's long poll, say) was answered with keep-alive, and the server's close, which runs before every
 * feature's shutdown, then waited out Fastify's keepAliveTimeout (72 s) for its connection: mobilynet's restart of
 * 1 Dec 2026 ran out its 75 s deadline that way, with every request answered. HTTP/2 has no Connection header.
 * Register it before any plugin, so every plugin's routes inherit it; `createInstalledRuntime` does.
 * @param {RuntimeFastify} fastify
 */
function registerClosingConnections(fastify) {
  let closing = false;
  fastify.addHook("preClose", async () => {
    closing = true;
  });
  fastify.addHook("onSend", async (request, reply, payload) => {
    if (closing && request.raw.httpVersionMajor !== 2) reply.header("Connection", "close");
    return payload;
  });
}

export { registerClosingConnections };
