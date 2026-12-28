import assert from "node:assert/strict";
import test from "node:test";
import { createGoogleAnalytics } from "../src/client/google-analytics.js";
import { mountGoogleMap } from "../src/client/google-maps-platform.js";

function createMapElement() {
  return {
    clears: 0,
    replaceChildren() {
      this.clears += 1;
    }
  };
}

function createMapsSdk() {
  const imported = [];
  const released = [];
  const pins = [];
  const lines = [];
  class Map {
    constructor(element, options) {
      this.element = element;
      this.options = options;
    }
  }
  class AdvancedMarkerElement {
    constructor({ map, ...options }) {
      this.map = map;
      this.options = options;
      pins.push(this);
    }
  }
  class Polyline {
    constructor({ map, path }) {
      this.map = map;
      this.path = path;
      lines.push(this);
    }
    setMap(map) {
      this.map = map;
    }
  }
  return {
    imported,
    released,
    pins,
    lines,
    async importLibrary(name) {
      imported.push(name);
      return name === "marker" ? { AdvancedMarkerElement } : { Map, Polyline };
    },
    event: {
      clearInstanceListeners(target) {
        released.push(target);
      }
    }
  };
}

function createAnalyticsPage() {
  const scripts = [];
  return {
    scripts,
    location: { href: "https://example.test/start" },
    document: {
      title: "Start",
      querySelector: (selector) => scripts.some((script) => script.foreign && selector.includes("googletagmanager.com/")) ? scripts.find((script) => script.foreign) : null,
      createElement: () => ({
        remove() {
          scripts.splice(scripts.indexOf(this), 1);
        }
      }),
      head: {
        appendChild(script) {
          scripts.push(script);
        }
      }
    }
  };
}

const center = { lat: -31.95, lng: 115.86 };

test("a map mounts and disposes once without an abort signal", async () => {
  const element = createMapElement();
  const maps = createMapsSdk();

  const mounted = await mountGoogleMap({ element, maps, center });
  assert.deepEqual(mounted.map.options, { center, zoom: 12 });
  assert.equal(element.clears, 0);

  mounted.dispose();
  mounted.dispose();
  assert.equal(element.clears, 1);
  assert.deepEqual(maps.released, [mounted.map]);
});

test("a signal aborted before mounting stops it before Google's SDK loads a library", async () => {
  const controller = new AbortController();
  const maps = createMapsSdk();
  controller.abort();

  await assert.rejects(mountGoogleMap({ element: createMapElement(), maps, center, signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(maps.imported, []);
});

test("aborting a mounted map disposes it, and disposing it stops listening to the signal", async () => {
  const aborted = new AbortController();
  const abortedElement = createMapElement();
  await mountGoogleMap({ element: abortedElement, maps: createMapsSdk(), center, signal: aborted.signal });
  aborted.abort();
  assert.equal(abortedElement.clears, 1);

  const disposed = new AbortController();
  const disposedElement = createMapElement();
  const mounted = await mountGoogleMap({ element: disposedElement, maps: createMapsSdk(), center, signal: disposed.signal });
  mounted.dispose();
  disposed.abort();
  assert.equal(disposedElement.clears, 1);
});

test("a page without Google's SDK is told to load it", async () => {
  await assert.rejects(
    mountGoogleMap({ element: createMapElement(), center }),
    /load the Google Maps JavaScript SDK first/u
  );
});

test("a page has one Analytics owner, and nothing loads before consent", () => {
  const page = createAnalyticsPage();
  const analytics = createGoogleAnalytics({ measurementId: "G-FIXTURE1", window: page });

  assert.equal(createGoogleAnalytics({ measurementId: "G-FIXTURE1", window: page }), analytics);
  assert.throws(() => createGoogleAnalytics({ measurementId: "G-OTHER1", window: page }), /already has an Analytics owner/u);
  assert.equal(page.scripts.length, 0);

  analytics.setConsent(true);
  assert.equal(page.scripts.length, 1);
  assert.match(page.scripts[0].src, /googletagmanager\.com\/gtag\/js\?id=G-FIXTURE1/u);
});

test("Analytics refuses an invalid Measurement ID and a page with no document", () => {
  assert.throws(() => createGoogleAnalytics({ measurementId: "UA-1", window: createAnalyticsPage() }), /valid GA4 Measurement ID/u);
  assert.throws(() => createGoogleAnalytics({ measurementId: "G-FIXTURE1", window: {} }), /in the browser after hydration/u);
});

test("a map with markers and a route places them, imports the marker library only for markers, and removes them on dispose and abort", async () => {
  const element = createMapElement();
  const maps = createMapsSdk();
  const markers = [{ position: { lat: -31.9, lng: 115.8 }, title: "Studio" }, { position: { lat: -32, lng: 115.9 } }];
  const path = [center, { lat: -32, lng: 115.9 }];
  const mounted = await mountGoogleMap({ element, maps, center, mapId: "fixture-map", markers, path });
  assert.deepEqual(maps.imported, ["maps", "marker"]);
  assert.deepEqual(mounted.map.options, { center, zoom: 12, mapId: "fixture-map" });
  assert.deepEqual(maps.pins.map((pin) => [pin.map, pin.options]), [
    [mounted.map, { position: markers[0].position, title: "Studio" }],
    [mounted.map, { position: markers[1].position, title: "" }]
  ]);
  assert.equal(maps.lines.length, 1);
  assert.equal(maps.lines[0].map, mounted.map);
  assert.deepEqual(maps.lines[0].path, path);
  mounted.dispose();
  assert.deepEqual(maps.pins.map((pin) => pin.map), [null, null]);
  assert.equal(maps.lines[0].map, null);
  assert.deepEqual(maps.released, [...maps.pins, maps.lines[0], mounted.map]);

  const routeOnly = createMapsSdk();
  const controller = new AbortController();
  await mountGoogleMap({ element: createMapElement(), maps: routeOnly, center, path, signal: controller.signal });
  assert.deepEqual(routeOnly.imported, ["maps"], "the marker library loads only when there are markers");
  controller.abort();
  assert.equal(routeOnly.lines[0].map, null);
  assert.deepEqual(routeOnly.released.slice(0, 1), [routeOnly.lines[0]]);
});

test("a map refuses out-of-range input before Google's SDK loads a library", async () => {
  const point = { lat: 0, lng: 0 };
  for (const [options, message] of [
    [{ markers: [{ position: point }] }, /require a Google JavaScript map ID/u],
    [{ mapId: " ", markers: [{ position: point }] }, /require a Google JavaScript map ID/u],
    [{ mapId: "m", markers: Array.from({ length: 101 }, () => ({ position: point })) }, /at most 100 markers/u],
    [{ path: Array.from({ length: 10001 }, () => point) }, /10000 route points/u],
    [{ zoom: 23 }, /zoom between 0 and 22/u],
    [{ zoom: -1 }, /zoom between 0 and 22/u],
    [{ center: { lat: 91, lng: 0 } }, /within Earth bounds/u],
    [{ center: { lat: 0, lng: 181 } }, /within Earth bounds/u],
    [{ path: [{ lat: Number.NaN, lng: 0 }] }, /within Earth bounds/u],
    [{ mapId: "m", markers: [{ position: { lat: -91, lng: 0 } }] }, /within Earth bounds/u],
    [{ mapId: "m", markers: [{ position: point, title: 42 }] }, /titles must be text/u]
  ]) {
    const maps = createMapsSdk();
    await assert.rejects(mountGoogleMap({ element: createMapElement(), maps, center, ...options }), message, JSON.stringify(options).slice(0, 80));
    assert.deepEqual(maps.imported, []);
  }
});

test("Analytics sends nothing before consent or after withdrawal, and sets Google's disable flag", () => {
  const page = createAnalyticsPage();
  const analytics = createGoogleAnalytics({ measurementId: "G-FIXTURE1", window: page });
  assert.equal(page["ga-disable-G-FIXTURE1"], true);
  assert.equal(analytics.pageView(), false);
  assert.equal(analytics.event("generate_lead"), false);
  assert.equal(page.dataLayer, undefined);

  analytics.setConsent(true);
  assert.equal(page["ga-disable-G-FIXTURE1"], false);
  const events = () => page.dataLayer.filter((entry) => entry[0] === "event").map((entry) => [entry[1], entry[2]]);
  assert.equal(analytics.pageView(), true);
  assert.equal(analytics.pageView(), false, "the same page is counted once");
  assert.equal(analytics.pageView({ location: "https://example.test/next", title: "Next" }), true);
  assert.equal(analytics.event("generate_lead", { value: 1 }), true);
  assert.deepEqual(events(), [
    ["page_view", { send_to: "G-FIXTURE1", page_location: "https://example.test/start", page_title: "Start" }],
    ["page_view", { send_to: "G-FIXTURE1", page_location: "https://example.test/next", page_title: "Next", page_referrer: "https://example.test/start" }],
    ["generate_lead", { value: 1, send_to: "G-FIXTURE1" }]
  ]);
  for (const name of ["page_view", "google_signal", "ga_session", "firebase_x", "1bad"]) assert.throws(() => analytics.event(name), /valid event name/u);

  analytics.setConsent(false);
  assert.equal(page["ga-disable-G-FIXTURE1"], true);
  const sent = page.dataLayer.length;
  assert.equal(analytics.pageView({ location: "https://example.test/private" }), false);
  assert.equal(analytics.event("generate_lead"), false);
  assert.equal(page.dataLayer.length, sent);

  analytics.dispose();
  assert.equal(page["ga-disable-G-FIXTURE1"], true);
  assert.equal(page.scripts.length, 0);
  assert.throws(() => analytics.pageView(), /disposed/u);
  assert.throws(() => analytics.event("generate_lead"), /disposed/u);
  assert.throws(() => analytics.setConsent(true), /disposed/u);
});

test("Analytics refuses a page that already has a Google tag, at creation and at consent", () => {
  assert.throws(() => createGoogleAnalytics({ measurementId: "G-FIXTURE1", window: { ...createAnalyticsPage(), gtag() {} } }), /existing Google tag/u);
  const tagged = createAnalyticsPage();
  tagged.scripts.push({ foreign: true });
  assert.throws(() => createGoogleAnalytics({ measurementId: "G-FIXTURE1", window: tagged }), /existing Google tag/u);

  const page = createAnalyticsPage();
  const analytics = createGoogleAnalytics({ measurementId: "G-FIXTURE1", window: page });
  page.gtag = () => {};
  assert.throws(() => analytics.setConsent(true), /existing Google tracking installation/u);
  assert.equal(page["ga-disable-G-FIXTURE1"], true);
  assert.equal(analytics.event("generate_lead"), false);
  assert.equal(page.scripts.length, 0);
});
