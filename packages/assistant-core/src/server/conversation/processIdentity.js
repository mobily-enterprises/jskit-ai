import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { isRecord, normalizePositiveInteger } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeNullableText } from "./normalize.js";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
/** How many processes a Linux identity scan reads at once. */
const LINUX_PROCESS_SCAN_BATCH = 32;

// Fixed locale and zone make `lstart` parseable and stable across restarts.
async function runPs(args) {
  const { stdout } = await execFileAsync("ps", args, {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    maxBuffer: 64 * 1024 * 1024
  });
  return stdout;
}

/** A stop that proved nothing: the inspection that refused it, with the error that kept its process table unread. */
function unverifiedStop(inspection, fields = {}) {
  return {
    ...fields,
    identityStatus: inspection.status,
    processExitVerified: false,
    ...(inspection.processTableError ? { processTableError: inspection.processTableError } : {}),
    stopped: false
  };
}

/** The fields of a /proc stat line the identity reads, num_threads among them, or null when it cannot be parsed. */
function linuxProcessStat(value = "") {
  const text = String(value || "");
  const commandEnd = text.lastIndexOf(")");
  if (commandEnd < 0) {
    return null;
  }
  const fields = text.slice(commandEnd + 1).trim().split(/\s+/u);
  const state = String(fields[0] || "");
  const parentPid = Number(fields[1]);
  const processGroupId = Number(fields[2]);
  const startTimeTicks = String(fields[19] || "");
  if (
    !/^[A-Z]$/u.test(state) ||
    !Number.isSafeInteger(parentPid) || parentPid < 0 ||
    !Number.isSafeInteger(processGroupId) || processGroupId <= 0 ||
    !/^\d+$/u.test(startTimeTicks)
  ) {
    return null;
  }
  return {
    parentPid,
    processGroupId,
    startTimeTicks,
    state,
    threadCount: Number(fields[17])
  };
}

/** An environment that only its own user may read. */
const UNREADABLE_ENVIRONMENT = Symbol("unreadable environment");

/**
 * The environment file at `path`, UNREADABLE_ENVIRONMENT when the kernel shows it only to another user, or null
 * when its process or thread has gone; throws for any other failure.
 */
async function readLinuxEnvironment(path) {
  try {
    return await readFile(path);
  } catch (error) {
    const code = String(error?.code || "");
    // ENOENT or ESRCH: gone since its stat was read.
    if (["ENOENT", "ESRCH"].includes(code)) {
      return null;
    }
    // EACCES or EPERM: the kernel shows a process's environment only to its own user, so this is another user's
    // process (or one that raised its privileges). It stays in the scan unreadable: in the leader's group or in a
    // group of this runtime it makes the inspection ambiguous, and elsewhere it is not this runtime's. Every
    // process on a host shared by several users is one, so refusing for it would refuse every inspection there.
    if (!["EACCES", "EPERM"].includes(code)) {
      throw error;
    }
    return UNREADABLE_ENVIRONMENT;
  }
}

/**
 * The environment of a process whose leader is a zombie while other threads remain, read from those threads, as
 * the kernel shows a leader whose memory is released only to root: one that shows content, else one that shows
 * none, else UNREADABLE_ENVIRONMENT when they are shown only to another user (or are exiting, their memory
 * released). Null once no thread but the leader is left, as the process has then ended.
 */
async function readLinuxLiveThreadEnvironment(name) {
  let threadIds;
  try {
    threadIds = (await readdir(`/proc/${name}/task`)).filter((threadId) => /^\d+$/u.test(threadId) && threadId !== name);
  } catch (error) {
    const code = String(error?.code || "");
    if (["ENOENT", "ESRCH"].includes(code)) {
      return null;
    }
    if (!["EACCES", "EPERM"].includes(code)) {
      throw error;
    }
    return UNREADABLE_ENVIRONMENT;
  }
  let empty = null;
  let unreadable = null;
  for (const threadId of threadIds) {
    const environment = await readLinuxEnvironment(`/proc/${name}/task/${threadId}/environ`);
    if (environment === UNREADABLE_ENVIRONMENT) {
      unreadable = environment;
    } else if (environment?.length > 0) {
      return environment;
    } else if (environment) {
      empty = environment;
    }
  }
  return empty ?? unreadable;
}

/**
 * Process-group ownership proof used by execution hosts; callers retain their metadata contract.
 * @param {object} [options]
 * @param {string} [options.runtimeTokenEnvironmentName]
 * @param {string} [options.commandHashEnvironmentName]
 * @param {string} [options.label]
 * @param {string} [options.unavailableCode]
 * @param {NodeJS.Platform} [options.platform]
 * @param {(args: string[]) => Promise<string>} [options.ps] Runs ps; the system's own by default.
 */
export function createConversationProcessIdentity({
  runtimeTokenEnvironmentName = "JSKIT_EXECUTION_RUNTIME_TOKEN",
  commandHashEnvironmentName = "JSKIT_EXECUTION_COMMAND_HASH",
  label = "Native",
  unavailableCode = "native_process_identity_unavailable",
  platform = process.platform,
  ps = runPs
} = {}) {
  const PROCESS_IDENTITY_SETTLE_TIMEOUT_MS = 1000;
  // Darwin inspection spawns ps instead of reading /proc, so it polls less often.
  const PROCESS_IDENTITY_SETTLE_POLL_MS = platform === "darwin" ? 100 : 25;
  const PROCESS_IDENTITY_VERSION = 1;
  const PROCESS_IDENTITY_PLATFORMS = Object.freeze({ linux: "linux-proc", darwin: "darwin" });
  const hostIdentityPlatform = PROCESS_IDENTITY_PLATFORMS[platform] || "";
  const PROCESS_STATE = Object.freeze({ RUNNING: "running", STOPPED: "stopped" });
  const PROCESS_IDENTITY_STATUS = Object.freeze({
    ABSENT: "absent", AMBIGUOUS: "ambiguous", EXACT: "exact", INVALID: "invalid", MISMATCH: "mismatch"
  });

  function processMetadataIsIdentifiable(metadata = {}) {
    return Boolean(
      Number.isSafeInteger(Number(metadata.pid)) && Number(metadata.pid) > 0 &&
      processIdentityIsWellFormed(metadata.processIdentity) &&
      [PROCESS_STATE.RUNNING, PROCESS_STATE.STOPPED].includes(metadata.processState)
    );
  }

  function processIsAlive(pid) {
    const normalizedPid = Number(pid);
    if (!Number.isSafeInteger(normalizedPid) || normalizedPid <= 0) {
      return false;
    }
    try {
      process.kill(normalizedPid, 0);
      return true;
    } catch {
      return false;
    }
  }

  function processGroupIsAlive(processGroupId) {
    const normalizedProcessGroupId = Number(processGroupId);
    if (!Number.isSafeInteger(normalizedProcessGroupId) || normalizedProcessGroupId <= 0) {
      return false;
    }
    if (process.platform === "win32") {
      return processIsAlive(normalizedProcessGroupId);
    }
    try {
      process.kill(-normalizedProcessGroupId, 0);
      return true;
    } catch {
      return false;
    }
  }

  function signalProcessGroup(processGroupId, signal) {
    const normalizedProcessGroupId = Number(processGroupId);
    const target = process.platform === "win32"
      ? normalizedProcessGroupId
      : -normalizedProcessGroupId;
    try {
      process.kill(target, signal);
      return true;
    } catch (error) {
      if (!["ESRCH", "EPERM"].includes(String(error?.code || ""))) {
        throw error;
      }
      return false;
    }
  }

  function normalizeProcessIdentity(value = {}) {
    const normalized = isRecord(value) ? value : {};
    return {
      commandHash: normalizeNullableText(normalized.commandHash),
      platform: normalizeNullableText(normalized.platform),
      runtimeToken: normalizeNullableText(normalized.runtimeToken),
      startTimeTicks: normalizeNullableText(normalized.startTimeTicks),
      version: Number(normalized.version || 0)
    };
  }

  function processIdentityIsWellFormed(value = {}) {
    const identity = normalizeProcessIdentity(value);
    return Boolean(
      identity.version === PROCESS_IDENTITY_VERSION &&
      Object.values(PROCESS_IDENTITY_PLATFORMS).includes(identity.platform) &&
      /^[a-f0-9]{12}$/u.test(identity.commandHash) &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(identity.runtimeToken) &&
      /^\d+$/u.test(identity.startTimeTicks)
    );
  }

  /** The value of `name` in a list of NAME=value environment entries. */
  function environmentValue(entries = [], name = "") {
    const entry = entries.find((assignment) => assignment.startsWith(`${name}=`));
    return entry ? entry.slice(name.length + 1) : "";
  }

  /**
   * One process's record, or null when it has gone, is hidden from this user or has ended as a zombie. A zombie has
   * ended only when it is its thread group's one thread (num_threads 1): a leader whose main thread called
   * pthread_exit is a zombie while the process runs on in its other threads, so it is read through those threads and
   * kept like any running process. A stat or environment read that fails for any other reason (out of file
   * descriptors, say) throws: a live process left out of the scan would let its group look exited, and the
   * inspection then refuses with that error.
   */
  async function linuxProcessRecord(name) {
    let statValue;
    try {
      statValue = await readFile(`/proc/${name}/stat`, "utf8");
    } catch (error) {
      // ENOENT: gone before the open; ESRCH: reaped between the open and the read; EACCES or EPERM: another
      // user's process under hidepid, which hidepid=invisible leaves out of the listing altogether.
      if (["EACCES", "ENOENT", "EPERM", "ESRCH"].includes(String(error?.code || ""))) {
        return null;
      }
      throw error;
    }
    const processStat = linuxProcessStat(statValue);
    if (!processStat || (processStat.state === "Z" && processStat.threadCount === 1)) {
      return null;
    }
    const environment = processStat.state === "Z"
      ? await readLinuxLiveThreadEnvironment(name)
      : await readLinuxEnvironment(`/proc/${name}/environ`);
    if (environment === null) {
      return null;
    }
    const environmentReadable = environment !== UNREADABLE_ENVIRONMENT;
    const entries = environmentReadable ? environment.toString("utf8").split("\0") : [];
    return {
      ...processStat,
      commandHash: environmentValue(entries, commandHashEnvironmentName),
      environmentReadable,
      pid: Number(name),
      runtimeToken: environmentValue(entries, runtimeTokenEnvironmentName)
    };
  }

  /** Every process's record; throws when /proc cannot be listed or a process cannot be read. */
  async function linuxProcessRecords() {
    // Names only, as every numeric entry is a process directory. Listed with entry types, /proc gives a process
    // being reaped mid-listing no type, Node then lstat's that entry, and once the process has gone the lstat's
    // ENOENT rejects the whole listing: read as no processes at all, a live group looked exited.
    const names = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name));
    // Every process is read, since a runtime's processes can leave its group. Read one at a time, each of the
    // scan's two reads per process waited behind the host's other file work, and on a busy host a scan took a
    // third of a second; a bounded batch keeps the open files few and the reads overlapped.
    const records = [];
    for (let index = 0; index < names.length; index += LINUX_PROCESS_SCAN_BATCH) {
      for (const record of await Promise.all(names.slice(index, index + LINUX_PROCESS_SCAN_BATCH).map(linuxProcessRecord))) {
        if (record) {
          records.push(record);
        }
      }
    }
    return records;
  }

  const DARWIN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  /** `ps -o lstart=` in the C locale and UTC, as whole epoch seconds. */
  function darwinStartTime(value = "") {
    const match = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/u.exec(String(value).trim());
    const month = match ? DARWIN_MONTHS.indexOf(match[1]) : -1;
    if (month < 0) {
      return "";
    }
    const [, , day, hours, minutes, seconds, year] = match.map(Number);
    return String(Date.UTC(year, month, day, hours, minutes, seconds) / 1000);
  }

  function darwinCommandsByPid(output = "") {
    const commands = new Map();
    for (const line of String(output).split("\n")) {
      const match = /^\s*(\d+) (.*)$/u.exec(line);
      if (match) {
        commands.set(Number(match[1]), match[2]);
      }
    }
    return commands;
  }

  /** The `ps -E` text after the argument list, as its assignments, or null when no environment is shown. */
  function darwinEnvironment(command, commandWithEnvironment) {
    if (command === undefined || !commandWithEnvironment?.startsWith(command)) {
      return null;
    }
    const assignments = commandWithEnvironment.slice(command.length).split(/\s+/u).filter((entry) => /^[^=\s]+=/u.test(entry));
    return assignments.length ? assignments : null;
  }

  /** The darwin counterpart of the /proc scan. Only the current user's environments are readable;
   * a listing without a separate environment section stays unreadable so inspection degrades to ambiguous. */
  async function darwinProcessRecords() {
    const currentUid = process.getuid();
    const ownProcesses = ["-x", "-U", String(currentUid), "-ww", "-o", "pid=,command="];
    const [table, commandOutput, environmentOutput] = await Promise.all([
      ps(["-ax", "-o", "pid=,pgid=,uid=,stat=,lstart="]),
      ps(ownProcesses),
      ps(["-E", ...ownProcesses])
    ]);
    const commands = darwinCommandsByPid(commandOutput);
    const commandsWithEnvironment = darwinCommandsByPid(environmentOutput);
    const records = [];
    for (const line of String(table).split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+[\d:]{8}\s+\d{4})\s*$/u.exec(line);
      if (!match || match[4].startsWith("Z")) {
        continue;
      }
      const pid = Number(match[1]);
      const environment = Number(match[3]) === currentUid
        ? darwinEnvironment(commands.get(pid), commandsWithEnvironment.get(pid))
        : null;
      records.push({
        commandHash: environmentValue(environment || [], commandHashEnvironmentName),
        environmentReadable: Boolean(environment),
        pid,
        processGroupId: Number(match[2]),
        runtimeToken: environmentValue(environment || [], runtimeTokenEnvironmentName),
        startTimeTicks: darwinStartTime(match[5])
      });
    }
    return records;
  }

  /**
   * An inspector's answer, which may be null, as an exact or ambiguous set of process groups. An ambiguous answer
   * keeps `processTableError`, the error that kept the process table from being read, when that is why.
   */
  function normalizeProcessIdentityInspection(value) {
    const status = Object.values(PROCESS_IDENTITY_STATUS).includes(value?.status)
      ? value.status
      : PROCESS_IDENTITY_STATUS.AMBIGUOUS;
    const processTableError = status === PROCESS_IDENTITY_STATUS.AMBIGUOUS
      ? normalizeNullableText(value?.processTableError)
      : "";
    return {
      processGroupIds: [...new Set((Array.isArray(value?.processGroupIds)
        ? value.processGroupIds
        : [])
        .map(Number)
        .filter((processGroupId) => Number.isSafeInteger(processGroupId) && processGroupId > 0))],
      ...(processTableError ? { processTableError } : {}),
      status
    };
  }

  async function inspectHostProcessIdentity(metadata = {}) {
    if (!processMetadataIsIdentifiable(metadata)) {
      return {
        processGroupIds: [],
        status: PROCESS_IDENTITY_STATUS.INVALID
      };
    }
    if (metadata.processState === PROCESS_STATE.STOPPED) {
      return {
        processGroupIds: [],
        status: PROCESS_IDENTITY_STATUS.ABSENT
      };
    }
    const identity = metadata.processIdentity;
    if (identity.platform !== hostIdentityPlatform) {
      return {
        processGroupIds: [],
        status: PROCESS_IDENTITY_STATUS.AMBIGUOUS
      };
    }
    let records;
    try {
      records = await (platform === "darwin" ? darwinProcessRecords() : linuxProcessRecords());
    } catch (error) {
      // A process table that could not be read proves nothing either way, on either platform: the check refuses,
      // and says why.
      return {
        processGroupIds: [],
        processTableError: String(error?.message || error || "The process table could not be read."),
        status: PROCESS_IDENTITY_STATUS.AMBIGUOUS
      };
    }
    const rootProcessGroupId = Number(metadata.pid);
    const rootGroupMembers = records.filter(({ processGroupId }) => processGroupId === rootProcessGroupId);
    const exactRecords = [];
    const rootUnreadable = rootGroupMembers.some(({ environmentReadable }) => !environmentReadable);
    for (const record of records) {
      if (!record.environmentReadable) {
        continue;
      }
      if (record.runtimeToken === identity.runtimeToken && record.commandHash === identity.commandHash) {
        exactRecords.push(record);
      }
    }
    const exactLeader = exactRecords.find(({ pid }) => pid === rootProcessGroupId);
    if (exactLeader && exactLeader.startTimeTicks !== identity.startTimeTicks) {
      return {
        processGroupIds: [],
        status: PROCESS_IDENTITY_STATUS.AMBIGUOUS
      };
    }
    if (exactRecords.length === 0) {
      if (rootUnreadable) {
        return {
          processGroupIds: [],
          status: PROCESS_IDENTITY_STATUS.AMBIGUOUS
        };
      }
      return {
        processGroupIds: [],
        status: rootGroupMembers.length > 0 || processGroupIsAlive(rootProcessGroupId)
          ? PROCESS_IDENTITY_STATUS.MISMATCH
          : PROCESS_IDENTITY_STATUS.ABSENT
      };
    }
    const processGroupIds = [...new Set(exactRecords.map(({ processGroupId }) => processGroupId))];
    for (const processGroupId of processGroupIds) {
      const groupMembers = records.filter((record) => record.processGroupId === processGroupId);
      if (groupMembers.some((record) => (
        !record.environmentReadable || !exactRecords.some(({ pid }) => pid === record.pid)
      ))) {
        return {
          processGroupIds: [],
          status: PROCESS_IDENTITY_STATUS.AMBIGUOUS
        };
      }
    }
    if (
      rootGroupMembers.some((record) => !exactRecords.some(({ pid }) => pid === record.pid))
    ) {
      return {
        processGroupIds: [],
        status: PROCESS_IDENTITY_STATUS.AMBIGUOUS
      };
    }
    return {
      processGroupIds,
      status: PROCESS_IDENTITY_STATUS.EXACT
    };
  }

  async function inspectProcessIdentity(metadata = {}, options = {}) {
    const inspector = options.processIdentityInspector ?? inspectHostProcessIdentity;
    return normalizeProcessIdentityInspection(await inspector(metadata));
  }

  /**
   * Inspects the group again while its answer is one of `waitsWhile` and the window lasts, and returns the last answer.
   * The window bounds the wait, not an inspection: each one reads the whole process table, which on a host starved of
   * CPU can take longer than the window, and its answer tells what the group was when it began. So a wait ends on a
   * waiting answer only from an inspection that began once the window had ended.
   */
  async function inspectProcessIdentityWithin(metadata, options, { pollMs, timeoutMs, waitsWhile }) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const startedAt = Date.now();
      const inspection = await inspectProcessIdentity(metadata, options);
      if (!waitsWhile.includes(inspection.status) || startedAt >= deadline) {
        return inspection;
      }
      await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  async function waitForProcessIdentityExit(metadata = {}, options = {}, timeoutMs = 0) {
    // An ambiguous group is not yet known to have exited: a member mid-exit has released its memory, so its
    // environment cannot be read for a few milliseconds before it is a zombie. It is inspected again until it is
    // absent or mismatched, or the deadline passes and the stop stays unverified.
    return inspectProcessIdentityWithin(metadata, options, {
      pollMs: 100,
      timeoutMs,
      waitsWhile: [PROCESS_IDENTITY_STATUS.EXACT, PROCESS_IDENTITY_STATUS.AMBIGUOUS]
    });
  }

  async function waitForProcessIdentityToSettle(metadata = {}, options = {}) {
    const timeoutMs = normalizePositiveInteger(
      options.processIdentitySettleTimeoutMs,
      { fallback: PROCESS_IDENTITY_SETTLE_TIMEOUT_MS }
    );
    const pollMs = normalizePositiveInteger(
      options.processIdentitySettlePollMs,
      { fallback: PROCESS_IDENTITY_SETTLE_POLL_MS }
    );
    return inspectProcessIdentityWithin(metadata, options, {
      pollMs,
      timeoutMs,
      waitsWhile: [PROCESS_IDENTITY_STATUS.AMBIGUOUS]
    });
  }

  async function signalVerifiedProcessGroups(metadata = {}, signal = "SIGTERM", options = {}) {
    const signalProcessGroupImpl = options.signalProcessGroup ?? signalProcessGroup;
    const initial = await waitForProcessIdentityToSettle(metadata, options);
    if (initial.status !== PROCESS_IDENTITY_STATUS.EXACT) {
      return {
        inspection: initial,
        signaledProcessGroups: []
      };
    }
    const rootProcessGroupId = Number(metadata.pid);
    const orderedProcessGroupIds = [
      ...initial.processGroupIds.filter((processGroupId) => processGroupId !== rootProcessGroupId),
      ...initial.processGroupIds.filter((processGroupId) => processGroupId === rootProcessGroupId)
    ];
    const signaledProcessGroups = [];
    for (const processGroupId of orderedProcessGroupIds) {
      const current = await waitForProcessIdentityToSettle(metadata, options);
      if (
        current.status === PROCESS_IDENTITY_STATUS.ABSENT ||
        current.status === PROCESS_IDENTITY_STATUS.MISMATCH
      ) {
        return {
          inspection: current,
          signaledProcessGroups
        };
      }
      if (current.status !== PROCESS_IDENTITY_STATUS.EXACT) {
        return {
          inspection: current,
          signaledProcessGroups
        };
      }
      if (!current.processGroupIds.includes(processGroupId)) {
        continue;
      }
      signalProcessGroupImpl(processGroupId, signal);
      signaledProcessGroups.push(processGroupId);
    }
    return {
      inspection: await waitForProcessIdentityToSettle(metadata, options),
      signaledProcessGroups
    };
  }

  async function stopProcessGroup(metadata = {}, options = {}) {
    if (!processMetadataIsIdentifiable(metadata)) {
      return {
        identityStatus: PROCESS_IDENTITY_STATUS.INVALID,
        processExitVerified: false,
        stopped: false
      };
    }
    if (
      metadata.processState === PROCESS_STATE.STOPPED &&
      metadata.processExitVerifiedAt
    ) {
      return {
        alreadyStopped: true,
        identityStatus: PROCESS_IDENTITY_STATUS.ABSENT,
        processExitVerified: true,
        stopped: false
      };
    }
    const before = await waitForProcessIdentityToSettle(metadata, options);
    if (
      before.status === PROCESS_IDENTITY_STATUS.ABSENT ||
      before.status === PROCESS_IDENTITY_STATUS.MISMATCH
    ) {
      return {
        identityStatus: before.status,
        processExitVerified: true,
        stopped: false
      };
    }
    if (before.status !== PROCESS_IDENTITY_STATUS.EXACT) {
      return unverifiedStop(before);
    }
    const term = await signalVerifiedProcessGroups(metadata, "SIGTERM", options);
    if (term.inspection.status === PROCESS_IDENTITY_STATUS.AMBIGUOUS) {
      return unverifiedStop(term.inspection, { signaledProcessGroups: term.signaledProcessGroups });
    }
    let after = await waitForProcessIdentityExit(
      metadata,
      options,
      normalizePositiveInteger(options.termTimeoutMs, { fallback: 3000 })
    );
    let signaledProcessGroups = [...term.signaledProcessGroups];
    if (after.status === PROCESS_IDENTITY_STATUS.EXACT) {
      const kill = await signalVerifiedProcessGroups(metadata, "SIGKILL", options);
      signaledProcessGroups = [...new Set([
        ...signaledProcessGroups,
        ...kill.signaledProcessGroups
      ])];
      if (kill.inspection.status === PROCESS_IDENTITY_STATUS.AMBIGUOUS) {
        return unverifiedStop(kill.inspection, { signaledProcessGroups });
      }
      after = await waitForProcessIdentityExit(
        metadata,
        options,
        normalizePositiveInteger(options.killTimeoutMs, { fallback: 1000 })
      );
    }
    const processExitVerified = [
      PROCESS_IDENTITY_STATUS.ABSENT,
      PROCESS_IDENTITY_STATUS.MISMATCH
    ].includes(after.status);
    return {
      descendantProcessGroups: signaledProcessGroups.filter((processGroupId) => (
        processGroupId !== Number(metadata.pid)
      )),
      identityStatus: after.status,
      pid: Number(metadata.pid),
      processExitVerified,
      ...(after.processTableError ? { processTableError: after.processTableError } : {}),
      signaledProcessGroups,
      stopped: processExitVerified && signaledProcessGroups.length > 0
    };
  }

  /** The process's group and start time, or null when they cannot be parsed; throws when they cannot be read. */
  async function captureProcessStart(pid) {
    if (platform !== "darwin") {
      return linuxProcessStat(await readFile(`/proc/${pid}/stat`, "utf8"));
    }
    const output = String(await ps(["-o", "pgid=,lstart=", "-p", String(pid)]));
    const match = /^\s*(\d+)\s+(.+?)\s*$/u.exec(output);
    return match ? { processGroupId: Number(match[1]), startTimeTicks: darwinStartTime(match[2]) } : null;
  }

  async function captureProcessIdentity({
    commandHash = "",
    pid = null,
    reportedIdentity = null,
    runtimeToken = ""
  } = {}) {
    const expectedCommandHash = normalizeNullableText(commandHash);
    const expectedRuntimeToken = normalizeNullableText(runtimeToken);
    const reported = normalizeProcessIdentity(reportedIdentity);
    if (
      processIdentityIsWellFormed(reported) &&
      reported.commandHash === expectedCommandHash &&
      reported.runtimeToken === expectedRuntimeToken
    ) {
      return reported;
    }
    const normalizedPid = Number(pid);
    let readError = null;
    const processStat = hostIdentityPlatform && Number.isSafeInteger(normalizedPid) && normalizedPid > 0
      ? await captureProcessStart(normalizedPid).catch((error) => {
        readError = error;
        return null;
      })
      : null;
    if (!processStat?.startTimeTicks || processStat.processGroupId !== normalizedPid) {
      const error = readError
        ? new Error(`${label} process identity could not be captured: ${String(readError?.message || readError)}`, {
          cause: readError
        })
        : new Error(`${label} process identity could not be captured.`);
      error.code = unavailableCode;
      throw error;
    }
    return {
      commandHash: expectedCommandHash,
      platform: hostIdentityPlatform,
      runtimeToken: expectedRuntimeToken,
      startTimeTicks: processStat.startTimeTicks,
      version: PROCESS_IDENTITY_VERSION
    };
  }

  return Object.freeze({
    normalize: normalizeProcessIdentity,
    isValid: processIdentityIsWellFormed,
    normalizeInspection: normalizeProcessIdentityInspection,
    capture: captureProcessIdentity,
    inspect: inspectProcessIdentity,
    stop: stopProcessGroup,
    isProcessAlive: processIsAlive
  });
}
