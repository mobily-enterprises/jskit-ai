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

/**
 * Starts the activity and sends its push token to the app's own route, so the server can update it.
 * @param {{ liveActivities: object }} mobile
 * @param {{ request: (path: string, options: object) => Promise<unknown> }} http The page's HTTP client.
 * @param {{ id: string, title: string, minutes: number }} delivery
 */
export async function startDeliveryActivity(mobile, http, delivery) {
  if (!(await mobile.liveActivities.supported())) return "";
  const id = await mobile.liveActivities.start({ layout, dynamicIslandLayout, data: { title: delivery.title, minutes: delivery.minutes } });
  // ActivityKit gives the token a moment after start, and may change it: send it again when the app comes back.
  const [token] = (await mobile.liveActivities.pushTokens()).filter((activity) => activity.id === id);
  if (token) await http.request(`/api/deliveries/${encodeURIComponent(delivery.id)}/activity`, { method: "PUT", body: { pushToken: token.pushToken } });
  return id;
}
