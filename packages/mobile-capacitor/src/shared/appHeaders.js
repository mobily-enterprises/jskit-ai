// The headers an app adds to each request to its server (its platform, its native version and the version of the
// screens it runs), and the one a 426 names the update with. The app writes them and the server reads them, from this
// one list.
const APP_HEADERS = Object.freeze({
  platform: "x-jskit-platform",
  appVersion: "x-jskit-app-version",
  bundleVersion: "x-jskit-bundle-version",
  updateRequired: "x-jskit-update-required"
});

export { APP_HEADERS };
