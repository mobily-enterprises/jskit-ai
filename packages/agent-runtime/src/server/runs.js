import { createRunsRepository } from "./repositories/runsRepository.js";
import { requireStoreDependencies } from "./arguments.js";
import { settledWithin } from "./settledWithin.js";
import { startWakeLoop } from "./wakeLoop.js";

// Replies in progress, one per conversation at a time, kept in the database so any server can see
// them (one claimed per conversation, with a heartbeat). Each finished step is saved as it happens,
// so a reply whose server stops (deploy, crash) is carried on from its last step by any server, as
// Claude Code resumes from its transcript.
//
// The table (agentRuns, resources.js) has: conversation_id (its key), started_at, heartbeat_at,
// steps (jsonb), input (jsonb), plus whatever `owner` columns the app adds (for example bot_id).
// A run is stale once its heartbeat (every heartbeatMs) is older than staleSeconds.
export const RUN_LIMITS = { staleSeconds: 60, heartbeatMs: 15000 };

/**
 * The replies in progress, on the agentRuns handle of the feature that owns the agent's tables.
 * @param {object} dependencies
 * @param {Readonly<Record<string, import("@jskit-ai/resource-runtime/server/types").ResourceHandle>>} dependencies.resources The owner's handles (agentResources()).
 * @param {(reason: string) => import("@jskit-ai/resource-runtime/server/types").SystemContext} dependencies.systemContext The owner's system context factory.
 * @param {typeof RUN_LIMITS} [dependencies.limits]
 */
export function createRuns({
  resources,
  systemContext,
  limits = RUN_LIMITS,
  ...removed
}) {
  requireStoreDependencies("createRuns", { resources, systemContext, ...removed }, ["agentRuns"]);
  const repository = createRunsRepository({
    runs: resources.agentRuns,
    options: Object.freeze({ context: systemContext("a reply runs in any conversation, and one a stopped server left is carried on by another server") })
  });
  const staleSeconds = () => Number(limits.staleSeconds);

  /** Claims the conversation for one reply: a new run, or one whose server stopped beating. */
  async function claim(conversationId, owner = {}) {
    if (await repository.insert(conversationId, owner)) return true;
    return Boolean(await repository.takeOver(conversationId, staleSeconds()));
  }

  /** Keeps the run alive; answers the number of runs it touched. */
  function heartbeat(conversationId) {
    return repository.heartbeat(conversationId);
  }

  function release(conversationId) {
    return repository.release(conversationId);
  }

  /** What a reply saved so far: its steps and what started it. */
  function saved(conversationId) {
    return repository.saved(conversationId);
  }

  function save(conversationId, steps, input) {
    return repository.save(conversationId, steps, input);
  }

  /**
   * Replies left part-way by a stopped server, each taken over by this one (still stale when
   * claimed, so two servers can't both take it). `resumable(query)` narrows which kinds count, on
   * the store's read-only query builder.
   */
  async function takeOverStalled({ resumable = (query) => query, count = 10 } = {}) {
    const ids = await repository.stalledIds({ staleSeconds: staleSeconds(), resumable, count });
    const taken = [];
    for (const id of ids) {
      const mine = await repository.takeOver(id, staleSeconds());
      if (mine) taken.push(mine);
    }
    return taken;
  }

  /** When the first run `resumable` counts goes stale (its last heartbeat plus staleSeconds), or null with none. */
  function nextStale({ resumable = (query) => query } = {}) {
    return repository.nextStale({ staleSeconds: staleSeconds(), resumable });
  }

  return Object.freeze({
    limits,
    claim,
    heartbeat,
    release,
    saved,
    save,
    takeOverStalled,
    nextStale
  });
}

/**
 * Carries on the replies stopped servers left; `resume(run)` restarts one. It reads when the first run goes stale (its
 * last heartbeat and staleSeconds), takes stalled runs over only once one has, and otherwise sleeps until then, at most
 * a minute (wakeLoop.js): a run started after a look goes stale no sooner than staleSeconds after its start, past that
 * minute. An idle server sends one read a minute, not a scan every 30 seconds.
 * @param {object} dependencies
 * @param {import("./types.js").AgentRuns} dependencies.runs
 * @param {(run: object) => Promise<unknown>} dependencies.resume
 * @param {(query: object) => object} [dependencies.resumable]
 */
export function startResumer({ runs, resume, resumable }) {
  let stopped = false;
  const loop = startWakeLoop({
    look: async () => {
      try {
        const due = stopped ? null : await runs.nextStale({ resumable });
        if (!due || due.getTime() > Date.now()) return due;
        const taken = await runs.takeOverStalled({ resumable });
        await Promise.all(taken.map((run) => resume(run)));
        return stopped ? null : runs.nextStale({ resumable });
      } catch (error) {
        console.error(`Resuming replies: ${error?.message || error}`);
        throw error;
      }
    }
  });
  return {
    async drain(ms) {
      stopped = true;
      await settledWithin(loop.stop(), ms);
    }
  };
}
