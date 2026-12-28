import assert from "node:assert/strict";
import test from "node:test";
import { createCodexDriverConnection } from "../src/server/conversation/providers/codexDriverConnection.js";

// The native side of one Codex driver conversation, over a provider owner that creates its Codex provider with the
// options this conversation hands it. A Codex provider calls prepareThreadResumeParams before it resumes a cold
// thread in a replacement process; these tests call it as that provider does.

const workdir = "/work/project";

function driverConnection() {
  const session = { binding: { threadId: "thread-1", workdir } };
  const created = [];
  const client = {
    async request(method, params) {
      if (method === "config/read") return { config: { mcp_servers: {} } };
      if (method === "hooks/list") return { data: [{ cwd: params.cwds[0], hooks: [], errors: [] }] };
      throw new Error(`Unexpected Codex request ${method}.`);
    }
  };
  const providerOwner = {
    withLifecycle: operation => operation(),
    createProvider({ providerOptions }) {
      created.push(providerOptions);
      return { options: providerOptions, client, runtime: { executionId: "execution-1" }, async connect() {} };
    },
    acquireRuntime: ({ operation }) => operation(),
    closeProvider() {}
  };
  const connection = createCodexDriverConnection({
    session, supplied: undefined, sessionId: "session-1", providerKey: "provider-1", providerOwner,
    owner: { createObservation: () => ({}) }, runtime: {}, reportFailure: async () => {},
    updateBinding: async update => { Object.assign(session.binding, update); }, recordGoal: async () => null,
    accountIdentity: async () => "account-1", connections: {}, env: { PATH: "/usr/bin" }, host: {}, limits: {},
    nativeHost: async () => ({ options: {}, parameters: { runtimeDir: "/run/codex" } }), nativeTools: false
  });
  return { session, connection, created };
}

const authorizedSettingsRequired = {
  message: "Codex requires current authorized settings before resuming this conversation.",
  messageCode: "assistant.codex.authorizedSettingsRequired", messageParams: {}
};

test("a Codex cold resume is refused until this conversation prepared its authorized settings, and only for its own thread", async () => {
  const { session, connection, created } = driverConnection();
  const signal = new AbortController().signal;
  await connection.connect(signal, { model: "gpt-test", providerId: "openai" });
  assert.equal(created.length, 1);
  const [{ prepareThreadResumeParams }] = created;
  assert.throws(() => prepareThreadResumeParams("thread-1", { config: {} }), authorizedSettingsRequired);

  const { params } = await connection.prepareConfiguration({ model: "gpt-test", systemPrompt: "Answer briefly." }, {}, signal);
  assert.equal(session.preparedThreadSettings, params);
  assert.throws(() => prepareThreadResumeParams("another-thread", { config: {} }), authorizedSettingsRequired);

  const resumed = prepareThreadResumeParams("thread-1", { model: "gpt-resumed", config: { model_reasoning_effort: "low" } });
  assert.equal(resumed.developerInstructions, "Answer briefly.");
  assert.equal(resumed.cwd, workdir);
  assert.equal(resumed.sandbox, "read-only");
  assert.equal(resumed.model, "gpt-resumed");
  assert.deepEqual(resumed.config, { ...params.config, model_reasoning_effort: "low" });
});
