import assert from "node:assert/strict";
import test from "node:test";
import { ASSISTANT_MEMORY_CHANGED } from "../src/shared/assistantMemory.js";
import { ACTION_READ_ASSISTANT_MEMORY, ACTION_WRITE_ASSISTANT_MEMORY } from "../src/server/assistantMemoryActions.js";
import { assertAssistantMemory } from "../src/server/support/assistantMemoryConfig.js";
import { resolveAssistantServerConfig } from "../src/server/support/assistantServerConfig.js";
import {
  APP_CONFIG, AVA, BEN, CARL, DANA, ELSEWHERE, answer, callsTool, contextOf, memoryChat, memoryDatabase, memoryServer, textOf
} from "./support/assistantMemoryFixture.js";

// A workspace's assistant memory: one revisioned note per workspace, which a surface that keeps it reads into every
// turn's system prompt and rewrites whole with a tool, and which people read and save over HTTP. A save against an
// older revision is refused; a privacy-class surface never sees the note; only the workspace's members reach it.

test("a missing memory reads as revision 0 and empty; a save with the current revision is written and bumps it", async t => {
  const server = await memoryServer(t, await memoryDatabase(t));
  assert.deepEqual(await server.run(AVA, ACTION_READ_ASSISTANT_MEMORY),
    { revision: 0, text: "", updatedAt: null, updatedByUserId: null, updatedByName: null });

  const saved = await server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "  The team ships on Fridays.  " });
  assert.equal(saved.revision, 1);
  assert.equal(saved.text, "The team ships on Fridays.", "The note is kept trimmed");
  assert.deepEqual([saved.updatedByUserId, saved.updatedByName], ["1", "Ava Moretti"]);
  assert.ok(Date.parse(saved.updatedAt) > Date.now() - 60_000);
  assert.deepEqual(await server.run(BEN, ACTION_READ_ASSISTANT_MEMORY), saved, "Every member reads the same note");

  const again = await server.run(BEN, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 1, text: "Ship on Thursdays." });
  assert.deepEqual([again.revision, again.text, again.updatedByName], [2, "Ship on Thursdays.", "Ben Okafor"]);

  assert.deepEqual(server.published.map(event => [event.realtime.event, event.realtime.audience, event.realtime.payload, event.scope]), [
    [ASSISTANT_MEMORY_CHANGED, "all_workspace_users", { revision: 1 }, { kind: "workspace", id: "7" }],
    [ASSISTANT_MEMORY_CHANGED, "all_workspace_users", { revision: 2 }, { kind: "workspace", id: "7" }]
  ], "Each save tells the workspace's members its revision, never its text");

  const cleared = await server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 2, text: "" });
  assert.deepEqual([cleared.revision, cleared.text], [3, ""], "A save may empty the note");
});

test("a save against an older revision is refused, naming the current one, and changes nothing", async t => {
  const server = await memoryServer(t, await memoryDatabase(t));
  await server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "Ava's note." });
  await server.run(BEN, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 1, text: "Ben's note." });

  await assert.rejects(server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 1, text: "Ava's late edit." }),
    { status: 409, code: "assistant.memory.stale", params: { revision: 2 } });
  await assert.rejects(server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "From scratch." }),
    { status: 409, code: "assistant.memory.stale" }, "A first save made after someone else's is refused too");
  const current = await server.run(AVA, ACTION_READ_ASSISTANT_MEMORY);
  assert.deepEqual([current.revision, current.text, current.updatedByName], [2, "Ben's note.", "Ben Okafor"]);
  assert.equal(server.published.length, 2, "A refused save tells no one");
});

test("a note past 8000 characters is refused", async t => {
  const server = await memoryServer(t, await memoryDatabase(t));
  await server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "x".repeat(8000) });
  await assert.rejects(server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 1, text: "x".repeat(8001) }),
    { code: "ACTION_VALIDATION_FAILED" });
  assert.equal((await server.run(AVA, ACTION_READ_ASSISTANT_MEMORY)).revision, 1);
});

test("only the workspace's members reach its memory, and each workspace keeps its own", async t => {
  const server = await memoryServer(t, await memoryDatabase(t));
  await server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "Team secret plans." });

  // Carl is let into the workspace by a surface that does not require membership; Dana belongs to another workspace and
  // names this one.
  for (const outsider of [CARL, DANA]) {
    await assert.rejects(server.run(outsider, ACTION_READ_ASSISTANT_MEMORY), { status: 404, code: "workspaces.workspace.notFound" });
    await assert.rejects(server.run(outsider, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 1, text: "Overwritten." }),
      { status: 404, code: "workspaces.workspace.notFound" });
  }
  await assert.rejects(server.actions.execute({ actionId: ACTION_READ_ASSISTANT_MEMORY, input: { workspaceSlug: "team" },
    context: { surface: "assistant", channel: "api" } }), { status: 401 }, "Signed out, nothing is read");

  // Dana's own workspace has a memory of its own, which her save does not mix with the team's.
  assert.equal((await server.run(DANA, ACTION_READ_ASSISTANT_MEMORY, {}, { workspace: ELSEWHERE })).revision, 0);
  await server.run(DANA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "Elsewhere's note." }, { workspace: ELSEWHERE });
  assert.equal((await server.run(AVA, ACTION_READ_ASSISTANT_MEMORY)).text, "Team secret plans.");
});

test("a privacy-class surface never reaches the memory: its actions are refused there", async t => {
  const server = await memoryServer(t, await memoryDatabase(t));
  await server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "Team note." });
  await assert.rejects(server.run(AVA, ACTION_READ_ASSISTANT_MEMORY, {}, { surface: "teacher" }), { code: "ACTION_SURFACE_FORBIDDEN" });
  await assert.rejects(server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 1, text: "From the private thread." },
    { surface: "teacher" }), { code: "ACTION_SURFACE_FORBIDDEN" });

  // The memory service refuses such a surface itself, for a caller that reaches it past the actions' surface list.
  const unavailable = { status: 404, code: "assistant.memory.unavailable", message: "This assistant keeps no memory." };
  const context = contextOf(AVA, { surface: "teacher" });
  await assert.rejects(server.memories.read({ workspaceSlug: "team" }, { context }), unavailable);
  await assert.rejects(server.memories.write({ workspaceSlug: "team", expectedRevision: 1, text: "Private." }, { context }), unavailable);
  assert.equal((await server.run(AVA, ACTION_READ_ASSISTANT_MEMORY)).text, "Team note.");
});

test("every turn of a surface that keeps the memory reads it in its system prompt, and its model rewrites it with a tool", async t => {
  const server = await memoryServer(t, await memoryDatabase(t));
  await server.run(BEN, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "The team ships on Fridays." });
  const chat = memoryChat(t, server);

  chat.steps.push(
    () => callsTool("assistant_memory_write", { expectedRevision: 1, text: "The team ships on Fridays. Ava leads releases." }),
    () => answer("Noted."));
  const first = await chat.send(AVA, "ava-1", "Remember that I lead releases.").ended;
  assert.equal(first.status, "completed");
  const [opening, afterTool] = chat.requests;
  assert.match(chat.systemPrompt(opening), /Workspace memory \(revision 1\)/u);
  assert.match(chat.systemPrompt(opening), /The team ships on Fridays\./u);
  assert.ok(chat.toolNames(opening).includes("assistant_memory_write"), "The surface offers the tool that rewrites the memory");
  const toolResult = afterTool.messages.find(message => message.role === "tool");
  assert.match(textOf(toolResult.content), /"revision":2/u);
  const saved = await server.run(AVA, ACTION_READ_ASSISTANT_MEMORY);
  assert.deepEqual([saved.revision, saved.text, saved.updatedByName], [2, "The team ships on Fridays. Ava leads releases.", "Ava Moretti"],
    "The tool saves as the person whose turn ran it");

  // Any member's next turn, in any conversation of the workspace, reads the note as it is now, without a tool call.
  chat.steps.push(() => answer("Ava leads releases."));
  await chat.send(BEN, "ben-1", "Who leads releases?").ended;
  assert.match(chat.systemPrompt(chat.requests.at(-1)), /Workspace memory \(revision 2\)[\s\S]*Ava leads releases\./u);
});

test("the model's save against an older revision is refused with a clear error, and changes nothing", async t => {
  const server = await memoryServer(t, await memoryDatabase(t));
  await server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "First." });
  const chat = memoryChat(t, server);
  chat.steps.push(() => callsTool("assistant_memory_write", { expectedRevision: 0, text: "Overwrites the first." }), () => answer("Sorry."));
  await chat.send(AVA, "ava-1", "Forget everything.").ended;
  const toolResult = textOf(chat.requests.at(-1).messages.find(message => message.role === "tool").content);
  assert.match(toolResult, /assistant\.memory\.stale/u);
  assert.match(toolResult, /changed since it was read/u);
  assert.equal((await server.run(AVA, ACTION_READ_ASSISTANT_MEMORY)).text, "First.");
});

test("a privacy-class conversation never sees the memory: neither in its prompt nor among its tools", async t => {
  const server = await memoryServer(t, await memoryDatabase(t));
  await server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "Team-wide note about Ava." });
  const chat = memoryChat(t, server);
  chat.steps.push(() => answer("Let's study."));
  assert.equal((await chat.send(AVA, "ava-1", "Teach me fractions.", { surface: "teacher" }).ended).status, "completed");
  const [request] = chat.requests;
  assert.doesNotMatch(chat.systemPrompt(request), /Workspace memory|Team-wide note/u);
  assert.deepEqual(chat.toolNames(request).filter(name => name.startsWith("assistant_memory")), []);
});

test("a conversation of someone let into the workspace without membership does not read its memory", async t => {
  const server = await memoryServer(t, await memoryDatabase(t));
  await server.run(AVA, ACTION_WRITE_ASSISTANT_MEMORY, { expectedRevision: 0, text: "Members only." });
  const chat = memoryChat(t, server);
  chat.steps.push(() => answer("Hello."));
  await chat.send(CARL, "carl-1", "Hi.").ended;
  assert.doesNotMatch(chat.systemPrompt(chat.requests[0]), /Members only\./u);
});

test("the memory setting is opt-in, and boot refuses it where it cannot hold", () => {
  assert.equal(resolveAssistantServerConfig({ assistantServer: { assistant: {} } }, "assistant").memory, "none");
  assert.throws(() => resolveAssistantServerConfig({ assistantServer: { assistant: { memory: true } } }, "assistant"),
    /assistantServer\.assistant\.memory must be "workspace" or "none"/u);
  assert.doesNotThrow(() => assertAssistantMemory(APP_CONFIG, { hosted: false }));
  assert.throws(() => assertAssistantMemory(APP_CONFIG, { hosted: true }), /supplies assistant\.conversations/u);
  assert.throws(() => assertAssistantMemory({
    surfaceDefinitions: { home: { enabled: true, requiresWorkspace: false } },
    assistantSurfaces: { home: { settingsSurfaceId: "home", configScope: "global" } },
    assistantServer: { home: { memory: "workspace" } }
  }, { hosted: false }), /runtime surface has no workspace/u);
});
