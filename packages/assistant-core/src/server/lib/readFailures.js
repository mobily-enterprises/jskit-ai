import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

// A read whose result the service tool catalogue could not show (its transform or its output check failed): the read
// ran and changed nothing, so the model is told that, and the call's outcome is known (changedNothing, which
// createConversationTools reads), where any other server failure may have changed something.
const READ_FAILED_MESSAGE = "The read failed and changed nothing.";
const readFailures = new WeakSet();

/**
 * The failure a read answers when the catalogue cannot show its result, with what failed as its cause and its code
 * (assistant_tool_output_invalid for a result its output schema refuses), or assistant_read_failed when it has none.
 * @param {unknown} cause
 */
function readFailureFrom(cause) {
  const code = String(cause?.code || "").trim() || "assistant_read_failed";
  const error = new AppError(500, READ_FAILED_MESSAGE, { code, cause });
  readFailures.add(error);
  return error;
}

/**
 * A read failure's tool result (see readFailureFrom), or null for any other error.
 * @param {unknown} error
 */
function readFailureResult(error) {
  return readFailures.has(error)
    ? { ok: false, error: { code: error.code, message: error.message, status: error.status, changedNothing: true } }
    : null;
}

export { readFailureFrom, readFailureResult };
