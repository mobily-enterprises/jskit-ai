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
 * @property {(id: string, data?: Record<string, unknown>) => Promise<void>} end
 * @property {() => Promise<ReadonlyArray<{ id: string, pushToken: string }>>} pushTokens The running activities' push
 *   tokens, which ActivityKit gives a moment after start and may change; the app sends them to its server.
 */

/** @type {LiveActivities} */
const NO_LIVE_ACTIVITIES = Object.freeze({
  available: false,
  supported: async () => false,
  start: async () => "",
  update: async () => {},
  end: async () => {},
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

  function end(id, data) {
    return plugin.endActivity({ activityId: id, ...(data ? { data } : {}) });
  }

  async function pushTokens() {
    const { activities = [] } = await plugin.getAllActivities();
    return Object.freeze(activities.filter((activity) => activity.pushToken)
      .map((activity) => Object.freeze({ id: String(activity.id || activity.activityId), pushToken: String(activity.pushToken) })));
  }

  return Object.freeze({
    available: true,
    supported,
    start,
    update,
    end,
    pushTokens
  });
}

export { LIVE_ACTIVITIES, NO_LIVE_ACTIVITIES, createLiveActivities };
