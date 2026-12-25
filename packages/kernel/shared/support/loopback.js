const IPV4_LOOPBACK_PATTERN = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;
const LOCALHOST_NAME_PATTERN = /^(?:[a-z0-9-]+\.)*localhost$/u;
const IPV4_MAPPED_PREFIX = "::ffff:";

/**
 * A host or address as compared: trimmed, lower case, without the brackets a URL puts round an IPv6 address.
 * @param {unknown} value
 */
function bareHost(value) {
  return String(value ?? "").trim().toLowerCase().replace(/^\[(.*)\]$/u, "$1");
}

/**
 * Whether an IP address is this machine's: an IPv4 loopback address (`127.x.y.z`, four numbers of at most 255, so a
 * DNS name such as `127.attacker.example` is not one), the same as an IPv4-mapped IPv6 address (`::ffff:127.0.0.1`),
 * or `::1`, with or without its brackets. Use it for a connection's peer address (`request.socket.remoteAddress`).
 * @param {unknown} address
 */
function isLoopbackAddress(address) {
  const value = bareHost(address);
  if (value === "::1") {
    return true;
  }
  const match = IPV4_LOOPBACK_PATTERN.exec(value.startsWith(IPV4_MAPPED_PREFIX) ? value.slice(IPV4_MAPPED_PREFIX.length) : value);
  return Boolean(match) && match.slice(1).every((part) => Number(part) <= 255);
}

/**
 * Whether a URL's or Host header's hostname is this machine: `localhost` or a name under it (`app.localhost`), or a
 * loopback address as `isLoopbackAddress` reads one.
 * @param {unknown} hostname
 */
function isLoopbackHostname(hostname) {
  return LOCALHOST_NAME_PATTERN.test(bareHost(hostname)) || isLoopbackAddress(hostname);
}

export { isLoopbackAddress, isLoopbackHostname };
