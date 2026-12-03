import { createHash } from "node:crypto";

/**
 * The key a device is found by: a hash of its kind and token, since an endpoint can be longer than an index holds.
 * @param {string} kind
 * @param {string} token
 */
function deviceTokenHash(kind, token) {
  return createHash("sha256").update(`${kind}:${token}`).digest("hex");
}

/**
 * The push_devices queries, on the table's handle. A request's context reaches only the caller's own devices; the
 * system context reaches every person's, for sending and for moving a device to the person now signed in on it.
 * @param {{ pushDevices: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }} handles
 */
function createDeviceRegistry({ pushDevices }) {
  /** The device with this kind and token, whoever's it is (system context), or null. */
  async function findByToken(kind, token, options) {
    const [device] = await pushDevices.queryAll({ filters: { kind, tokenHash: deviceTokenHash(kind, token) } }, options);
    return device || null;
  }

  /** The caller's devices, newest first. */
  function listMine(options) {
    return pushDevices.queryAll({ sort: ["-createdAt"] }, options);
  }

  /** Every device of these people (system context). */
  function listForUsers(userIds, options) {
    return userIds.length ? pushDevices.queryAll({ filters: { userIds } }, options) : Promise.resolve([]);
  }

  /** @param {Record<string, unknown>} device */
  function create(device, options) {
    return pushDevices.create({ ...device, tokenHash: deviceTokenHash(String(device.kind), String(device.token)) }, options);
  }

  function update(id, changes, options) {
    return pushDevices.patch(id, changes, options);
  }

  function remove(id, options) {
    return pushDevices.delete(id, options);
  }

  /** Forgets the caller's device with this kind and token, if it has one. */
  function forgetMine(kind, token, options) {
    return pushDevices.deleteWhere({ kind, tokenHash: deviceTokenHash(kind, token) }, options);
  }

  function removeIds(ids, options) {
    return ids.length ? pushDevices.deleteWhere({ ids }, options) : Promise.resolve(0);
  }

  /** Every device of one person (system context), as their account is deleted: one statement however many. */
  function removeForUser(userId, options) {
    return pushDevices.deleteWhere({ userIds: [String(userId)] }, options);
  }

  /** Clears the failures of devices that answered again. */
  function clearFailures(ids, options) {
    return ids.length ? pushDevices.patchWhere({ ids }, { failures: 0 }, options) : Promise.resolve(0);
  }

  /** Sets each group's failure count: one statement per distinct count, a few at most. */
  async function setFailures(idsByCount, options) {
    for (const [failures, ids] of idsByCount) {
      await pushDevices.patchWhere({ ids }, { failures }, options);
    }
  }

  return Object.freeze({
    withTransaction: pushDevices.withTransaction,
    findByToken,
    listMine,
    listForUsers,
    create,
    update,
    remove,
    forgetMine,
    removeIds,
    removeForUser,
    clearFailures,
    setFailures
  });
}

export { createDeviceRegistry, deviceTokenHash };
