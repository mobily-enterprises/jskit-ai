// A test double of the turn leases repository for lifecycle tests on one server; the database repository holds them
// across servers (chatTurnsAcrossServers.test.js).
export function createMemoryTurnLeases() {
  const leases = new Map();
  const FREE = { holderToken: null, messageSid: null, turnRequestId: null, expiresAt: 0, beat: 0, stopSeq: 0, stopJson: null,
    interruptToken: null, interruptJson: null };
  return {
    async read(conversationId) {
      const lease = leases.get(String(conversationId));
      return lease ? { ...lease } : null;
    },
    async ensure(conversationId) {
      if (!leases.has(String(conversationId))) leases.set(String(conversationId), { ...FREE });
      return { ...leases.get(String(conversationId)) };
    },
    async change(conversationId, expected, changes) {
      const lease = leases.get(String(conversationId));
      if (!lease || Object.entries(expected).some(([field, value]) => lease[field] !== value)) return false;
      Object.assign(lease, changes);
      return true;
    }
  };
}
