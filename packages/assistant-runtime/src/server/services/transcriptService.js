import { resolveActor } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { AppError, createValidationError, parsePositiveInteger } from "@jskit-ai/kernel/server/runtime";
import { normalizeSurfaceId } from "@jskit-ai/kernel/shared/surface/registry";
import { normalizeObject, normalizeRecordId, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeConversationStatus } from "@jskit-ai/assistant-core/shared";
import { DEFAULT_CONVERSATION_TITLE } from "../../shared/assistantRuntimeConfig.js";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 200;
const DEFAULT_MESSAGES_PAGE_SIZE = 200;
const MAX_MESSAGES_PAGE_SIZE = 500;
const MAX_CONVERSATION_TITLE_LENGTH = 80;

function resolveWorkspaceId(workspace, { required = false } = {}) {
  // readable-check: allow no-dual-shape - data: the workspace scope resolves the workspace from the action input or context, which may carry the record or its id
  const workspaceId = normalizeRecordId(workspace?.id || workspace, { fallback: null });
  if (!workspaceId && required) {
    throw new AppError(409, "Workspace selection required.", { code: "assistant.runtime.workspace.selectionRequired" });
  }

  return workspaceId;
}

function resolveActorUserId(user, { required = false } = {}) {
  const actorUserId = normalizeRecordId(user?.id, { fallback: null });
  if (!actorUserId && required) {
    throw new AppError(401, "Authentication required.", { code: "assistant.runtime.authenticationRequired" });
  }

  return actorUserId;
}

function normalizePagination(pagination = {}, { defaultPageSize = DEFAULT_PAGE_SIZE, maxPageSize = MAX_PAGE_SIZE } = {}) {
  const page = Math.max(1, parsePositiveInteger(pagination.page) || 1);
  const pageSize = Math.max(1, Math.min(maxPageSize, parsePositiveInteger(pagination.pageSize) || defaultPageSize));

  return {
    page,
    pageSize
  };
}

function normalizeCursorPagination(query = {}, { defaultLimit = DEFAULT_PAGE_SIZE, maxLimit = MAX_PAGE_SIZE } = {}) {
  const cursor = normalizeRecordId(query.cursor, { fallback: null });
  const limit = Math.max(1, Math.min(maxLimit, parsePositiveInteger(query.limit) || defaultLimit));

  return {
    cursor,
    limit
  };
}

function deriveConversationTitleFromMessage(contentText) {
  const normalized = String(contentText == null ? "" : contentText).replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }

  return normalized.slice(0, MAX_CONVERSATION_TITLE_LENGTH).trim();
}

function isDefaultConversationTitle(value) {
  return normalizeText(value).toLowerCase() === DEFAULT_CONVERSATION_TITLE.toLowerCase();
}

function requireAssistantSurface(assistantSurface) {
  const targetSurfaceId = normalizeSurfaceId(assistantSurface?.targetSurfaceId);
  if (!targetSurfaceId) {
    throw new TypeError("assistant transcript service requires assistantSurface.targetSurfaceId.");
  }

  return Object.freeze({
    targetSurfaceId,
    runtimeSurfaceRequiresWorkspace: assistantSurface?.runtimeSurfaceRequiresWorkspace === true,
    sharedConversations: assistantSurface?.sharedConversations === true
  });
}

/** @typedef {import("../types.js").ConversationsRepository} ConversationsRepository */
/** @typedef {import("../types.js").MessagesRepository} MessagesRepository */

/**
 * The conversations a user sees on an assistant surface and their messages, in the
 * package's own tables: their own, or on a surface that shares them every one of the workspace's.
 * @param {object} dependencies
 * @param {ConversationsRepository} dependencies.conversationsRepository
 * @param {MessagesRepository} dependencies.messagesRepository
 */
function createTranscriptService({ conversationsRepository, messagesRepository }) {
  function resolveExpectedWorkspaceId(assistantSurface, workspace) {
    const resolvedAssistantSurface = requireAssistantSurface(assistantSurface);
    return resolveWorkspaceId(workspace, {
      required: resolvedAssistantSurface.runtimeSurfaceRequiresWorkspace === true
    });
  }

  async function createConversationForTurn(assistantSurface, workspace, user, options = {}) {
    const resolvedAssistantSurface = requireAssistantSurface(assistantSurface);
    const workspaceId = resolveExpectedWorkspaceId(resolvedAssistantSurface, workspace);
    const actorUserId = resolveActorUserId(user, {
      required: true
    });
    const source = normalizeObject(options);
    const conversationId = normalizeRecordId(source.conversationId, { fallback: null });

    if (conversationId) {
      const existing = await conversationsRepository.findByIdForActorScope(conversationId, {
        workspaceId,
        actorUserId,
        surfaceId: resolvedAssistantSurface.targetSurfaceId,
        shared: resolvedAssistantSurface.sharedConversations
      });
      if (!existing) {
        throw new AppError(404, "Conversation not found.", { code: "assistant.runtime.conversation.notFound" });
      }

      if (existing.status !== "active") {
        const reopened = await conversationsRepository.updateById(existing.id, {
          status: "active",
          endedAt: null
        });

        return {
          conversation: reopened,
          created: false
        };
      }

      return {
        conversation: existing,
        created: false
      };
    }

    const createdConversation = await conversationsRepository.create({
      workspaceId,
      createdByUserId: actorUserId,
      title: normalizeText(source.title) || DEFAULT_CONVERSATION_TITLE,
      status: "active",
      provider: normalizeText(source.provider),
      model: normalizeText(source.model),
      surfaceId: normalizeSurfaceId(source.surfaceId) || resolvedAssistantSurface.targetSurfaceId,
      metadata: {
        firstMessageId: normalizeText(source.messageId)
      }
    });

    return {
      conversation: createdConversation,
      created: true
    };
  }

  async function completeConversation(assistantSurface, conversationId, payload = {}, options = {}) {
    const resolvedAssistantSurface = requireAssistantSurface(assistantSurface);
    const normalizedConversationId = normalizeRecordId(conversationId, { fallback: null });
    if (!normalizedConversationId) {
      throw new TypeError("completeConversation requires conversationId.");
    }

    const source = normalizeObject(payload);
    const context = normalizeObject(options.context);
    const actorUserId = resolveActorUserId(resolveActor(context), {
      required: true
    });
    const workspaceId = resolveExpectedWorkspaceId(resolvedAssistantSurface, options.workspace || context.workspace);
    return conversationsRepository.transaction(async txOptions => {
      const existing = await conversationsRepository.findByIdForActorScope(normalizedConversationId, {
        workspaceId,
        actorUserId,
        surfaceId: resolvedAssistantSurface.targetSurfaceId,
        shared: resolvedAssistantSurface.sharedConversations
      }, { ...txOptions, forUpdate: true });
      if (!existing) {
        throw new AppError(404, "Conversation not found.", { code: "assistant.runtime.conversation.notFound" });
      }

      return conversationsRepository.updateById(normalizedConversationId, {
        status: normalizeConversationStatus(source.status, {
          fallback: "completed"
        }),
        endedAt: source.endedAt || new Date(),
        metadata: {
          ...normalizeObject(existing.metadata),
          ...normalizeObject(source.metadata)
        }
      }, txOptions);
    });
  }

  /**
   * The conversation as its actor sees it on the surface and workspace (their own, or any of a shared workspace's),
   * or null for any other.
   */
  async function findConversationForUser(assistantSurface, workspace, user, conversationId) {
    const resolvedAssistantSurface = requireAssistantSurface(assistantSurface);
    return conversationsRepository.findByIdForActorScope(conversationId, {
      workspaceId: resolveExpectedWorkspaceId(resolvedAssistantSurface, workspace),
      actorUserId: resolveActorUserId(user, { required: true }),
      surfaceId: resolvedAssistantSurface.targetSurfaceId,
      shared: resolvedAssistantSurface.sharedConversations
    });
  }

  async function listConversationsForUser(assistantSurface, workspace, user, query = {}) {
    const resolvedAssistantSurface = requireAssistantSurface(assistantSurface);
    const workspaceId = resolveExpectedWorkspaceId(resolvedAssistantSurface, workspace);
    const actorUserId = resolveActorUserId(user, {
      required: true
    });
    const pagination = normalizeCursorPagination(query, {
      defaultLimit: DEFAULT_PAGE_SIZE,
      maxLimit: MAX_PAGE_SIZE
    });

    const status = normalizeConversationStatus(query.status, {
      fallback: ""
    });
    const filters = {
      ...(status ? { status } : {})
    };

    return conversationsRepository.listForActorScope({
      workspaceId,
      actorUserId,
      surfaceId: resolvedAssistantSurface.targetSurfaceId,
      shared: resolvedAssistantSurface.sharedConversations,
      pagination: {
        cursor: pagination.cursor,
        limit: pagination.limit
      },
      filters
    });
  }

  async function getConversationMessagesForUser(assistantSurface, workspace, user, conversationId, query = {}) {
    const resolvedAssistantSurface = requireAssistantSurface(assistantSurface);
    const workspaceId = resolveExpectedWorkspaceId(resolvedAssistantSurface, workspace);
    const actorUserId = resolveActorUserId(user, {
      required: true
    });
    const normalizedConversationId = normalizeRecordId(conversationId, { fallback: null });
    if (!normalizedConversationId) {
      throw createValidationError({
        conversationId: { code: "assistant.runtime.conversation.idInvalid", message: "conversationId must be a valid record id." }
      });
    }

    const conversation = await conversationsRepository.findByIdForActorScope(
      normalizedConversationId,
      {
        workspaceId,
        actorUserId,
        surfaceId: resolvedAssistantSurface.targetSurfaceId,
        shared: resolvedAssistantSurface.sharedConversations
      }
    );
    if (!conversation) {
      throw new AppError(404, "Conversation not found.", { code: "assistant.runtime.conversation.notFound" });
    }

    const pagination = normalizePagination(query, {
      defaultPageSize: DEFAULT_MESSAGES_PAGE_SIZE,
      maxPageSize: MAX_MESSAGES_PAGE_SIZE
    });
    const total = await messagesRepository.countByConversationScope(
      normalizedConversationId,
      {
        workspaceId
      }
    );
    const totalPages = Math.max(1, Math.ceil(total / pagination.pageSize));
    const page = Math.min(pagination.page, totalPages);
    const entries = await messagesRepository.listByConversationScope(
      normalizedConversationId,
      {
        workspaceId
      },
      {
        page,
        pageSize: pagination.pageSize
      }
    );

    return {
      conversation,
      entries,
      page,
      pageSize: pagination.pageSize,
      total,
      totalPages
    };
  }

  return Object.freeze({
    createConversationForTurn,
    completeConversation,
    findConversationForUser,
    listConversationsForUser,
    getConversationMessagesForUser
  });
}

export { createTranscriptService, deriveConversationTitleFromMessage, isDefaultConversationTitle };
