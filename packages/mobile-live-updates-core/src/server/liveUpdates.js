import { createHash } from "node:crypto";
import { isDuplicateEntryError } from "@jskit-ai/database-runtime/shared/duplicateEntry";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { compareVersions, readBundleManifest, verifyBundleSignature, versionKey } from "@jskit-ai/mobile-capacitor/shared/bundleManifest";

// The app's live bundles: the screens it publishes without a store release, each signed with the app's bundle key
// (MOBILE_BUNDLE_PUBLIC_KEY checks it), stored through runtime.storage and offered to the devices whose native version
// it runs on. A device asks what is current on its channel; an operator (a service key acting as someone the app's
// authorize lets manage bundles) publishes, withdraws, pins and pauses.

const ACTIVE = "active";
const WITHDRAWN = "withdrawn";
// A bundle with no upper native bound runs on every newer native version.
const NO_UPPER_BOUND = versionKey("999999999.999999999.999999999.999999999");
const STATUS_PAGE_SIZE = 50;
const DOWNLOAD_PATH = (id) => `/api/mobile/bundles/${encodeURIComponent(id)}/download`;

/**
 * @param {object} dependencies
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} dependencies.bundles
 * @param {import("@jskit-ai/resource-runtime/server/types").ResourceHandle} dependencies.channels
 * @param {import("./types.js").BundleStorage} dependencies.storage
 * @param {import("./types.js").LiveUpdatesAuthorize | null} dependencies.authorize The app's decision of who manages
 *   bundles; without one, no one does.
 * @param {string} dependencies.publicKey MOBILE_BUNDLE_PUBLIC_KEY; without one, nothing is published.
 * @param {{ context: object }} dependencies.systemOptions
 */
function createLiveUpdates({ bundles, channels, storage, authorize, publicKey, systemOptions }) {
  /** Refuses a caller the app's authorize does not let manage bundles, and everyone when the app gave none. */
  async function requireOperator(context, action, channel) {
    const allowed = authorize ? await authorize(context?.actor || null, { action, channel }) : false;
    if (allowed !== true) {
      throw new AppError(403, "You may not manage this app's live bundles.", { code: "mobileLiveUpdates.notAllowed" });
    }
  }

  async function channelSettings(channel) {
    const { records: [settings] } = await channels.query({ filters: { channel }, page: { size: 1 } }, systemOptions);
    return settings || null;
  }

  async function findVersion(channel, version) {
    if (!version) {
      return null;
    }
    const { records: [bundle] } = await bundles.query({ filters: { channel, version }, page: { size: 1 } }, systemOptions);
    return bundle || null;
  }

  /** The newest active bundle on the channel matching the filters, in one statement. */
  async function newest(channel, filters = {}) {
    const { records: [bundle] } = await bundles.query({
      filters: { channel, status: ACTIVE, ...filters },
      sort: ["-versionKey"],
      page: { size: 1 }
    }, systemOptions);
    return bundle || null;
  }

  function runsOn(bundle, nativeKey) {
    return bundle.minNativeKey <= nativeKey && bundle.maxNativeKey >= nativeKey;
  }

  /** @param {object} bundle */
  function offered(bundle) {
    return Object.freeze({
      id: String(bundle.id),
      version: bundle.version,
      url: DOWNLOAD_PATH(bundle.id),
      sha256: bundle.sha256,
      size: bundle.size,
      manifest: JSON.parse(bundle.manifest),
      signature: bundle.signature
    });
  }

  const UP_TO_DATE = Object.freeze({ status: "upToDate" });

  /**
   * What a device should run: `upToDate`; `update` with the bundle to download; `updateRequired` when the channel's
   * newest bundle needs a newer native app; `revert` to an older bundle (or, with none, the one built into the app) when
   * the device's own was withdrawn or the channel is pinned below it. At most four statements, whatever the number of
   * bundles.
   * @param {{ channel: string, nativeVersion: string, bundleVersion: string }} input
   */
  async function current({ channel, nativeVersion, bundleVersion }) {
    const nativeKey = versionKey(nativeVersion);
    const running = bundleVersion || "0";
    const settings = await channelSettings(channel);
    const own = await findVersion(channel, bundleVersion);
    const withdrawn = own?.status === WITHDRAWN;
    const towards = (bundle) => {
      if (!bundle) {
        return withdrawn ? Object.freeze({ status: "revert", bundle: null }) : UP_TO_DATE;
      }
      const order = compareVersions(bundle.version, running);
      if (order === 0) {
        return UP_TO_DATE;
      }
      return Object.freeze({ status: order > 0 ? "update" : "revert", bundle: offered(bundle) });
    };

    if (settings?.pinnedVersion) {
      const pinned = await findVersion(channel, settings.pinnedVersion);
      // A pinned bundle this app is too old for asks for a store update, as the channel's newest would.
      if (pinned?.status === ACTIVE && pinned.minNativeKey > nativeKey && pinned.version !== bundleVersion) {
        return Object.freeze({ status: "updateRequired", minNativeVersion: pinned.minNativeVersion });
      }
      return towards(pinned?.status === ACTIVE && runsOn(pinned, nativeKey) ? pinned : null);
    }
    const compatible = { minNativeAtMost: nativeKey, maxNativeAtLeast: nativeKey };
    // A paused channel offers nothing newer than what the device runs; a withdrawn bundle still moves back.
    const target = await newest(channel, settings?.paused ? { ...compatible, versionAtMost: versionKey(running) } : compatible);
    if (withdrawn || (target && compareVersions(target.version, running) > 0)) {
      return towards(target);
    }
    if (!settings?.paused) {
      const latest = await newest(channel);
      if (latest && compareVersions(latest.version, running) > 0 && latest.minNativeKey > nativeKey) {
        return Object.freeze({ status: "updateRequired", minNativeVersion: latest.minNativeVersion });
      }
    }
    return UP_TO_DATE;
  }

  /**
   * Publishes one bundle on a channel: its manifest must carry the bundle key's signature and match the zip, and its
   * version must be new on the channel.
   * @param {{ channel: string, manifest: object, signature: string, zip: string }} input The zip as base64.
   * @param {{ context?: object }} [options]
   */
  async function publish({ channel, manifest, signature, zip }, { context } = {}) {
    await requireOperator(context, "publish", channel);
    if (!publicKey) {
      throw new AppError(409, "Set MOBILE_BUNDLE_PUBLIC_KEY on the server before publishing bundles.", { code: "mobileLiveUpdates.publicKeyMissing" });
    }
    let checked;
    try {
      checked = readBundleManifest(manifest);
    } catch (error) {
      throw new AppError(400, error.message, { code: "mobileLiveUpdates.manifestInvalid" });
    }
    if (!(await verifyBundleSignature({ manifest: checked, signature, publicKey }))) {
      throw new AppError(400, "The manifest's signature does not match the app's bundle key.", { code: "mobileLiveUpdates.signatureInvalid" });
    }
    const bytes = Buffer.from(zip, "base64");
    if (bytes.length !== checked.size || createHash("sha256").update(bytes).digest("hex") !== checked.sha256) {
      throw new AppError(400, "The zip is not the one the manifest describes.", { code: "mobileLiveUpdates.zipMismatch" });
    }
    const versionTaken = () => new AppError(409, "This version is already published on this channel.", { code: "mobileLiveUpdates.versionTaken" });
    if (await findVersion(channel, checked.version)) {
      throw versionTaken();
    }
    // The key names the zip's hash, so a racing publish of the same version never overwrites the zip a row points to.
    const storageKey = `mobile-bundles/${channel}/${checked.version}-${checked.sha256}.zip`;
    await storage.setItemRaw(storageKey, bytes);
    let bundle;
    try {
      bundle = await bundles.create({
        channel,
        version: checked.version,
        versionKey: versionKey(checked.version),
        minNativeVersion: checked.minNativeVersion,
        minNativeKey: versionKey(checked.minNativeVersion),
        maxNativeVersion: checked.maxNativeVersion,
        maxNativeKey: checked.maxNativeVersion ? versionKey(checked.maxNativeVersion) : NO_UPPER_BOUND,
        sha256: checked.sha256,
        size: checked.size,
        nativeFingerprint: checked.nativeFingerprint,
        manifest: JSON.stringify(checked),
        signature,
        storageKey,
        status: ACTIVE
      }, systemOptions);
    } catch (error) {
      if (!isDuplicateEntryError(error)) {
        throw error;
      }
      // A racing publish of this version won: drop this zip unless the winner's row points to the same one.
      const winner = await findVersion(channel, checked.version);
      if (winner?.storageKey !== storageKey) {
        await storage.removeItem(storageKey);
      }
      throw versionTaken();
    }
    return Object.freeze({ id: String(bundle.id), channel, version: checked.version });
  }

  async function requireVersion(channel, version) {
    const bundle = await findVersion(channel, version);
    if (!bundle) {
      throw new AppError(404, "No bundle of this version is published on this channel.", { code: "mobileLiveUpdates.versionUnknown" });
    }
    return bundle;
  }

  /**
   * A withdrawn bundle is never offered again, and devices running it move back on their next check. Withdrawing the
   * channel's pinned version also unpins it, so the channel offers its newest active bundle again.
   */
  async function withdraw({ channel, version }, { context } = {}) {
    await requireOperator(context, "withdraw", channel);
    const bundle = await requireVersion(channel, version);
    await bundles.patch(bundle.id, { status: WITHDRAWN }, systemOptions);
    const settings = await channelSettings(channel);
    if (settings?.pinnedVersion === version) {
      await channels.patch(settings.id, { pinnedVersion: "" }, systemOptions);
    }
    return Object.freeze({ channel, version, status: WITHDRAWN });
  }

  /** Saves a channel's settings, creating its row the first time. */
  async function saveChannel(channel, changes) {
    const settings = await channelSettings(channel);
    if (settings) {
      await channels.patch(settings.id, changes, systemOptions);
    } else {
      await channels.findOrCreate({ channel, ...changes }, systemOptions);
    }
    return describeChannel(channel);
  }

  async function describeChannel(channel) {
    const settings = await channelSettings(channel);
    return Object.freeze({ channel, pinnedVersion: settings?.pinnedVersion || "", paused: settings?.paused === true });
  }

  /** The channel offers this active version, and only it, until unpinned. */
  async function pin({ channel, version }, { context } = {}) {
    await requireOperator(context, "pin", channel);
    const bundle = await requireVersion(channel, version);
    if (bundle.status !== ACTIVE) {
      throw new AppError(409, "A withdrawn bundle cannot be pinned.", { code: "mobileLiveUpdates.versionWithdrawn" });
    }
    return saveChannel(channel, { pinnedVersion: version });
  }

  async function unpin({ channel }, { context } = {}) {
    await requireOperator(context, "pin", channel);
    return saveChannel(channel, { pinnedVersion: "" });
  }

  /** A paused channel offers nothing new until resumed. */
  async function pause({ channel, paused }, { context } = {}) {
    await requireOperator(context, "pause", channel);
    return saveChannel(channel, { paused });
  }

  /** The channel's settings and its newest bundles, a page at a time, with what devices reported about each. */
  async function status({ channel, after }, { context } = {}) {
    await requireOperator(context, "status", channel);
    const { records, page } = await bundles.query({
      filters: { channel },
      sort: ["-versionKey"],
      page: { size: STATUS_PAGE_SIZE, ...(after ? { after } : {}) }
    }, systemOptions);
    return Object.freeze({
      ...(await describeChannel(channel)),
      bundles: records.map((bundle) => Object.freeze({
        id: String(bundle.id),
        version: bundle.version,
        status: bundle.status,
        minNativeVersion: bundle.minNativeVersion,
        maxNativeVersion: bundle.maxNativeVersion,
        applied: bundle.applied,
        failures: bundle.failures,
        createdAt: bundle.createdAt
      })),
      next: page.next
    });
  }

  /** What a device reports after starting a bundle: counted, never acted on by itself. */
  async function report({ id, outcome }) {
    const counter = outcome === "applied" ? "applied" : "failures";
    const count = await bundles.patchWhere({ ids: [id] }, { [counter]: bundles.raw("?? + 1", [bundles.column(counter)]) }, { ...systemOptions, returning: "count" });
    if (!count) {
      throw new AppError(404, "No such bundle.", { code: "mobileLiveUpdates.bundleUnknown" });
    }
    return Object.freeze({ ok: true });
  }

  /** A bundle's zip, active or withdrawn (a device reverting may need an older one), or null. */
  async function download(id) {
    const bundle = await bundles.get(id, {}, { ...systemOptions, missing: "skip" });
    if (!bundle) {
      return null;
    }
    const bytes = await storage.getItemRaw(bundle.storageKey);
    return bytes ? Object.freeze({ bytes: Buffer.from(bytes), sha256: bundle.sha256, version: bundle.version }) : null;
  }

  return Object.freeze({
    current,
    publish,
    withdraw,
    pin,
    unpin,
    pause,
    status,
    report,
    download
  });
}

export { createLiveUpdates };
