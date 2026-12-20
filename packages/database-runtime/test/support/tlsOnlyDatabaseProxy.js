import { readFileSync } from "node:fs";
import net from "node:net";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

// A database that accepts TLS connections only, for the TLS tests: a proxy in front of the run's real database server
// that speaks the engine's own TLS negotiation with the client, under a certificate the test CA signed (tls/ca.pem;
// tls/other-ca.pem is a CA that signed nothing here) that names one host: `localhost` the name localhost, `loopback-ip`
// the address 127.0.0.1. It refuses a client that starts without TLS, as a server configured for TLS only does. Behind it the session goes to the real server unencrypted, on
// the test's own loopback or database host. The certificates are test-only and expire in 2126; the CAs' keys were
// discarded once they signed.

const TLS_DIRECTORY = new URL("./tls/", import.meta.url);
const TEST_CA = fileURLToPath(new URL("ca.pem", TLS_DIRECTORY));
const OTHER_CA = fileURLToPath(new URL("other-ca.pem", TLS_DIRECTORY));
const CERTIFICATES = Object.freeze(Object.fromEntries(["localhost", "loopback-ip"].map((name) => [name, Object.freeze({
  cert: readFileSync(new URL(`${name}.pem`, TLS_DIRECTORY)),
  key: readFileSync(new URL(`${name}-key.pem`, TLS_DIRECTORY))
})])));

const CLIENT_SSL = 0x800;
const POSTGRES_SSL_REQUEST = 80877103;
const POSTGRES_GSS_REQUEST = 80877104;

/** A MySQL protocol packet: its 3-byte length, sequence id and payload. */
function mysqlPacket(sequence, payload) {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = sequence & 0xff;
  return Buffer.concat([header, payload]);
}

/**
 * Reads a socket's MySQL packets, handing each to `onPacket` until it answers "raw"; from then on, and with whatever
 * followed that packet, the bytes go to `onRaw` as they come.
 */
function readMysqlPackets(socket, onPacket, onRaw) {
  let buffered = Buffer.alloc(0);
  let raw = false;
  socket.on("data", (chunk) => {
    if (raw) {
      onRaw(chunk);
      return;
    }
    buffered = Buffer.concat([buffered, chunk]);
    while (!raw && buffered.length >= 4) {
      const length = buffered.readUIntLE(0, 3);
      if (buffered.length < 4 + length) {
        return;
      }
      const packet = { sequence: buffered[3], payload: Buffer.from(buffered.subarray(4, 4 + length)) };
      buffered = buffered.subarray(4 + length);
      raw = onPacket(packet) === "raw";
    }
    if (raw && buffered.length) {
      onRaw(buffered);
      buffered = Buffer.alloc(0);
    }
  });
}

/**
 * The client's side of a session as TLS, over the bytes the proxy hands it: a TLS server socket on a carrier the
 * proxy pushes the client's bytes into, writing back to the client.
 */
function tlsToClient(client, credentials) {
  const carrier = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      client.write(chunk, done);
    },
    final(done) {
      client.end();
      done();
    }
  });
  client.on("end", () => carrier.push(null));
  const secure = new tls.TLSSocket(carrier, { isServer: true, ...credentials });
  return { carrier, secure };
}

/**
 * MySQL and MariaDB: the proxy tells the client the server offers TLS (CLIENT_SSL in its greeting), takes the
 * client's TLS after its SSLRequest, and passes the authentication to the server as if the client had not asked for
 * TLS: CLIENT_SSL cleared, and each packet's sequence id one less towards the server, one more back, until the server
 * answers OK or an error. A client whose answer to the greeting is not an SSLRequest is refused (ER 3159).
 */
function mysqlSession(client, server, stats, credentials) {
  let secure = null;
  let carrier = null;
  let authenticating = false;
  let authenticated = false;

  readMysqlPackets(server, ({ sequence, payload }) => {
    if (!authenticating && !secure) {
      const capabilities = payload.indexOf(0, 1) + 1 + 4 + 8 + 1;
      payload.writeUInt16LE(payload.readUInt16LE(capabilities) | CLIENT_SSL, capabilities);
      client.write(mysqlPacket(sequence, payload));
      return "";
    }
    secure.write(mysqlPacket(sequence + 1, payload));
    authenticated = payload[0] === 0x00 || payload[0] === 0xff;
    return authenticated ? "raw" : "";
  }, (chunk) => secure.write(chunk));

  readMysqlPackets(client, ({ payload }) => {
    if (!(payload.readUInt32LE(0) & CLIENT_SSL)) {
      stats.refused += 1;
      const message = Buffer.from("#HY000Connections using insecure transport are prohibited: this database accepts only TLS connections");
      const code = Buffer.alloc(3);
      code[0] = 0xff;
      code.writeUInt16LE(3159, 1);
      client.end(mysqlPacket(2, Buffer.concat([code, message])));
      server.destroy();
      return "raw";
    }
    ({ carrier, secure } = tlsToClient(client, credentials));
    secure.on("error", () => {
      client.destroy();
      server.destroy();
    });
    secure.once("secure", () => {
      stats.secure += 1;
    });
    readMysqlPackets(secure, ({ sequence, payload: response }) => {
      if (authenticated) {
        server.write(mysqlPacket(sequence, response));
        return "raw";
      }
      if (!authenticating) {
        authenticating = true;
        response.writeUInt32LE((response.readUInt32LE(0) & ~CLIENT_SSL) >>> 0, 0);
      }
      server.write(mysqlPacket(sequence - 1, response));
      return "";
    }, (chunk) => server.write(chunk));
    return "raw";
  }, (chunk) => carrier?.push(chunk));
}

/**
 * PostgreSQL: the client's SSLRequest is answered "S" and its session continues as TLS, passed to the server
 * unencrypted from its startup message on; a GSSAPI encryption request is answered "N"; a client that starts without
 * TLS is refused with a FATAL error.
 */
function postgresSession(client, server, stats, credentials) {
  let carrier = null;
  let buffered = Buffer.alloc(0);
  client.on("data", (chunk) => {
    if (carrier) {
      carrier.push(chunk);
      return;
    }
    buffered = Buffer.concat([buffered, chunk]);
    while (!carrier && buffered.length >= 8) {
      const length = buffered.readUInt32BE(0);
      const code = buffered.readUInt32BE(4);
      if (code === POSTGRES_GSS_REQUEST) {
        buffered = buffered.subarray(length);
        client.write("N");
      } else if (code === POSTGRES_SSL_REQUEST) {
        buffered = buffered.subarray(length);
        client.write("S");
        let secure;
        ({ carrier, secure } = tlsToClient(client, credentials));
        secure.on("error", () => {
          client.destroy();
          server.destroy();
        });
        secure.once("secure", () => {
          stats.secure += 1;
        });
        secure.on("data", (data) => server.write(data));
        server.on("data", (data) => secure.write(data));
        if (buffered.length) {
          carrier.push(buffered);
        }
      } else {
        stats.refused += 1;
        const fields = Buffer.from("SFATAL\0VFATAL\0C28000\0Mthis database accepts only TLS connections\0\0");
        const header = Buffer.alloc(5);
        header.write("E");
        header.writeUInt32BE(4 + fields.length, 1);
        client.end(Buffer.concat([header, fields]));
        server.destroy();
        return;
      }
    }
  });
}

/**
 * Starts a TLS-only proxy for the real server at `target` on a loopback port of its own, closed after the test.
 * `stats` counts the sessions it took over TLS and the clients it refused for starting without TLS.
 * @param {import("node:test").TestContext} context
 * @param {"mysql" | "postgres"} engine
 * @param {{ host: string, port: number }} target
 * @param {{ certificate?: "localhost" | "loopback-ip", host?: string }} [options] The certificate it shows clients, and
 *   the loopback name or address it listens on (localhost by default).
 * @returns {Promise<{ port: number, stats: { secure: number, refused: number } }>}
 */
async function startTlsOnlyDatabaseProxy(context, engine, target, { certificate = "localhost", host = "localhost" } = {}) {
  const credentials = CERTIFICATES[certificate];
  const stats = { secure: 0, refused: 0 };
  const sockets = new Set();
  const proxy = net.createServer((client) => {
    const server = net.connect(target.port, target.host);
    for (const socket of [client, server]) {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {
        client.destroy();
        server.destroy();
      });
    }
    client.on("close", () => server.destroy());
    server.on("close", () => client.destroy());
    (engine === "mysql" ? mysqlSession : postgresSession)(client, server, stats, credentials);
  });
  context.after(() => new Promise((resolve) => {
    for (const socket of sockets) {
      socket.destroy();
    }
    proxy.close(resolve);
  }));
  await new Promise((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, host, resolve);
  });
  return { port: proxy.address().port, stats };
}

export { OTHER_CA, TEST_CA, startTlsOnlyDatabaseProxy };
