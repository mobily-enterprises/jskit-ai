const DESCRIPTION_LIMIT = 200;
const LISTED_LIMIT = 50;
const CLOSED_LIMIT = 50;
const ENDED_STATUSES = new Set(["completed", "failed", "stopped", "killed"]);
const STOP_STATUSES = new Set(["stopped", "killed"]);

// Claude's own description of a task, never its command, cut to its limit.
function taskDescription(value) {
  return typeof value === "string" ? Array.from(value).slice(0, DESCRIPTION_LIMIT).join("") : "";
}

/**
 * A native turn's Claude background tasks (Bash commands, agents and the like
 * Claude runs beside its main loop), by task id: what Claude says each is
 * (`task_type`, its own `description`), when the turn first saw it, and how it
 * ended. Ambient tasks are never counted.
 *
 * It also decides what a task's end does to the turn's outcome. A task that
 * ends on its own is reported to Claude's main model, which answers it, so the
 * outcome is retired until that answer. A task that ends by a stop (`stopped`
 * or `killed`, Claude's own or one asked for here) is not answered, so the
 * outcome stands and a finished turn can settle. A task that leaves Claude's
 * list before its notification retires the outcome until that notification
 * says how it ended: a stop with no model loop between gives the outcome back.
 * @param {{ failure: (message: string, options: { code: string, messageCode: string }) => Error }} dependencies
 */
export function createClaudeBackgroundTasks({ failure }) {
  /** @type {Map<string, { id: string, kind: string, description: string, startedAt: string, endedAt?: string, status: string, stopRequested?: boolean }>} */
  const tasks = new Map();
  let held = null;

  const isOpen = task => Boolean(task && !task.endedAt);

  function open(id, fields) {
    const task = tasks.get(id);
    if (isOpen(task)) {
      if (fields.task_type) task.kind = String(fields.task_type);
      if (fields.description) task.description = taskDescription(fields.description);
      return;
    }
    tasks.delete(id);
    tasks.set(id, { id, kind: typeof fields.task_type === "string" ? fields.task_type : "",
      description: taskDescription(fields.description), startedAt: new Date().toISOString(), status: "running" });
  }

  // How the task ended: "stop", "own" (it ended on its own) or "unknown" (it left Claude's list).
  function close(task, status) {
    task.endedAt = new Date().toISOString();
    task.status = status || (task.stopRequested ? "stopped" : "ended");
    // The earliest ended go first, never this task nor one whose notification still holds the turn's outcome.
    const closed = [...tasks.values()].filter(entry => entry.endedAt);
    const prunable = closed.filter(entry => entry !== task && !held?.ids.has(entry.id))
      .sort((first, second) => first.endedAt.localeCompare(second.endedAt));
    for (const old of prunable.slice(0, Math.max(0, closed.length - CLOSED_LIMIT))) tasks.delete(old.id);
    if (STOP_STATUSES.has(task.status)) return "stop";
    return status ? "own" : "unknown";
  }

  // A closed task's notification: a stop gives back the outcome its removal retired.
  function notified(task, status) {
    task.status = status;
    if (!held?.ids.has(task.id)) return;
    if (STOP_STATUSES.has(status)) held.ids.delete(task.id);
    else held = null;
  }

  /**
   * Applies one system frame and returns the turn's outcome after it.
   * @template T
   * @param {Record<string, any>} frame
   * @param {T} outcome
   * @returns {T | null}
   */
  function received(frame, outcome) {
    const ends = [];
    if (frame.subtype === "background_tasks_changed") {
      const listed = new Set();
      for (const task of frame.tasks || []) {
        if (!task.task_id || task.ambient) continue;
        listed.add(task.task_id);
        open(task.task_id, task);
      }
      for (const task of tasks.values()) if (isOpen(task) && !listed.has(task.id)) ends.push([task.id, close(task, "")]);
    }
    if (frame.subtype === "task_started" && frame.task_id && !frame.ambient) open(frame.task_id, frame);
    if (["task_notification", "task_updated"].includes(frame.subtype)) {
      const status = frame.status || frame.patch?.status;
      const task = tasks.get(frame.task_id);
      if (ENDED_STATUSES.has(status) && isOpen(task)) ends.push([task.id, close(task, status)]);
      else if (ENDED_STATUSES.has(status) && task) notified(task, status);
      else if (isOpen(task) && typeof frame.patch?.description === "string") task.description = taskDescription(frame.patch.description);
    }
    if (ends.some(([, end]) => end === "own")) {
      held = null;
      return null;
    }
    const unknown = ends.filter(([, end]) => end === "unknown").map(([id]) => id);
    if (unknown.length) {
      const retired = outcome || held?.outcome;
      held = retired ? { outcome: retired, ids: new Set([...held?.ids || [], ...unknown]) } : null;
      return null;
    }
    if (held && !held.ids.size) {
      const restored = held.outcome;
      held = null;
      return outcome || restored;
    }
    return outcome;
  }

  /**
   * Asks Claude to stop one open task with its `stop_task` control.
   * @param {unknown} taskId
   * @param {{ request: (request: Record<string, any>) => Promise<unknown> } | null} client Claude's control client, if the turn has one
   */
  async function stop(taskId, client) {
    const task = typeof taskId === "string" ? tasks.get(taskId) : undefined;
    if (!isOpen(task)) {
      throw failure("This Claude background task is not running.", {
        code: "assistant_claude_background_task_not_running", messageCode: "assistant.claude.backgroundTaskNotRunning" });
    }
    if (!client) {
      throw failure("Claude can't be reached to stop this background task.", {
        code: "assistant_claude_background_task_control_unavailable", messageCode: "assistant.claude.backgroundTaskControlUnavailable" });
    }
    const wasRequested = task.stopRequested === true;
    task.stopRequested = true;
    task.status = "stopping";
    try {
      await client.request({ subtype: "stop_task", task_id: task.id });
    } catch (error) {
      if (isOpen(task) && !wasRequested) {
        task.stopRequested = false;
        task.status = "running";
      }
      return { ok: false, stopped: false, messageCode: "assistant.claude.backgroundTaskStopRefused", error: error?.message || String(error) };
    }
    return { ok: true, stopped: true };
  }

  function isRunning(taskId) {
    return isOpen(tasks.get(taskId));
  }

  // Claude's ambient tasks aside, the tasks still running.
  function count() {
    let open = 0;
    for (const task of tasks.values()) if (isOpen(task)) open++;
    return open;
  }

  function list() {
    const listed = [];
    for (const task of tasks.values()) {
      if (listed.length === LISTED_LIMIT) break;
      if (isOpen(task)) listed.push({ id: task.id, kind: task.kind, description: task.description, startedAt: task.startedAt, status: task.status });
    }
    return listed;
  }

  // A model loop or result of Claude's owns the outcome: a later stop cannot give an older one back.
  function release() {
    held = null;
  }

  function clear() {
    tasks.clear();
    held = null;
  }

  return Object.freeze({
    received,
    stop,
    isRunning,
    count,
    list,
    release,
    clear
  });
}
