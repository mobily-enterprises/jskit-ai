import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";
import { createConversationProviderFactory } from "../src/server/conversation/provider.js";
import { createApiConversationDriver } from "../src/server/conversation/providers/api.js";
import { createCodexConversationDriver } from "../src/server/conversation/providers/codexDriver.js";
import { createOpenCodeConversationDriver } from "../src/server/conversation/providers/opencodeDriver.js";

// What a driver is built from is the application's server code: each wrong setting stops it at construction, with the
// sentence that names the setting, before any conversation opens.

const connections = Object.freeze({ resolve: async () => ({}) });

test("the provider factory refuses a native tool grant that is not a server-side boolean", () => {
  const providers = createConversationProviderFactory({ connections, limits: {} });
  for (const nativeTools of ["yes", 1, null]) {
    assert.throws(() => providers.createDriver("api", { nativeTools }),
      { name: "TypeError", message: "host.nativeTools must be an explicit server-side boolean grant." }, String(nativeTools));
  }
  assert.equal(providers.createDriver("api", { nativeTools: false }).capabilities.nativeTools, false);
  assert.equal(providers.createDriver("api", {}).capabilities.tools, true);
});

test("the API driver refuses a client factory without resolveClient, no connection resolver and each invalid limit", () => {
  const refusals = [
    [{ apiClientFactory: {} }, "An API client factory requires resolveClient({ context, configuration })."],
    [{ apiClientFactory: null }, "An API client factory requires resolveClient({ context, configuration })."],
    [{ connections, apiClientFactory: { resolveClient: "client" } }, "An API client factory requires resolveClient({ context, configuration })."],
    [{}, "API conversations require an authorized AI connection resolver."],
    [{ connections: { resolve: "connection" } }, "API conversations require an authorized AI connection resolver."],
    ...[{ maxOutputCharacters: 0 }, { maxToolCalls: 1.5 }, { contextTokens: -1 }, { maxSteps: "4" }].map(limits =>
      [{ connections, limits }, "Invalid API conversation limit."]),
    ...[0, 2.5, "100"].map(maxApiToolProgressCharacters =>
      [{ connections, limits: { maxApiToolProgressCharacters } }, "Invalid API application tool progress limit."])
  ];
  for (const [options, message] of refusals) {
    assert.throws(() => createApiConversationDriver(options), { name: "TypeError", message }, JSON.stringify(options));
  }
  assert.equal(createApiConversationDriver({ apiClientFactory: { resolveClient() {} } }).capabilities.tools, true,
    "an application's client factory needs no connection resolver");
  assert.equal(createApiConversationDriver({ connections, limits: { maxApiToolProgressCharacters: 1, maxSteps: 1 } }).capabilities.tools, true);
});

test("the Codex driver refuses a relative runtime directory and each invalid output limit", () => {
  const refusals = [
    [{ host: { runtimeDirectory: "native/runtime" } }, "The native runtime directory must be absolute."],
    [{ host: { runtimeDirectory: 7 } }, "The native runtime directory must be absolute."],
    [{ limits: { maxFinalReplyCharacters: 0 } }, "Invalid Codex final reply limit."],
    [{ limits: { maxOutputCharacters: 0 } }, "Invalid Codex final reply limit."],
    [{ limits: { maxFinalReplyCharacters: 10, maxOutputCharacters: 0 } }, "Invalid Codex output limit."],
    [{ limits: { maxFinalReplyCharacters: 10, maxOutputCharacters: 1.5 } }, "Invalid Codex output limit."]
  ];
  for (const [options, message] of refusals) {
    assert.throws(() => createCodexConversationDriver(options), { name: "TypeError", message }, JSON.stringify(options));
  }
  assert.equal(createCodexConversationDriver({ host: { runtimeDirectory: path.join(tmpdir(), "codex-runtime") },
    limits: { maxFinalReplyCharacters: 10, maxOutputCharacters: 20 } }).unsavedToolsRefusal,
  "Codex saves every tool call and its result in its own thread history, where the app cannot remove them.");
});

test("the OpenCode driver refuses no connection resolver, native tools without the environment and each invalid limit", () => {
  const host = { workdir: tmpdir() };
  const refusals = [
    [{ host }, "OpenCode conversations require an authorized AI connection resolver."],
    [{ connections: { resolve: "connection" }, host }, "OpenCode conversations require an authorized AI connection resolver."],
    [{ connections, host: { ...host, nativeTools: true } },
      "An OpenCode conversation's host requires the application's environment, such as process.env, for native tools."],
    [{ connections, host, limits: { maxOutputCharacters: 0 } }, "Invalid OpenCode output limit."],
    [{ connections, host, limits: { maxOutputCharacters: "64000" } }, "Invalid OpenCode output limit."],
    [{ connections, host, limits: { maxOutputTokens: 0 } }, "Invalid OpenCode token limit."],
    [{ connections, host, limits: { maxOutputTokens: 1.5 } }, "Invalid OpenCode token limit."]
  ];
  for (const [options, message] of refusals) {
    assert.throws(() => createOpenCodeConversationDriver(options), { name: "TypeError", message }, JSON.stringify(options));
  }
  assert.equal(createOpenCodeConversationDriver({ connections, host: { ...host, nativeTools: true, env: {} },
    limits: { maxOutputTokens: 1 } }).unsavedToolsRefusal,
  "OpenCode saves every tool call and its result in its own session storage, where the app cannot remove them.");
  assert.equal(createOpenCodeConversationDriver({ host: { ...host, conversation: () => {} } }).unsavedToolsRefusal,
    "OpenCode saves every tool call and its result in its own session storage, where the app cannot remove them.",
    "a host that opens its own conversations needs no connection resolver");
});
