// A delivery's Live Activity: started from the app, then updated by the app or by the server with the activity's push
// token. `mobile` is the client.mobile capability; liveActivities does nothing outside iOS.

const layout = {
  type: "container",
  direction: "vertical",
  children: [
    { type: "text", content: "{{title}}", fontSize: 16, fontWeight: "bold" },
    { type: "text", content: "Arriving in {{minutes}} min", fontSize: 14 }
  ]
};

const dynamicIslandLayout = {
  expanded: { center: { type: "text", content: "{{title}}" }, bottom: { type: "text", content: "{{minutes}} min" } },
  compactLeading: { type: "text", content: "{{minutes}}" },
  compactTrailing: { type: "text", content: "min" },
  minimal: { type: "text", content: "{{minutes}}" }
};

/** Sends the activity's push token once ActivityKit has given one the server has not had; answers the token sent. */
async function sendPushToken(mobile, http, deliveryId, activityId, sent) {
  const activity = (await mobile.liveActivities.pushTokens()).find((entry) => entry.id === activityId);
  if (!activity || activity.pushToken === sent) return sent;
  await http.request(`/api/deliveries/${encodeURIComponent(deliveryId)}/activity`, { method: "PUT", body: { pushToken: activity.pushToken } });
  return activity.pushToken;
}

/**
 * Starts the activity and sends its push token to the app's own route, so the server can update it.
 * @param {{ liveActivities: object }} mobile
 * @param {{ onResume: (handler: () => unknown) => () => void }} mobileRuntime The client.mobile-runtime capability.
 * @param {{ request: (path: string, options: object) => Promise<unknown> }} http The page's HTTP client.
 * @param {{ id: string, title: string, minutes: number }} delivery
 * @returns {Promise<{ id: string, stop: () => void }>} The activity's id, and `stop` to call when the activity ends.
 */
export async function startDeliveryActivity(mobile, mobileRuntime, http, delivery) {
  if (!(await mobile.liveActivities.supported())) return { id: "", stop() {} };
  const id = await mobile.liveActivities.start({ layout, dynamicIslandLayout, data: { title: delivery.title, minutes: delivery.minutes } });
  // ActivityKit gives the token a moment after start, and may change it: send it now if it is there, and again each
  // time the app comes back while it differs from the one sent. A failed send is tried again on the next resume.
  let sent = await sendPushToken(mobile, http, delivery.id, id, "").catch(() => "");
  const stop = mobileRuntime.onResume(() => {
    sendPushToken(mobile, http, delivery.id, id, sent).then((token) => { sent = token; }, () => {});
  });
  return { id, stop };
}
