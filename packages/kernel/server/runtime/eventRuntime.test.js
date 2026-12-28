import assert from "node:assert/strict";
import test from "node:test";
import { createEventRuntime } from "./eventRuntime.js";

test("event runtime publishes ephemeral events to explicit listeners in registration order", async () => {
  const events = createEventRuntime();
  const calls = [];
  events.register({
    id: "first",
    handle(event) {
      calls.push(`first:${event.type}`);
    }
  });
  events.register({
    id: "matching",
    matches(event) {
      return event.type === "book.saved";
    },
    handle(event) {
      calls.push(`matching:${event.bookId}`);
    }
  });

  await events.publish({ type: "book.saved", bookId: "12" });

  assert.deepEqual(calls, ["first:book.saved", "matching:12"]);
  assert.deepEqual(events.diagnostics().listenerIds, ["first", "matching"]);
  assert.throws(
    () => events.register({ id: "first", handle() {} }),
    /duplicated/u
  );
});

test("event runtime refuses a malformed listener or event, each with its message", async () => {
  const events = createEventRuntime();
  for (const [listener, message] of [
    [null, "Event listener must be an object."],
    [[{ id: "list", handle() {} }], "Event listener must be an object."],
    [{ handle() {} }, "Event listener id is required."],
    [{ id: "   ", handle() {} }, "Event listener id is required."],
    [{ id: "audit" }, 'Event listener "audit" requires handle().'],
    [{ id: "audit", handle: "log" }, 'Event listener "audit" requires handle().'],
    [{ id: "audit", handle() {}, matches: "book.saved" }, 'Event listener "audit" matches must be a function when provided.']
  ]) {
    assert.throws(() => events.register(listener), { name: "TypeError", message });
  }
  assert.deepEqual(events.diagnostics().listenerIds, []);

  for (const [event, message] of [
    [undefined, "Published event must be an object."],
    ["book.saved", "Published event must be an object."],
    [{ bookId: "12" }, "Published event type is required."],
    [{ type: "  " }, "Published event type is required."]
  ]) {
    await assert.rejects(events.publish(event), { name: "TypeError", message });
  }
});
