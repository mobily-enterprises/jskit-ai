/**
 * Transient provider output. Applications own scope, admission and final persistence.
 * @param {{ clock?: () => Date }} [options]
 */
export function createConversationStreams({ clock = () => new Date() } = {}) {
  const streams = new Map();
  let revision = 0;

  function read(scope) {
    const stream = streams.get(scope);
    return {
      revision,
      messages: stream ? [...stream.messages.values()].map((message) => ({ ...message,
        ...(message.metadata ? { metadata: structuredClone(message.metadata) } : {}) })) : []
    };
  }

  function update(scope, { turnId, messageId, role = "assistant", text, delta, at, origin, nativeIdentity, outputId, authorship, metadata,
    withdrawn } = {}) {
    if (!turnId || !messageId || !["assistant", "commentary"].includes(role)) return null;
    let stream = streams.get(scope);
    if (!stream || stream.turnId !== turnId) {
      stream = { turnId, messages: new Map(), completed: new Set(), authorship: new Map() };
      streams.set(scope, stream);
    }
    if (stream.completed.has(messageId)) return null;
    const previous = stream.messages.get(messageId);
    const captured = stream.authorship.get(messageId);
    if (authorship?.messageId && (!previous || captured?.messageId === authorship.messageId)) {
      stream.authorship.set(messageId, captured?.turnId ? captured : { ...authorship });
    }
    const capturedMetadata = previous?.metadata || (metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? structuredClone(metadata) : null);
    const next = {
      messageId,
      ...(capturedMetadata ? { metadata: capturedMetadata } : {}),
      ...((previous?.outputId || outputId) ? { outputId: previous?.outputId || outputId } : {}),
      // The answer a check sent back, which this message replaced (the API engine's redo).
      ...((previous?.withdrawn || withdrawn) ? { withdrawn: previous?.withdrawn || withdrawn } : {}),
      // Native grouping is private even when its authored origin is known.
      // Ordinary runtime output already carries the exact authored row identity.
      ...(["user", "application"].includes(origin || previous?.origin)
        ? { ...(!nativeIdentity ? { turnId } : {}), origin: origin || previous.origin } : {}),
      ...(stream.authorship.get(messageId)?.origin === "application" && stream.authorship.get(messageId)?.completedEnvelope === true
        ? { completedEnvelope: true } : {}),
      role: previous?.role || role,
      at: previous?.at || at || clock().toISOString(),
      text: typeof delta === "string" ? (previous?.text || "") + delta : (text ?? previous?.text ?? ""),
      status: "inProgress"
    };
    if (previous?.text === next.text && previous.role === next.role && previous.outputId === next.outputId &&
        previous.completedEnvelope === next.completedEnvelope && previous.metadata === next.metadata && previous.withdrawn === next.withdrawn) return null;
    stream.messages.set(messageId, next);
    revision += 1;
    return read(scope);
  }

  function complete(scope, messageId, { text, role, authorship } = {}) {
    const stream = streams.get(scope);
    if (!stream) return read(scope);
    const message = stream.messages.get(messageId);
    const captured = stream.authorship.get(messageId);
    const completedAuthorship = captured?.messageId === authorship?.messageId && captured?.origin === authorship?.origin && !captured?.turnId
      ? { ...captured, ...(authorship?.turnId ? { turnId: authorship.turnId } : {}) } : captured;
    stream.completed.add(messageId);
    stream.messages.delete(messageId);
    stream.authorship.delete(messageId);
    revision += 1;
    const snapshot = read(scope);
    // Only the exact native completed-text path supplies a completion carrier.
    // Cleanup, duplicate notifications and ordinary reads cannot replay it.
    if (message && typeof text === "string" && completedAuthorship?.turnId && ["user", "application"].includes(completedAuthorship.origin)) {
      snapshot.completedMessages = [{ ...message, turnId: completedAuthorship.turnId, origin: completedAuthorship.origin,
        ...(completedAuthorship.origin === "application" && completedAuthorship.completedEnvelope === true ? { completedEnvelope: true } : {}),
        ...(["assistant", "commentary", "thinking"].includes(role) ? { role } : {}), text, status: "complete" }];
    }
    return snapshot;
  }

  function clear(scope) {
    streams.delete(scope);
    revision += 1;
    return read(scope);
  }

  return Object.freeze({

    read,

    update,

    complete,

    clear

  });
}
