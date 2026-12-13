import { onBeforeUnmount, onMounted } from "vue";
import { pageBroadcastChannel } from "../../browser.js";

/**
 * A channel to this browser's other tabs on the same page, open while the component is mounted: `post` sends them a
 * message, and each message they send is given to `receive`. Where the browser has no channels nothing is sent.
 * @param {string} name
 * @param {(message: any) => unknown} receive
 */
export function useTabChannel(name, receive) {
  let channel = null;

  function onMessage(event) {
    receive(event.data);
  }

  onMounted(() => {
    channel = pageBroadcastChannel(name);
    channel?.addEventListener("message", onMessage);
  });

  onBeforeUnmount(() => {
    channel?.removeEventListener("message", onMessage);
    channel?.close();
    channel = null;
  });

  /** @param {object} message */
  function post(message) {
    channel?.postMessage(message);
  }

  return { post };
}
