import { isLostDuplicateInsertRace } from "@jskit-ai/database-runtime/shared";

// A person's notification settings: what they turned off, whether text shows, and quiet hours. A person who never
// changed theirs has the defaults: every kind on, text shown, no quiet hours.

// The longest the turned-off kinds may be, joined by commas: push_settings.kinds_off holds 2000 characters.
const PUSH_KINDS_OFF_LENGTH = 2000;

const DEFAULT_SETTINGS = Object.freeze({
  kindsOff: Object.freeze([]),
  showText: true,
  quietFrom: null,
  quietTo: null,
  timeZone: null
});

/** @param {Record<string, any> | null | undefined} row */
function settingsOf(row) {
  if (!row) return DEFAULT_SETTINGS;
  return Object.freeze({
    kindsOff: Object.freeze(String(row.kindsOff || "").split(",").filter(Boolean)),
    showText: row.showText !== false,
    quietFrom: row.quietFrom || null,
    quietTo: row.quietTo || null,
    timeZone: row.timeZone || null
  });
}

/**
 * Whether `at` falls in quiet hours from `quietFrom` to `quietTo` ("HH:MM") in the time zone, across midnight too.
 * @param {ReturnType<typeof settingsOf>} settings
 * @param {Date} at
 */
function inQuietHours(settings, at) {
  if (!settings.quietFrom || !settings.quietTo) return false;
  const local = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: settings.timeZone || "UTC"
  }).format(at);
  const { quietFrom: from, quietTo: to } = settings;
  return from <= to ? local >= from && local < to : local >= from || local < to;
}

/**
 * The push_settings queries, on the table's handle.
 * @param {{ pushSettings: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }} handles
 */
function createPushSettings({ pushSettings }) {
  /** The caller's settings, or the defaults. */
  async function readMine(options) {
    const [row] = await pushSettings.queryAll({}, options);
    return settingsOf(row);
  }

  /** These people's settings by user id (system context); those without a row have the defaults. */
  async function readForUsers(userIds, options) {
    const rows = userIds.length ? await pushSettings.queryAll({ filters: { userIds } }, options) : [];
    const byUser = new Map(rows.map((row) => [String(row.userId), settingsOf(row)]));
    return (userId) => byUser.get(String(userId)) || DEFAULT_SETTINGS;
  }

  /**
   * Saves the caller's settings. Of two first saves at once (two tabs or two servers), the one whose insert loses to
   * the other's runs again in a new transaction and patches the winner's row, so both answer.
   */
  async function saveMine(settings, options) {
    const row = {
      kindsOff: settings.kindsOff.join(","),
      showText: settings.showText,
      quietFrom: settings.quietFrom,
      quietTo: settings.quietTo,
      timeZone: settings.timeZone
    };
    const save = () => pushSettings.withTransaction(options, async (txOptions) => {
      const [existing] = await pushSettings.lockWhere({}, txOptions);
      const saved = existing ? await pushSettings.patch(existing.id, row, txOptions) : await pushSettings.create(row, txOptions);
      return settingsOf(saved);
    });
    try {
      return await save();
    } catch (error) {
      if (!isLostDuplicateInsertRace(error, options)) throw error;
      return save();
    }
  }

  /** One person's settings (system context), as their account is deleted. */
  function removeForUser(userId, options) {
    return pushSettings.deleteWhere({ userIds: [String(userId)] }, options);
  }

  return Object.freeze({ readMine, readForUsers, saveMine, removeForUser });
}

export { PUSH_KINDS_OFF_LENGTH, createPushSettings, inQuietHours, settingsOf };
