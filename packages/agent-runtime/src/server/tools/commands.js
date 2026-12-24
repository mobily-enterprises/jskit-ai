import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { createTool, textPart } from "@jskit-ai/agent/server";
import { createCommandsRepository } from "../repositories/commandsRepository.js";
import { requireStoreDependencies } from "../arguments.js";
import { settledWithin } from "../settledWithin.js";

// Commands in the workspace, through an executor (executors.js). One still running after
// `foregroundSeconds` carries on in the background, with a heartbeat, and the model follows it with
// check_command; `onEnd(command)` hears when it ends. Every command is a row in the commands table,
// so check_command shows its status, exit code and output from any server. Its result shows the
// start and the end of the output; all of it (up to `outputFull`) is a file,
// outputDir/<conversation>/<run>.log, that read_command_output reads in parts and the next
// commands can read too (as Claude Code keeps large outputs).
//
// The app runs as several copies with no sticky routing, so the next request about a command may
// reach another server. A cut output is kept in `storage`, the app's runtime.storage (an S3 bucket,
// or a folder every server mounts, in staging and production), under
// agent-runs/<conversation>/<run>.log, before the command's row says it ended. outputDir is each
// server's own copy: read_command_output fetches a missing file from storage, and before a command
// runs, the server fetches the conversation's newest `recentOutputs` cut outputs, however many
// shorter commands came after them, so the path the model was given works on any server.
//
// Per process by nature: the command itself runs on the server that started it, so its live output,
// its timeout and stopping it (stop(), on shutdown) belong to that server. A server that stops
// stops its commands; its heartbeat stops with it, and check_command on any server reports them
// stopped. Until a command ends its row has no output, so its output so far shows nowhere.
//
// The table (agentCommands, resources.js) has: id, conversation_id, why, script, status (running,
// done, failed, timed_out, stopped), exit_code, output, truncated, server, heartbeat_at,
// started_at, ended_at.
export const COMMAND_LIMITS = { foregroundSeconds: 120, maxSeconds: 1800, outputHead: 8000, outputTail: 8000, outputFull: 16 * 1024 * 1024, heartbeatSeconds: 20, staleSeconds: 90, recentOutputs: 50 };

// A running command's row has no output yet (see above).
const RUNNING_NOTE = "Its output shows in check_command once it ends.";

const STORAGE_HINT =
  "a command's whole output is kept there, so read_command_output and the next commands find it on any server. " +
  "Pass the app's runtime.storage: in staging and production an S3 bucket or a folder every server shares";

/**
 * The commands of every conversation, on the agentCommands handle of the feature that owns the
 * agent's tables, run through `executor`.
 * @param {object} dependencies
 * @param {Readonly<Record<string, import("@jskit-ai/resource-runtime/server/types").ResourceHandle>>} dependencies.resources The owner's handles (agentResources()).
 * @param {(reason: string) => import("@jskit-ai/resource-runtime/server/types").SystemContext} dependencies.systemContext The owner's system context factory.
 * @param {import("../types.js").AgentExecutor} dependencies.executor
 * @param {{ getItemRaw(key: string): Promise<unknown>, setItemRaw(key: string, value: Uint8Array): Promise<unknown> }} dependencies.storage
 *   The app's runtime.storage, every server's: where cut outputs are kept.
 * @param {string} [dependencies.outputDir] This server's own copy of the cut outputs, mounted (read
 *   only) into every command.
 * @param {(command: object) => unknown} [dependencies.onEnd]
 * @param {Partial<typeof COMMAND_LIMITS>} [dependencies.limits] Over COMMAND_LIMITS.
 * @param {string} [dependencies.server]
 */
export function createCommands({
  resources,
  systemContext,
  executor,
  storage,
  outputDir = path.join(os.tmpdir(), "agent-runs"),
  onEnd = ignoreEnd,
  limits: given = COMMAND_LIMITS,
  server = `${os.hostname()}:${process.pid}`,
  ...removed
}) {
  requireStoreDependencies("createCommands", { resources, systemContext, ...removed }, ["agentCommands"]);
  // readable-check: allow method-probe - input validation: the app's runtime.storage
  if (typeof storage?.getItemRaw !== "function" || typeof storage?.setItemRaw !== "function") {
    throw new TypeError(`createCommands requires storage, the app's runtime.storage (getItemRaw and setItemRaw): ${STORAGE_HINT}.`);
  }
  const limits = Object.freeze({ ...COMMAND_LIMITS, ...given });
  const live = new Map();
  const store = createCommandsRepository({
    commands: resources.agentCommands,
    options: Object.freeze({ context: systemContext("commands run in any conversation, and any server follows them") })
  });
  const logOf = (conversationId, id) => path.join(outputDir, String(conversationId), `${id}.log`);
  const keyOf = (conversationId, id) => `agent-runs/${conversationId}/${id}.log`;

  /**
   * This server's copy of a cut output, fetched from storage when it has none; null when storage
   * has none either. Throws when storage can't be read.
   */
  async function localCopy(conversationId, id) {
    const log = logOf(conversationId, id);
    if (await access(log).then(() => true, () => false)) return log;
    const stored = await storage.getItemRaw(keyOf(conversationId, id));
    if (stored === null || stored === undefined) return null;
    await mkdir(path.dirname(log), { recursive: true });
    // Written whole, then renamed: a command or another request here never sees half of it.
    const part = `${log}.${randomUUID()}.part`;
    await writeFile(part, toBytes(stored));
    await rename(part, log);
    return log;
  }

  /** Before a command runs: the conversation's newest cut outputs, where its result said they are. */
  async function fetchRecentOutputs(conversationId) {
    const cut = await store.recentCut(conversationId, limits.recentOutputs);
    // A copy that can't be fetched now is left out; read_command_output says why.
    await Promise.all(cut.map((row) => localCopy(conversationId, row.id).catch(() => null)));
  }

  function view(row) {
    return {
      run: String(row.id),
      status: row.status,
      ...(row.exit_code === null || row.exit_code === undefined ? {} : { exitCode: row.exit_code }),
      output: row.output || "",
      ...(row.truncated ? { truncated: true, wholeOutput: `The output was cut. All of it is in ${logOf(row.conversation_id, row.id)} (grep, tail and sed work on it), or read it in parts with read_command_output, run ${row.id}.` } : {})
    };
  }

  async function run({ conversationId, cwd, why, script, seconds = limits.maxSeconds }) {
    if (!executor.available()) return { error: "Commands can't run on this server (its sandbox isn't installed)." };
    await fetchRecentOutputs(conversationId);
    const row = await store.start({ conversationId, why, script, server });
    const log = logOf(conversationId, row.id);
    await mkdir(path.dirname(log), { recursive: true });
    const whole = createWriteStream(log);
    // The output as it comes: all of it to the file, and its start and end for the result.
    const shown = limits.outputHead + limits.outputTail;
    let kept = "";
    let tail = "";
    let size = 0;
    const take = (chunk) => {
      const text = chunk.toString("utf8");
      if (size < limits.outputFull) whole.write(chunk);
      size += text.length;
      if (kept.length < shown) kept += text;
      tail = (tail + text).slice(-limits.outputTail);
    };
    let child;
    try {
      child = await executor.spawn({ script, cwd, mounts: [{ source: path.dirname(log) }] });
    } catch (error) {
      // The sandbox couldn't start (its bundle unwritable, runsc gone): the command ends failed, saying
      // why, rather than stay running with no heartbeat until check_command calls its server stopped.
      await new Promise((resolve) => whole.end(resolve));
      const done = await store.end(row.id, { status: "failed", exitCode: null, output: `The command couldn't start: ${error?.message || error}`, truncated: false });
      await Promise.resolve(onEnd(done)).catch(() => {});
      return view(done);
    }
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, Math.min(seconds, limits.maxSeconds) * 1000);
    const beat = setInterval(() => store.beat(row.id).catch(() => {}), limits.heartbeatSeconds * 1000);
    live.set(row.id, child);
    const ended = new Promise((resolve) => child.on("close", (code) => resolve(code)))
      .then(async (code) => {
        clearTimeout(timer);
        clearInterval(beat);
        live.delete(row.id);
        await new Promise((resolve) => whole.end(resolve));
        const truncated = size > shown;
        // Kept for every server before the row says it ended, so whoever reads the row finds it.
        const unkept = truncated
          ? await readFile(log).then((bytes) => storage.setItemRaw(keyOf(conversationId, row.id), bytes)).then(() => "", (error) => `\n(Its whole output couldn't be kept for the other servers: ${error.message})`)
          : "";
        const output = truncated ? `${kept.slice(0, limits.outputHead)}\n… (${size - shown} characters cut) …\n${tail}${unkept}` : kept;
        const status = timedOut ? "timed_out" : code === 0 ? "done" : "failed";
        const done = await store.end(row.id, { status, exitCode: code, output, truncated });
        await Promise.resolve(onEnd(done)).catch(() => {});
        return done;
      });
    const finished = await settledWithin(ended, limits.foregroundSeconds * 1000);
    if (finished) return view(finished);
    return { run: String(row.id), status: "running", output: kept.slice(0, limits.outputHead), note: "It's still going and carries on in the background; follow it with check_command." };
  }

  /** A running command whose server stopped beating has stopped with it. */
  async function check(conversationId, id) {
    if (!/^\d+$/u.test(String(id))) return { error: "Give the run number from run_command." };
    const row = await store.find(conversationId, id);
    if (!row) return { error: "There's no such command in this conversation." };
    if (row.status === "running" && !live.has(row.id) && Date.now() - new Date(row.heartbeat_at).getTime() > limits.staleSeconds * 1000) {
      const stopped = await store.markStopped(row.id, `${row.output || ""}\n(The server running it stopped, so the command stopped too.)`);
      return view(stopped || row);
    }
    return row.status === "running" ? { ...view(row), note: RUNNING_NOTE } : view(row);
  }

  async function wholeOutput(conversationId, id, fromLine = 1) {
    const row = await store.find(conversationId, id);
    if (!row) return { error: "There's no such command in this conversation." };
    if (row.status === "running") return { error: `It's still running. ${RUNNING_NOTE}` };
    if (!row.truncated) return { note: "Its output wasn't cut, so the result already showed all of it.", output: row.output };
    let log;
    try {
      log = await localCopy(conversationId, row.id);
    } catch (error) {
      return { error: `Its whole output can't be read just now (${error.message}); try again.` };
    }
    if (log === null) return { error: "Its whole output wasn't kept." };
    const whole = await readFile(log, "utf8");
    const { lines, shown } = textPart(whole, fromLine);
    return { run: String(row.id), lines, output: shown };
  }

  /** On shutdown: commands still running here stop, and say so. */
  async function stop() {
    for (const child of live.values()) child.kill();
  }

  return Object.freeze({
    run,
    check,
    wholeOutput,
    stop,
    limits
  });
}

function ignoreEnd() {}

/** What storage's getItemRaw answers (a Buffer, a Uint8Array, an ArrayBuffer or text), as bytes. */
function toBytes(stored) {
  return typeof stored === "string" ? Buffer.from(stored, "utf8") : Buffer.from(/** @type {ArrayBuffer} */ (stored));
}

/**
 * The command tools, for one turn in one conversation.
 * @param {object} options
 * @param {import("../types.js").AgentCommands} options.commands
 * @param {number | string} options.conversationId
 * @param {string} options.root The workspace, where commands run.
 */
export function commandTools({ commands, conversationId, root }) {
  /** The whole output of a run, looked up only by its number from run_command or check_command. */
  async function readOutput({ run, from_line: fromLine = 1 }) {
    return /^\d+$/u.test(run) ? commands.wholeOutput(conversationId, run, fromLine) : { error: "Give the run number from run_command or check_command." };
  }

  return {
    runCommand: createTool(Object.freeze({
      id: "run_command",
      description: `Run a bash script in the workspace: build, test, run programs, use git and the usual Unix tools with pipes and loops. Check what you made and fix errors by running again. A command still running after ${Math.round(commands.limits.foregroundSeconds / 60)} minutes carries on in the background; follow it with check_command.`,
      inputSchema: z.object({
        why: z.string().min(3).max(160).describe("What it does, in a few plain words, e.g. Running the tests"),
        script: z.string().min(1).max(20000).describe("The bash script"),
        seconds: z.number().int().min(5).max(commands.limits.maxSeconds).optional().describe("Most it may take in total; default 30 minutes")
      }),
      execute: ({ why, script, seconds }) => commands.run({ conversationId, cwd: root, why, script, seconds })
    })),
    checkCommand: createTool(Object.freeze({
      id: "check_command",
      description: "See how a command that went on in the background is doing: its status, and its output once it ends.",
      inputSchema: z.object({ run: z.string().min(1).max(30) }),
      execute: ({ run }) => commands.check(conversationId, run)
    })),
    readCommandOutput: createTool(Object.freeze({
      id: "read_command_output",
      description: "Read the whole output of a command whose result was cut (it says so), in parts: give the run number, and from_line to carry on where the last part stopped.",
      inputSchema: z.object({ run: z.string().min(1).max(30), from_line: z.number().int().min(1).optional() }),
      execute: (input) => readOutput(input)
    }))
  };
}
