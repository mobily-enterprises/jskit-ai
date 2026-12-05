// Which web push endpoints the server may POST to; apart from the sender, so checking one loads no web-push.

// The push services browsers subscribe with. The server POSTs to a subscription's endpoint, so it reaches only these,
// over HTTPS on the default port, with no credentials in the address: never a host the person chose.
const PUSH_SERVICE_HOSTS = Object.freeze([
  /^fcm\.googleapis\.com$/u,
  /^updates\.push\.services\.mozilla\.com$/u,
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/u,
  /^[a-z0-9-]+\.notify\.windows\.com$/u
]);

/**
 * Whether a web push endpoint is a known push service's, so the server may POST to it.
 * @param {string} endpoint
 */
function isPushServiceEndpoint(endpoint) {
  let url;
  try {
    url = new URL(String(endpoint || ""));
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.port === "" && !url.username && !url.password &&
    PUSH_SERVICE_HOSTS.some((host) => host.test(url.hostname));
}

export { isPushServiceEndpoint };
