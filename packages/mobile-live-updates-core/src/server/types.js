/**
 * The app's decision of who manages its live bundles: true lets the actor (the user a service key acts as) do the
 * action on the channel. Without it, no one does.
 * @typedef {(actor: { id: string } | null, request: { action: "publish" | "withdraw" | "pin" | "pause" | "status", channel: string }) => boolean | Promise<boolean>} LiveUpdatesAuthorize
 */

/**
 * Where the zips are kept: runtime.storage.
 * @typedef {object} BundleStorage
 * @property {(key: string, value: Uint8Array) => Promise<void>} setItemRaw
 * @property {(key: string) => Promise<Uint8Array | null>} getItemRaw
 * @property {(key: string) => Promise<void>} removeItem
 */

/** @typedef {ReturnType<typeof import("./liveUpdates.js").createLiveUpdates>} LiveUpdates */

export {};
