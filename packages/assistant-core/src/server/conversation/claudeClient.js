import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";

const CLAUDE_JSON_MAX_FRAME_BYTES = 16 * 1024 * 1024;

// messageCode names the sentence, since one protocol code covers several.
function claudeProtocolError(message, { code = "assistant_claude_protocol_error", params, messageCode } = {}) {
  return Object.assign(new Error(message), { code, ...(params ? { params } : {}), ...(messageCode ? { messageCode, messageParams: {} } : {}) });
}

// Geometric growth keeps fragmented frames linear with bounded memory. Decode complete
// frames, so a UTF-8 character split across pipe reads is never corrupted.
async function* readClaudeJsonFrames(stream, { maxFrameBytes = CLAUDE_JSON_MAX_FRAME_BYTES, allowIncompleteTail = false } = {}) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) {
    throw new TypeError("Claude JSON frame limits must be positive integers.");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = Buffer.alloc(0);
  let length = 0;
  function append(part) {
    const required = length + part.length;
    if (required > maxFrameBytes) throw claudeProtocolError("Claude JSON frame exceeded its size limit.");
    if (required > buffer.length) {
      const next = Buffer.allocUnsafe(Math.min(maxFrameBytes, Math.max(required, buffer.length * 2, 4096)));
      buffer.copy(next, 0, 0, length);
      buffer = next;
    }
    part.copy(buffer, length);
    length = required;
  }
  function parse(bytes) {
    let frame;
    try {
      const line = decoder.decode(bytes).trim();
      if (!line) return null;
      frame = JSON.parse(line);
    } catch {
      // Never include the frame: it can contain prompts, tool results, or secrets.
      throw claudeProtocolError("Claude returned invalid UTF-8 or JSON.");
    }
    if (!frame || typeof frame !== "object" || Array.isArray(frame) || typeof frame.type !== "string") {
      throw claudeProtocolError("Claude returned a JSON frame without an event type.");
    }
    return frame;
  }
  for await (const input of stream) {
    const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input);
    let offset = 0;
    for (let end = chunk.indexOf(10, offset); end !== -1; end = chunk.indexOf(10, offset)) {
      const part = chunk.subarray(offset, end);
      if (length + part.length > maxFrameBytes) throw claudeProtocolError("Claude JSON frame exceeded its size limit.");
      if (length) append(part);
      const bytes = length ? buffer.subarray(0, length) : part;
      length = 0;
      const frame = parse(bytes);
      if (frame) yield frame;
      offset = end + 1;
    }
    append(chunk.subarray(offset));
  }
  // A truncated write is not a complete protocol frame, even if it parses.
  if (length && !allowIncompleteTail) throw claudeProtocolError("Claude JSON stream ended in an incomplete frame.");
}

/** A Claude connection whose owner keeps no native events. */
async function ignoreClaudeFrame() {}

/** A Claude connection whose owner keeps no record of its failure. */
async function ignoreClaudeFailure() {}

/** A Claude connection whose owner does not need frames as they are read. */
function ignoreFrameRead() {}

/** A control request whose caller follows none of its stages. */
function reportNoProgress() {}

/** A control request whose caller reads its answer only when the request resolves. */
function ignoreResponse() {}

/**
 * The Claude Code CLI's JSON stream: ordered native events, control requests both ways and user messages.
 * @param {object} options
 * @param {import("node:stream").Duplex} options.stream
 * @param {(frame: Record<string, any>) => Promise<unknown>} [options.onEvent]
 * @param {(frame: Record<string, any>) => void} [options.onFrameRead] Each event frame as it is read, before onEvent,
 *   which runs in order behind earlier frames' processing: what Claude said, and when, whatever the host's backlog
 *   (an acknowledgement is Claude's when it arrives, not when it is stored).
 * @param {(request: Record<string, any>, context: { signal: AbortSignal }) => Promise<unknown>} [options.onControlRequest]
 * @param {(error: Error) => Promise<unknown>} [options.onFailure]
 * @param {number} [options.timeoutMs]
 */
function createClaudeJsonClient({
  stream,
  onEvent = ignoreClaudeFrame,
  onFrameRead = ignoreFrameRead,
  onControlRequest,
  onFailure = ignoreClaudeFailure,
  timeoutMs = 30_000
}) {
  const requests = new Map();
  const incoming = new Map();
  let failure = null;
  let closed = false;
  let supportsSendNow = false;
  let writes = Promise.resolve();
  let events = Promise.resolve();
  let queuedEventBytes = 0;
  let queuedControlBytes = 0;
  let wakeReader = null;

  /** Lets a reader held back by waiting events check again whether it may read on. */
  function wake() {
    wakeReader?.();
    wakeReader = null;
  }

  function fail(error) {
    failure ||= error;
    wake();
    for (const pending of requests.values()) pending.reject(failure);
    requests.clear();
    for (const pending of incoming.values()) pending.controller.abort(failure);
    stream.destroy();
  }

  // Duplex teardown can emit an error after the readable iterator has ended.
  // Keep its owner attached until both sides have actually closed.
  stream.on("error", fail);
  stream.once("close", () => stream.off("error", fail));

  function write(frame) {
    const payload = `${JSON.stringify(frame)}\n`;
    if (Buffer.byteLength(payload) > CLAUDE_JSON_MAX_FRAME_BYTES) {
      return Promise.reject(claudeProtocolError("Claude input exceeded its size limit."));
    }
    const next = writes.then(() => new Promise((resolve, reject) => {
      if (failure || closed || stream.destroyed) {
        reject(failure || claudeProtocolError("Claude connection is closed.", { messageCode: "assistant.claude.connectionClosed" }));
        return;
      }
      // A write callback, unlike write()'s boolean return, respects backpressure
      // and reports EPIPE. A completed write is NOT an admission acknowledgement.
      stream.write(payload, (error) => error ? reject(error) : resolve());
    }));
    writes = next.catch((error) => { fail(error); });
    return next;
  }

  async function request(request, options = {}) {
    if (failure || closed) throw failure || claudeProtocolError("Claude connection is closed.", { messageCode: "assistant.claude.connectionClosed" });
    const requestId = randomUUID();
    const { onProgress = reportNoProgress, onResponse = ignoreResponse } = options;
    function progress(stage) {
      try { onProgress(stage); }
      catch { /* Diagnostic observers cannot change protocol completion. */ }
    }
    let timer;
    const response = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        requests.delete(requestId);
        reject(claudeProtocolError(`Claude ${request.subtype} timed out.`, {
          code: "assistant_claude_control_timeout", params: { request: request.subtype }
        }));
      }, options.timeoutMs ?? timeoutMs);
      requests.set(requestId, { resolve, reject, received: () => progress("response_received"), respond: onResponse });
    });
    wake(); // Its reply may be in the pipe behind events that wait.
    // Install both observers before a write can fail or an immediate reply arrives.
    try {
      progress("requested");
      const [, result] = await Promise.all([
        write({ type: "control_request", request_id: requestId, request }).then(() => progress("written")), response
      ]);
      return result;
    } finally {
      clearTimeout(timer);
      requests.delete(requestId);
    }
  }

  function receiveControl(frame) {
    const id = frame.request_id;
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    if (typeof id !== "string" || !id || id.length > 256 || incoming.has(id) || incoming.size >= 32 ||
        queuedControlBytes + bytes > 2 * CLAUDE_JSON_MAX_FRAME_BYTES) {
      throw claudeProtocolError("Claude control processing exceeded its limits or reused an active request id.");
    }
    const controller = new AbortController();
    const precedingEvents = events;
    queuedControlBytes += bytes;
    const pending = { controller };
    incoming.set(id, pending);
    pending.done = (async () => {
      let response;
      try {
        // Admission and preceding native tool-use events must be persisted first.
        // Waiting here does not block the reader from answering interrupt controls.
        await precedingEvents;
        controller.signal.throwIfAborted();
        if (!onControlRequest) throw claudeProtocolError("This control request requires the native Claude Code terminal.", { messageCode: "assistant.claude.controlNeedsTerminal" });
        const value = await onControlRequest(frame.request, { signal: controller.signal });
        response = { subtype: "success", request_id: id, response: value || {} };
      } catch (error) {
        response = { subtype: "error", request_id: id, error: error.message || "Claude control request failed." };
      }
      if (!controller.signal.aborted && !closed && !failure) await write({ type: "control_response", response });
    })().catch(fail).finally(() => { incoming.delete(id); queuedControlBytes -= bytes; });
  }

  const completion = (async () => {
    try {
      // Teardown belongs to this client after queued events finish, not the iterator.
      for await (const frame of readClaudeJsonFrames(stream.iterator({ destroyOnReturn: false }))) {
        if (frame.type === "control_response") {
          const response = frame.response;
          const pending = requests.get(response?.request_id);
          if (!pending) continue; // A timed-out request may still get a reply.
          requests.delete(response.request_id);
          pending.received();
          if (response.subtype === "success") {
            // Read here, before later frames are queued (see interrupt).
            pending.respond(response.response || {});
            pending.resolve(response.response || {});
          }
          else pending.reject(claudeProtocolError(String(response.error || "Claude control request failed.")));
        } else if (frame.type === "control_request") {
          receiveControl(frame);
        } else if (frame.type === "control_cancel_request") {
          incoming.get(frame.request_id)?.controller.abort(claudeProtocolError("Claude cancelled this control request."));
        } else {
          if (frame.type === "system" && frame.subtype === "init") {
            supportsSendNow = frame.capabilities?.includes("interrupt_send_now_v1") === true;
          }
          try { onFrameRead(frame); }
          catch { /* Noticing a frame never changes the stream; onEvent still processes it. */ }
          const bytes = Buffer.byteLength(JSON.stringify(frame));
          queuedEventBytes += bytes;
          // Persist events in order without blocking control replies behind
          // disk writes or realtime subscribers.
          events = events.then(async () => {
            try {
              if (!closed && !failure) await onEvent(frame);
            } finally {
              queuedEventBytes -= bytes;
              if (queuedEventBytes <= 2 * CLAUDE_JSON_MAX_FRAME_BYTES) wake();
            }
          });
          void events.catch(fail);
          // Bound the queued payload by reading no further until it drains: the
          // rest stays in the pipe, which holds Claude's writes back, instead of
          // ending the run. While a request of ours waits, read on, since its
          // reply can be behind those events; its timeout bounds that read-ahead.
          // Claude's own controls wait for the events before them anyway.
          while (queuedEventBytes > 2 * CLAUDE_JSON_MAX_FRAME_BYTES && !requests.size && !failure && !closed) {
            await new Promise(resolve => { wakeReader = resolve; });
          }
        }
      }
      await events;
      if (!closed) throw claudeProtocolError("Claude event connection ended unexpectedly.", {
        code: "assistant_claude_observation_lost", messageCode: "assistant.claude.eventConnectionEnded"
      });
    } catch (error) {
      if (!closed) {
        fail(error);
        await onFailure(failure);
      }
    } finally {
      fail(failure || claudeProtocolError("Claude connection is closed.", { messageCode: "assistant.claude.connectionClosed" }));
    }
  })();
  // Callers can await completion; the background observer must never leak an
  // unhandled rejection if their failure callback itself fails.
  void completion.catch(() => {});

  /** Whether the CLI announced targeted Send now. */
  function sendNowSupported() {
    return supportsSendNow;
  }

  /**
   * The protocol handshake, with the host's hooks. `perTaskStopAffordance`
   * (Claude Code 2.1.246 and later) makes every later interrupt of this
   * process spare its running background agents; without it an interrupt ends
   * them. Claude reads only the process's first initialize.
   */
  function initialize({ hooks, perTaskStopAffordance = false } = {}, options) {
    return request({ subtype: "initialize", ...(hooks ? { hooks } : {}),
      ...(perTaskStopAffordance ? { perTaskStopAffordance: true } : {}) }, options);
  }

  /**
   * Claude's interrupt, which ends the running turn. Whether its background
   * agents run on was settled at initialize (`perTaskStopAffordance`); the
   * interrupt itself carries no such field. A control response passes the
   * ordered event queue, so `onReceipt` runs in that queue at the receipt's
   * place: after the frames Claude wrote before it are handled and before any
   * later one, where the turn's state says whether a turn was under way when
   * the interrupt landed.
   */
  async function interrupt({ timeoutMs, onReceipt } = {}) {
    let ordered;
    const receipt = await request({ subtype: "interrupt" }, {
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(onReceipt ? { onResponse: value => {
        ordered = events.then(() => onReceipt(value));
        void ordered.catch(() => {});
      } } : {})
    });
    if (ordered) await ordered;
    return receipt;
  }

  /** Settles every control request the CLI sent. */
  function whenRequestsIdle() {
    return Promise.all([...incoming.values()].map(pending => pending.done));
  }

  /** Writes one user message, optionally delivered at once with targeted Send now. */
  async function send(message, { messageId = randomUUID(), sessionId = "", sendNow = false } = {}) {
    // Older CLIs treat this control as a plain Stop, cancelling background
    // workers. Require the native capability before writing either frame.
    if (sendNow && !supportsSendNow) throw Object.assign(
      claudeProtocolError("This Claude version does not support targeted Send now.", { messageCode: "assistant.claude.sendNowUnsupported" }), { delivery: "not-sent" }
    );
    await write({ type: "user", uuid: messageId, session_id: sessionId,
      parent_tool_use_id: null, message: { role: "user", content: message } });
    if (sendNow) await request({ subtype: "interrupt", send_now: true, message_uuid: messageId });
  }

  /** Closes the connection; pending requests fail. */
  function close() {
    closed = true;
    fail(claudeProtocolError("Claude connection was closed.", { messageCode: "assistant.claude.connectionWasClosed" }));
  }

  return Object.freeze({
    completion,
    supportsSendNow: sendNowSupported,
    initialize,
    interrupt,
    request,
    whenRequestsIdle,
    send,
    close
  });
}

export { CLAUDE_JSON_MAX_FRAME_BYTES, createClaudeJsonClient, readClaudeJsonFrames };
