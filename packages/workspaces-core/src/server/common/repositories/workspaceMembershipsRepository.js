import { isLostDuplicateInsertRace, normalizeDbRecordId, toIsoString } from "@jskit-ai/database-runtime/shared";
import { normalizeLowerText, normalizeRecordId, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { OWNER_ROLE_ID } from "../../../shared/roles.js";

// A bulk read's users per query, so its "in" list stays well inside every database's limits.
const USER_IDS_PER_QUERY = 1000;
// A member summary's reads: the membership with its user and the invitation it was accepted through.
const MEMBER_SUMMARY_INCLUDES = Object.freeze(["user", "acceptedInvite"]);

function normalizeMembershipRecord(payload) {
  if (!payload) {
    return null;
  }

  return {
    id: normalizeDbRecordId(payload.id, { fallback: null }),
    workspaceId: normalizeDbRecordId(payload?.workspace?.id || payload?.workspaceId, { fallback: null }),
    userId: normalizeDbRecordId(payload?.user?.id || payload?.userId, { fallback: null }),
    roleSid: normalizeLowerText(payload.roleSid || "member") || "member",
    status: normalizeLowerText(payload.status || "active") || "active",
    acceptedInviteId: normalizeDbRecordId(payload?.acceptedInvite?.id || payload?.acceptedInviteId, { fallback: null }),
    createdAt: payload.createdAt ? toIsoString(payload.createdAt) : null,
    updatedAt: payload.updatedAt ? toIsoString(payload.updatedAt) : null
  };
}

function normalizeMemberSummaryRow(row) {
  if (!row) {
    return null;
  }

  const email = normalizeLowerText(row.email);
  const invitedEmail = normalizeLowerText(row.invited_email);
  return {
    userId: normalizeDbRecordId(row.user_id, { fallback: "" }),
    roleSid: normalizeLowerText(row.role_sid || "member") || "member",
    status: normalizeLowerText(row.status || "active") || "active",
    displayName: normalizeText(row.display_name),
    email,
    // The address of the invitation the member last joined through, when it is not their account's email.
    invitedEmail: invitedEmail === email ? "" : invitedEmail
  };
}

// A membership read with its user and the invitation it was accepted through included, as a member summary.
function memberSummaryFromMembership(row) {
  if (!row) {
    return null;
  }

  return normalizeMemberSummaryRow({
    user_id: row.user?.id,
    role_sid: row.roleSid,
    status: row.status,
    display_name: row.user?.displayName,
    email: row.user?.email,
    invited_email: row.acceptedInvite?.email
  });
}

/**
 * The `workspaces.memberships` capability: the workspace memberships table's
 * records. Every method takes the caller's options last and joins their transaction.
 * @param {{ workspaceMemberships: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }} dependencies
 *   The workspace_memberships table's handle.
 */
function createRepository({ workspaceMemberships }) {
  async function queryMemberships(filters, options, { include = [] } = {}) {
    return workspaceMemberships.queryAll({ filters, ...(include.length > 0 ? { include } : {}) }, options);
  }

  // A new membership, or nothing when a standalone insert lost to another one (the caller reads the winner).
  async function createMembership(attributes, options) {
    const createdAt = new Date().toISOString();
    try {
      await workspaceMemberships.create({ ...attributes, createdAt, updatedAt: createdAt }, { ...options, returning: "none" });
    } catch (error) {
      if (!isLostDuplicateInsertRace(error, options)) {
        throw error;
      }
    }
  }

  async function patchMembership(id, changes, options) {
    await workspaceMemberships.patch(id, { ...changes, updatedAt: new Date().toISOString() }, { ...options, returning: "none" });
  }

  async function findByWorkspaceIdAndUserId(workspaceId, userId, options = {}) {
    const normalizedWorkspaceId = normalizeRecordId(workspaceId, { fallback: null });
    const normalizedUserId = normalizeRecordId(userId, { fallback: null });
    if (!normalizedWorkspaceId || !normalizedUserId) {
      return null;
    }

    const rows = await queryMemberships({ workspace: normalizedWorkspaceId, user: normalizedUserId }, options);
    return normalizeMembershipRecord(rows[0] || null);
  }

  /**
   * The membership as findByWorkspaceIdAndUserId reads it, locked until the caller's transaction ends, or null. Another
   * change of the same membership that locks it first waits, and then reads what this one left. The workspace and the
   * user are the table's unique key, so the lock takes its one row with `limit: 1`: one statement, as lock(id) is.
   * @param {unknown} workspaceId
   * @param {unknown} userId
   * @param {import("@jskit-ai/resource-runtime/server/types").ResourceCallOptions} options The caller's transaction.
   */
  async function lockByWorkspaceIdAndUserId(workspaceId, userId, options) {
    const normalizedWorkspaceId = normalizeRecordId(workspaceId, { fallback: null });
    const normalizedUserId = normalizeRecordId(userId, { fallback: null });
    if (!normalizedWorkspaceId || !normalizedUserId) {
      return null;
    }

    const filters = { workspace: normalizedWorkspaceId, user: normalizedUserId };
    const [row] = await workspaceMemberships.lockWhere(filters, { ...options, limit: 1 });
    return normalizeMembershipRecord(row || null);
  }

  async function ensureOwnerMembership(workspaceId, userId, options = {}) {
    const normalizedWorkspaceId = normalizeRecordId(workspaceId, { fallback: null });
    const normalizedUserId = normalizeRecordId(userId, { fallback: null });
    if (!normalizedWorkspaceId || !normalizedUserId) {
      throw new TypeError("workspaceMembershipsRepository.ensureOwnerMembership requires workspaceId and userId.");
    }

    const existing = await findByWorkspaceIdAndUserId(normalizedWorkspaceId, normalizedUserId, options);
    if (existing) {
      if (existing.roleSid !== OWNER_ROLE_ID || existing.status !== "active") {
        await patchMembership(existing.id, { roleSid: OWNER_ROLE_ID, status: "active" }, options);
      }
      return findByWorkspaceIdAndUserId(normalizedWorkspaceId, normalizedUserId, options);
    }

    await createMembership(
      { roleSid: OWNER_ROLE_ID, status: "active", workspaceId: normalizedWorkspaceId, userId: normalizedUserId },
      options
    );
    return findByWorkspaceIdAndUserId(normalizedWorkspaceId, normalizedUserId, options);
  }

  async function upsertMembership(workspaceId, userId, patch, options = {}) {
    const normalizedWorkspaceId = normalizeRecordId(workspaceId, { fallback: null });
    const normalizedUserId = normalizeRecordId(userId, { fallback: null });
    if (!normalizedWorkspaceId || !normalizedUserId) {
      throw new TypeError("workspaceMembershipsRepository.upsertMembership requires workspaceId and userId.");
    }

    const existing = await findByWorkspaceIdAndUserId(normalizedWorkspaceId, normalizedUserId, options);
    const roleSid = normalizeLowerText(patch?.roleSid ?? existing?.roleSid) || "member";
    const status = normalizeLowerText(patch?.status ?? existing?.status) || "active";
    // The invitation an acceptance makes the membership through, which replaces the one it was accepted through before.
    const acceptedInvite = patch?.acceptedInviteId === undefined
      ? {}
      : { acceptedInviteId: normalizeRecordId(patch.acceptedInviteId, { fallback: null }) };

    if (!existing) {
      await createMembership(
        { roleSid, status, ...acceptedInvite, workspaceId: normalizedWorkspaceId, userId: normalizedUserId },
        options
      );
      return findByWorkspaceIdAndUserId(normalizedWorkspaceId, normalizedUserId, options);
    }

    await patchMembership(existing.id, { roleSid, status, ...acceptedInvite }, options);
    return findByWorkspaceIdAndUserId(normalizedWorkspaceId, normalizedUserId, options);
  }

  /**
   * Makes the user an active member of the workspace with the role (`member`
   * when none is given), adding the membership or reactivating it.
   * @param {{ workspaceId: unknown, userId: unknown, roleSid?: string }} member
   * @param {object} [options]
   */
  async function addMember({ workspaceId, userId, roleSid = "member" }, options = {}) {
    return upsertMembership(workspaceId, userId, { roleSid, status: "active" }, options);
  }

  /**
   * The ids of the workspace's active members, in one read without their profiles. It reads every active membership,
   * so its cost grows with the workspace: a screen lists members a page at a time (workspaceMemberPagesRepository).
   * @param {unknown} workspaceId
   * @param {object} [options]
   * @returns {Promise<string[]>}
   */
  async function activeMemberIds(workspaceId, options = {}) {
    const normalizedWorkspaceId = normalizeRecordId(workspaceId, { fallback: null });
    if (!normalizedWorkspaceId) {
      return [];
    }

    const rows = await queryMemberships({ workspace: normalizedWorkspaceId, status: "active" }, options);
    return rows
      .map((row) => normalizeDbRecordId(row.userId, { fallback: null }))
      .filter(Boolean);
  }

  // The member summaries of a workspace's memberships the filters select, by display name, with their users in the same read.
  async function listWorkspaceMembers(workspaceId, filters, options) {
    const normalizedWorkspaceId = normalizeRecordId(workspaceId, { fallback: null });
    if (!normalizedWorkspaceId) {
      return [];
    }

    const rows = await queryMemberships({ workspace: normalizedWorkspaceId, ...filters }, options, { include: MEMBER_SUMMARY_INCLUDES });
    const members = rows.map(memberSummaryFromMembership).filter(Boolean);

    members.sort((left, right) => String(left.displayName || "").localeCompare(String(right.displayName || "")));
    return members;
  }

  async function listActiveByWorkspaceId(workspaceId, options = {}) {
    return listWorkspaceMembers(workspaceId, { status: "active" }, options);
  }

  /**
   * Every member of a workspace whatever their membership's status, such as
   * one just removed ("revoked"), as listActiveByWorkspaceId lists the active
   * ones; each summary carries its status.
   * @param {unknown} workspaceId
   * @param {object} [options]
   */
  async function listByWorkspaceId(workspaceId, options = {}) {
    return listWorkspaceMembers(workspaceId, {}, options);
  }

  // One active member's summary, as listActiveByWorkspaceId lists it, or null. Its cost does not grow
  // with the workspace's members.
  async function findActiveByWorkspaceIdAndUserId(workspaceId, userId, options = {}) {
    const normalizedWorkspaceId = normalizeRecordId(workspaceId, { fallback: null });
    const normalizedUserId = normalizeRecordId(userId, { fallback: null });
    if (!normalizedWorkspaceId || !normalizedUserId) {
      return null;
    }

    const rows = await queryMemberships(
      {
        workspace: normalizedWorkspaceId,
        user: normalizedUserId,
        status: "active"
      },
      options,
      { include: MEMBER_SUMMARY_INCLUDES }
    );

    return memberSummaryFromMembership(rows[0] || null);
  }

  async function listActiveWorkspaceIdsByUserId(userId, options = {}) {
    const normalizedUserId = normalizeRecordId(userId, { fallback: null });
    if (!normalizedUserId) {
      return [];
    }

    const rows = await queryMemberships({ user: normalizedUserId, status: "active" }, options);
    return rows
      .map((row) => normalizeDbRecordId(row.workspaceId, { fallback: null }))
      .filter(Boolean);
  }

  // Whether the user is an active member of any workspace, in one read of at most one membership.
  async function hasActiveMembership(userId, options = {}) {
    const normalizedUserId = normalizeRecordId(userId, { fallback: null });
    if (!normalizedUserId) {
      return false;
    }

    const { records } = await workspaceMemberships.query(
      { filters: { user: normalizedUserId, status: "active" }, fields: ["status"], page: { size: 1 } },
      options
    );
    return records.length > 0;
  }

  /**
   * Each user's active workspace ids, as listActiveWorkspaceIdsByUserId lists them, in one
   * query per 1,000 users: its cost does not grow with the users asked about.
   * @param {Iterable<string | number>} userIds
   * @param {object} [options]
   * @returns {Promise<Map<string, string[]>>} Every asked user, with no workspaces when they have none.
   */
  async function listActiveWorkspaceIdsByUserIds(userIds, options = {}) {
    return activeWorkspaceIdsByUserIds(userIds, [{}], options);
  }

  /**
   * Which of the workspaces each user is an active member of: listActiveWorkspaceIdsByUserIds narrowed to
   * `workspaceIds`, so it reads only those workspaces' memberships of the users, in one query per 1,000 users however
   * many workspaces it names. No workspace needs no query.
   * @param {Iterable<string | number>} userIds
   * @param {Iterable<string | number>} workspaceIds
   * @param {object} [options]
   * @returns {Promise<Map<string, string[]>>} Every asked user, with no workspaces when they are a member of none of them.
   */
  async function listActiveWorkspaceIdsByUserIdsAmong(userIds, workspaceIds, options = {}) {
    const normalizedWorkspaceIds = new Set();
    for (const workspaceId of workspaceIds) {
      const normalizedWorkspaceId = normalizeRecordId(workspaceId, { fallback: null });
      if (normalizedWorkspaceId) normalizedWorkspaceIds.add(normalizedWorkspaceId);
    }
    return activeWorkspaceIdsByUserIds(
      userIds,
      normalizedWorkspaceIds.size > 0 ? [{ workspaces: [...normalizedWorkspaceIds] }] : [],
      options
    );
  }

  // Each user's active workspace ids, reading the users' active memberships 1,000 users at a time under each of the
  // filters in turn.
  async function activeWorkspaceIdsByUserIds(userIds, filtersList, options) {
    const workspaceIdsByUserId = new Map();
    for (const userId of userIds) {
      const normalizedUserId = normalizeRecordId(userId, { fallback: null });
      if (normalizedUserId) workspaceIdsByUserId.set(normalizedUserId, []);
    }

    const normalizedUserIds = [...workspaceIdsByUserId.keys()];
    for (const filters of filtersList) {
      for (let start = 0; start < normalizedUserIds.length; start += USER_IDS_PER_QUERY) {
        const rows = await queryMemberships(
          {
            ...filters,
            users: normalizedUserIds.slice(start, start + USER_IDS_PER_QUERY),
            status: "active"
          },
          options
        );
        for (const row of rows) {
          const userId = normalizeDbRecordId(row.userId, { fallback: null });
          const workspaceId = normalizeDbRecordId(row.workspaceId, { fallback: null });
          if (workspaceId) workspaceIdsByUserId.get(userId)?.push(workspaceId);
        }
      }
    }
    return workspaceIdsByUserId;
  }

  return Object.freeze({
    withTransaction: workspaceMemberships.withTransaction,
    // The memberships as a join source for another owner's report, which reads them in its own statement: the
    // handle's joinSource, the scoped memberships under `alias` matching `filters` (such as `{ workspace, status:
    // "active" }`).
    joinSource: workspaceMemberships.joinSource,
    findByWorkspaceIdAndUserId,
    lockByWorkspaceIdAndUserId,
    ensureOwnerMembership,
    upsertMembership,
    addMember,
    activeMemberIds,
    listActiveByWorkspaceId,
    listByWorkspaceId,
    findActiveByWorkspaceIdAndUserId,
    listActiveWorkspaceIdsByUserId,
    listActiveWorkspaceIdsByUserIds,
    listActiveWorkspaceIdsByUserIdsAmong,
    hasActiveMembership
  });
}

export { createRepository, normalizeMembershipRecord, normalizeMemberSummaryRow };
