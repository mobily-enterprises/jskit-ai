import assert from "node:assert/strict";
import test from "node:test";
import { endKeyboardRipplesWithThePress } from "../src/client/keyboardRipple.js";

// A window that keeps the listeners added to it, as `type capture` keys, each with its handlers.
function listeningWindow() {
  const listeners = new Map();
  const key = (type, capture) => `${type} ${capture ? "capture" : "bubble"}`;
  return {
    listeners,
    document: {},
    addEventListener(type, handler, capture) {
      const handlers = listeners.get(key(type, capture)) ?? new Set();
      handlers.add(handler);
      listeners.set(key(type, capture), handlers);
    },
    removeEventListener(type, handler, capture) {
      listeners.get(key(type, capture))?.delete(handler);
      if (listeners.get(key(type, capture))?.size === 0) listeners.delete(key(type, capture));
    }
  };
}

const sizes = (listeners) => Object.fromEntries([...listeners].map(([name, handlers]) => [name, handlers.size]));

test("a window listens for a keyboard press's start and end once, however often it is asked, until released", () => {
  const view = listeningWindow();
  const release = endKeyboardRipplesWithThePress(view);
  assert.equal(endKeyboardRipplesWithThePress(view), release, "a second call answers the first call's release");
  assert.deepEqual(sizes(view.listeners), { "keydown capture": 1, "keyup capture": 1 });

  release();
  assert.deepEqual(sizes(view.listeners), {}, "released, the window has no listener left");

  const again = endKeyboardRipplesWithThePress(view);
  assert.notEqual(again, release, "a released window listens afresh when asked again");
  assert.deepEqual(sizes(view.listeners), { "keydown capture": 1, "keyup capture": 1 });
  again();
  assert.deepEqual(sizes(view.listeners), {});
});

test("without a window or a document nothing listens", () => {
  assert.equal(endKeyboardRipplesWithThePress(undefined), undefined);
  const view = listeningWindow();
  delete view.document;
  assert.equal(endKeyboardRipplesWithThePress(view), undefined);
  assert.deepEqual(sizes(view.listeners), {});
});
