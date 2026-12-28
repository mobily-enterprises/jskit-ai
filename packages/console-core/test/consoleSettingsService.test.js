import assert from "node:assert/strict";
import test from "node:test";
import { createService } from "../src/server/consoleSettings/consoleSettingsService.js";

// What the settings answer, refusals included, is proved on the real repository in
// consoleSettingsRepository.mysql.test.js. Here: the owner check runs before the read or the write, and a refusal
// reaches neither.
function createFixture({ deny = false } = {}) {
  const calls = [];
  const refusal = Object.assign(new Error("Forbidden."), { status: 403 });
  const service = createService({
    consoleService: {
      async requireConsoleOwner(context) {
        calls.push(["requireConsoleOwner", context]);
        if (deny) throw refusal;
      }
    },
    consoleSettingsRepository: {
      async getSingleton() {
        calls.push(["getSingleton"]);
        return { settings: {} };
      },
      async updateSingleton() {
        calls.push(["updateSingleton"]);
        return { settings: {} };
      }
    }
  });
  return { service, calls, refusal };
}

test("consoleSettingsService checks the console owner before it reads or writes", async () => {
  const context = { actor: { id: 7 } };
  const reading = createFixture();
  await reading.service.getSettings({ context });
  assert.deepEqual(reading.calls, [["requireConsoleOwner", context], ["getSingleton"]]);
  const writing = createFixture();
  await writing.service.updateSettings({ context });
  assert.deepEqual(writing.calls, [["requireConsoleOwner", context], ["updateSingleton"]]);
});

test("consoleSettingsService refused by the owner check neither reads nor writes", async () => {
  const context = { actor: { id: 9 } };
  for (const operation of ["getSettings", "updateSettings"]) {
    const { service, calls, refusal } = createFixture({ deny: true });
    await assert.rejects(service[operation]({ context }), (error) => error === refusal, operation);
    assert.deepEqual(calls, [["requireConsoleOwner", context]], `${operation} stops at the refusal`);
  }
});
