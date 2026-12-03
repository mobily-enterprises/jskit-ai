// The screens keep the widget current: after anything that changes what it shows, write the small summary it reads.
// `mobile` is the client.mobile capability; sharedStore does nothing on the web.

/**
 * @param {{ sharedStore: { set: (key: string, value: unknown) => Promise<void> } }} mobile
 * @param {{ title: string, unread: number }} summary
 */
export function writeWidgetSummary(mobile, summary) {
  return mobile.sharedStore.set("summary", { title: summary.title, unread: summary.unread });
}
