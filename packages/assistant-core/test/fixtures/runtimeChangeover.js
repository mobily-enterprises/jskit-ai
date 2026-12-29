// Reads of a saved version 4 runtime record, for the session tests that check what a conversation saved: its
// continuity is its changeover record, and its request keeps only the authored fields.

/** The saved current request as its engine left it: the authored request with its engine's pending attempt of it. */
export function savedRequest(runtime) {
  const pending = runtime.changeover.engines[runtime.engine]?.pending;
  return runtime.request && pending?.messageId === runtime.request.messageId ? { ...runtime.request, ...pending } : runtime.request;
}

/** The history versions the current engine has seen, from its changeover entry. */
export function savedSeen(runtime) {
  return runtime.changeover.engines[runtime.engine].seen;
}
