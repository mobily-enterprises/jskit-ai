# Agent loop and agent runtime

Gives applications a model-driven agent loop with tools, and the opt-in tables
and coding tools that let a long agent job be saved, resumed and carried on.

## Sources

- Main: `packages/agent/src/server/loop.js`
- `packages/agent/src/server/index.js`
- `packages/agent/src/server/model.js`
- `packages/agent/src/server/tool.js`
- `packages/agent/src/server/context.js`
- `packages/agent/src/server/checks.js`
- `packages/agent/src/server/summaries.js`
- `packages/agent-runtime/src/server/index.js`
- `packages/agent-runtime/src/server/resources.js`
- `packages/agent-runtime/src/server/runs.js`
- `packages/agent-runtime/src/server/goals.js`
- `packages/agent-runtime/migrations/agent_initial.cjs`

## Public contract

`@jskit-ai/agent/server` runs one agent loop on the AI SDK. `runLoop({ model,
name, instructions, history, tools, maxSteps, ... })` calls the model, runs the
tools it asks for (`createTool` objects) and feeds their results back until the
model answers without a tool call, runs out of steps, or reaches its deadline
(`AGENT_REPLY_MINUTES`, 15 minutes by default). It returns `{ text, transcript,
unfinished?, account? }`: a reply always ends with a message, and one that stops
early ends with the model's own account of where it got to, with `unfinished`
saying the job can carry on. Every step reasons. `onText` streams the reply,
`onStep` and `onSteps` hear and save finished steps, and aborting `signal` ends
the run at once with the signal's reason. With `maxToolCalls`, a call past the
limit never runs; a final step withholds the tools, and a final step that asks
for tools again ends with the `TOOL_CALL_LIMIT` error code. A callback option
that is not a function is refused with a `TypeError` naming it. The package
also exports the chat model, history budgeting and summaries sized for a
1,048,576-token window, and the checks run on each reply. It has no tables.

`@jskit-ai/agent-runtime/server` is opt-in. Its migration creates the
`agent_runs`, `agent_goals`, `agent_summaries`, `agent_summary_queue` and
`agent_commands` tables (PostgreSQL), which `agentResources()` describes as
system-owned table resources. One application feature owns them and hands its
handles and system context factory to `createRuns`, `createGoals`,
`createSummaries` and `createCommands`; each factory refuses, with a
`TypeError` naming what to pass, a Knex or table names instead of those handles,
and the handles refuse any context but a system one
(`SystemContextRequiredError`). A request reads or changes agent rows only
through the stores, after the application has checked that the caller may see
the conversation. Saved runs let another server take over a run a stopped
server left; goals carry a long job on in rounds until it is complete, blocked
or at a limit; summaries run in the background, claimed by one server.
`defaultTools` gives a turn its file, command (in gVisor through `runsc`, or a
local process for development), to-do, notes, goal and ask-the-person tools,
never reaching outside the workspace. Settings: `AGENT_JOB_COST_USD`,
`AGENT_RUNSC` and `AGENT_RIPGREP`.
