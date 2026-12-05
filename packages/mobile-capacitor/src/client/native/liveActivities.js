// The `mobile.liveActivities` interface: iOS Live Activities (the Lock Screen and the Dynamic Island) over
// @capgo/capacitor-live-activities ("CapgoLiveActivities"), which draws an activity from a JSON layout in the app's
// widget extension (the ios-live-activity pattern). The app starts, updates and ends one; its server can update it too,
// with the activity's push token and push-core's `updateLiveActivity`.

const LIVE_ACTIVITIES = "CapgoLiveActivities";

/**
 * @typedef {object} LiveActivities
 * @property {boolean} available
 * @property {() => Promise<boolean>} supported Whether this iPhone and its settings allow Live Activities.
 * @property {(activity: { layout: object, dynamicIslandLayout: object, data: Record<string, unknown>, staleAt?: number }) => Promise<string>} start
 *   Answers the activity's id.
 * @property {(id: string, data: Record<string, unknown>) => Promise<void>} update
 * @property {(id: string, data?: Record<string, unknown>, options?: { dismissal?: "immediate" | "default", dismissAt?: number }) => Promise<void>} end
 *   Ends an activity with its last data. iOS keeps an ended card on the Lock Screen for a while (`dismissal:
 *   "default"`); `dismissal: "immediate"` removes it at once, as at sign-out, and `dismissAt` (milliseconds since the
 *   epoch) keeps it until then.
 * @property {() => Promise<ReadonlyArray<LiveActivity>>} list Every activity the app has running, push token or not: after
 *   the page reloads (an app restart, a live update of the web bundle) the app finds the ones it started, to end the stale.
 * @property {() => Promise<ReadonlyArray<{ id: string, pushToken: string }>>} pushTokens The running activities' push
 *   tokens, which ActivityKit gives a moment after start and may change; the app sends them to its server.
 */

/**
 * @typedef {object} LiveActivity
 * @property {string} id
 * @property {"active" | "ended" | "dismissed" | "stale"} state
 * @property {number} startedAt When it started, in milliseconds since the epoch; 0 when the plugin doesn't know.
 * @property {Record<string, unknown>} data The data it shows now.
 * @property {string} pushToken "" until ActivityKit gives one.
 */

/** @type {LiveActivities} */
const NO_LIVE_ACTIVITIES = Object.freeze({
  available: false,
  supported: async () => false,
  start: async () => "",
  update: async () => {},
  end: async () => {},
  list: async () => Object.freeze([]),
  pushTokens: async () => Object.freeze([])
});

/**
 * @param {{ plugin: object | null, platform: string }} options
 * @returns {LiveActivities}
 */
function createLiveActivities({ plugin, platform }) {
  if (plugin === null || platform !== "ios") return NO_LIVE_ACTIVITIES;

  async function supported() {
    return (await plugin.areActivitiesSupported()).supported === true;
  }

  async function start({ layout, dynamicIslandLayout, data, staleAt }) {
    const { activityId } = await plugin.startActivity({ layout, dynamicIslandLayout, data, ...(staleAt ? { staleDate: staleAt } : {}) });
    return String(activityId);
  }

  function update(id, data) {
    return plugin.updateActivity({ activityId: id, data });
  }

  async function end(id, data, { dismissal, dismissAt } = {}) {
    if (dismissal !== undefined && dismissal !== "immediate" && dismissal !== "default") {
      throw new TypeError(`A Live Activity's dismissal is "immediate" or "default", not ${JSON.stringify(dismissal)}; dismissAt sets a time.`);
    }
    const policy = dismissAt !== undefined ? { dismissalPolicy: "after", dismissAfter: Number(dismissAt) } : dismissal ? { dismissalPolicy: dismissal } : {};
    return plugin.endActivity({ activityId: id, ...(data ? { data } : {}), ...policy });
  }

  async function list() {
    const { activities = [] } = await plugin.getAllActivities();
    return Object.freeze(activities.map((activity) => Object.freeze({
      id: String(activity.id || activity.activityId),
      state: String(activity.state || "active"),
      startedAt: Number(activity.startDate) || 0,
      data: Object.freeze({ ...activity.data }),
      pushToken: String(activity.pushToken || "")
    })));
  }

  async function pushTokens() {
    return Object.freeze((await list()).filter((activity) => activity.pushToken)
      .map(({ id, pushToken }) => Object.freeze({ id, pushToken })));
  }

  return Object.freeze({
    available: true,
    supported,
    start,
    update,
    end,
    list,
    pushTokens
  });
}

export { LIVE_ACTIVITIES, createLiveActivities };
