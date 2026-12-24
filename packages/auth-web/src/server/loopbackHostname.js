/**
 * Whether a URL's hostname is this machine: `localhost` or a name under it, an IPv4 loopback address (`127.x.y.z`,
 * four numbers, so a DNS name such as `127.attacker.example` is not one) or `::1`, with or without its brackets.
 * @param {string} hostname
 */
function isLoopbackHostname(hostname) {
  const name = String(hostname || "").toLowerCase().replace(/^\[|\]$/gu, "");
  return name === "localhost" ||
    name.endsWith(".localhost") ||
    /^127(?:\.\d{1,3}){3}$/u.test(name) ||
    name === "::1";
}

export { isLoopbackHostname };
