import assert from "node:assert/strict";
import test from "node:test";
import { createListenerSubscription, subscribeListener } from "./listenerSet.js";

test("subscribeListener adds a listener, and its unsubscribe removes only that listener", () => {
  const listeners = new Set();
  const first = () => {};
  const second = () => {};
  const unsubscribeFirst = subscribeListener(listeners, first);
  subscribeListener(listeners, second);
  assert.deepEqual([...listeners], [first, second]);

  unsubscribeFirst();
  assert.deepEqual([...listeners], [second]);
  unsubscribeFirst();
  assert.deepEqual([...listeners], [second]);
});

test("a listener that is not a function subscribes nothing, and its unsubscribe does nothing", () => {
  const kept = () => {};
  const listeners = new Set([kept]);
  for (const listener of [undefined, null, "onChange", { handle() {} }]) {
    const unsubscribe = subscribeListener(listeners, listener);
    assert.equal(typeof unsubscribe, "function");
    unsubscribe();
    assert.deepEqual([...listeners], [kept]);
  }
});

test("createListenerSubscription subscribes listeners to its Set", () => {
  const listeners = new Set();
  const subscribe = createListenerSubscription(listeners);
  const listener = () => {};
  const unsubscribe = subscribe(listener);
  assert.deepEqual([...listeners], [listener]);
  subscribe("not a listener");
  assert.deepEqual([...listeners], [listener]);
  unsubscribe();
  assert.deepEqual([...listeners], []);
});

test("both refuse listeners held in anything but a Set", () => {
  for (const listeners of [undefined, [], new Map(), new WeakSet()]) {
    assert.throws(() => subscribeListener(listeners, () => {}), { name: "TypeError", message: "subscribeListener requires a Set." });
    assert.throws(() => createListenerSubscription(listeners), {
      name: "TypeError",
      message: "createListenerSubscription requires a Set."
    });
  }
});
