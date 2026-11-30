import { AppError, hideDatabaseError } from "@jskit-ai/kernel/server/runtime";
import { composeSchemaDefinitions } from "@jskit-ai/kernel/shared/validators";
import { createJsonApiResourceRouteContract } from "@jskit-ai/http-runtime/shared/validators/jsonApiRouteTransport";
import {
  ASSISTANT_CONVERSATIONS_TRANSPORT,
  ASSISTANT_CONVERSATION_MESSAGES_TRANSPORT,
  assistantConversationListItemOutputValidator,
  assistantContract,
  resolveAssistantApiBasePath
} from "@jskit-ai/assistant-core/shared";
import {
  endNdjson,
  mapStreamError,
  setNdjsonHeaders,
  writeNdjson
} from "@jskit-ai/assistant-core/server";
import { actionIds } from "./actionIds.js";
import {
  assistantConversationIdInputValidator,
  assistantConversationGoalBodyValidator,
  assistantConversationMessageIdInputValidator,
  assistantConversationReadQueryValidator,
  conversationConfigureBodyValidator,
  conversationSelectBodyValidator,
  conversationReplaceBodyValidator,
  conversationSendBodyValidator,
  assistantSurfaceRouteParamsValidator
} from "./inputSchemas.js";
import { registerSettingsRoutes } from "./registerSettingsRoutes.js";
import { errorMessageFields, errorStatus, exposedAppErrorDetails } from "./support/assistantErrors.js";
import { ASSISTANT_STREAM_WRITER_METHODS } from "./support/assistantStreamWriter.js";
import { requireWorkspaceAssistantRouteParams, resolveRouteRequestState } from "./support/assistantRouteContext.js";

// A proxy closes a response that sends nothing for its idle timeout (60 s at an AWS load balancer and nginx, 100 s at
// Cloudflare), and a tool or the model can work longer than that without a word. An open chat stream sends an empty
// line this often, which every NDJSON reader skips.
const STREAM_HEARTBEAT_INTERVAL_MS = 15_000;

function sendPreStreamErrorResponse(reply, error) {
  const statusCode = errorStatus(error);
  const safeStatusCode = Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599 ? statusCode : 500;

  // The kernel API error payload, so clients read one shape before and after streaming.
  if (error instanceof AppError) {
    const appErrorCode = String(error?.code || "app_error").trim() || "app_error";
    const payload = {
      error: error.message,
      code: appErrorCode,
      ...errorMessageFields(error, { expose: appErrorCode !== "ACTION_PERMISSION_DENIED" })
    };

    const details = exposedAppErrorDetails(error);
    if (details) {
      payload.details = details;
      if (details.fieldErrors) {
        payload.fieldErrors = details.fieldErrors;
      }
    }

    if (error.headers && typeof error.headers === "object") {
      Object.entries(error.headers).forEach(([name, value]) => {
        reply.header(name, value);
      });
    }

    reply.code(safeStatusCode).send(payload);
    return;
  }

  const exposed = safeStatusCode < 500;
  reply.code(safeStatusCode).send({
    error: exposed ? String(error?.message || "Request failed.") : "Internal server error.",
    code: String(error?.code || "").trim() || (exposed ? "request_failed" : "internal_server_error"),
    ...errorMessageFields(exposed ? error : null)
  });
}

function buildChatStreamActionInput(routeInput = {}, requestBody = {}) {
  const actionInput = {
    ...routeInput,
    messageId: requestBody.messageId,
    input: requestBody.input
  };

  for (const key of ["conversationId", "clientContext", "pageContext"]) {
    if (Object.prototype.hasOwnProperty.call(requestBody, key)) {
      actionInput[key] = requestBody[key];
    }
  }

  return actionInput;
}

function resolveAssistantConversationMessagesRecordId(record) {
  const conversationId = String(record?.conversation?.id || "").trim();
  if (!conversationId) {
    throw new Error("Assistant conversation messages JSON:API response requires conversation.id.");
  }

  return conversationId;
}

function registerRuntimeRoutes(
  router,
  resolveCurrentAppConfig,
  { requiresWorkspace = false, workspaceScopeSupport = null } = {}
) {
  const routeBase = resolveAssistantApiBasePath({
    requiresWorkspace
  });
  const visibility = requiresWorkspace ? "workspace" : "public";
  const surfaceRouteBase = `${routeBase}/:surfaceId`;
  const params = requiresWorkspace === true
    ? requireWorkspaceAssistantRouteParams(workspaceScopeSupport)
    : assistantSurfaceRouteParamsValidator;
  const conversationParams = composeSchemaDefinitions([params, assistantConversationIdInputValidator], {
    mode: "patch",
    context: requiresWorkspace === true
      ? "assistant-runtime workspace conversation cancel route params"
      : "assistant-runtime conversation cancel route params"
  });
  const conversationMessagesParams = composeSchemaDefinitions(
    [params, assistantContract.operations.conversationMessagesList.params],
    {
      mode: "patch",
      context: requiresWorkspace === true
        ? "assistant-runtime workspace conversation messages route params"
        : "assistant-runtime conversation messages route params"
    }
  );

  router.register(
    "POST",
    `${surfaceRouteBase}/chat/stream`,
    {
      auth: "required",
      visibility,
      params,
      meta: {
        tags: ["assistant"],
        summary: "Stream assistant response."
      },
      body: assistantContract.operations.chatStream.body
    },
    async function assistantChatStreamRoute(request, reply) {
      const routeState = resolveRouteRequestState(request, {
        resolveCurrentAppConfig,
        kind: "runtime",
        requiresWorkspace,
        workspaceScopeSupport
      });
      const abortController = new AbortController();
      const requestBody = request?.input?.body && typeof request.input.body === "object" ? request.input.body : {};
      // A browser that leaves before the turn's end stops it. The response tells: the request's own close has
      // already fired once Fastify read its body, so it never reported a browser that left.
      const closeListener = () => {
        if (!reply.raw.writableFinished) abortController.abort();
      };

      let streamStarted = false;
      // The stream's heartbeat, from its first event until the route ends it.
      let heartbeat;

      function ensureStreamStarted() {
        if (streamStarted) {
          return;
        }

        setNdjsonHeaders(reply);
        reply.code(200);
        reply.hijack();
        // readable-check: allow method-probe - platform object: a Fastify reply's raw response may lack flushHeaders()
        if (typeof reply.raw.flushHeaders === "function") {
          reply.raw.flushHeaders();
        }
        streamStarted = true;
        heartbeat = setInterval(() => reply.raw.write("\n"), STREAM_HEARTBEAT_INTERVAL_MS);
      }

      function sendStreamEvent(payload = {}) {
        ensureStreamStarted();
        writeNdjson(reply, payload);
      }
      const streamWriter = Object.freeze(
        Object.fromEntries(ASSISTANT_STREAM_WRITER_METHODS.map(name => [name, sendStreamEvent]))
      );

      try {
        reply.raw.on("close", closeListener);

        await request.executeAction({
          actionId: actionIds.chatStream,
          surface: routeState.hostSurfaceId,
          input: buildChatStreamActionInput(routeState.actionInput, requestBody),
          deps: {
            streamWriter,
            abortSignal: abortController.signal
          }
        });

        if (streamStarted) {
          endNdjson(reply);
          return;
        }

        reply.code(204).send();
      } catch (thrown) {
        // A database error is answered by its stand-in (a generic 409 or 500), and its detail goes to the log.
        const error = hideDatabaseError(thrown);
        if (error !== thrown) request.log.error({ err: thrown }, "Assistant chat stream failed on a database error.");
        if (!streamStarted) {
          sendPreStreamErrorResponse(reply, error);
          return;
        }

        const streamError = mapStreamError(error);
        writeNdjson(reply, {
          type: "error",
          ...streamError
        });
        writeNdjson(reply, {
          type: "done",
          status: "failed"
        });
        endNdjson(reply);
      } finally {
        clearInterval(heartbeat);
        reply.raw.off("close", closeListener);
      }
    }
  );

  router.register("POST", `${surfaceRouteBase}/conversations/:conversationId/cancel`, {
    auth: "required",
    visibility,
    params: conversationParams,
    meta: { tags: ["assistant"], summary: "Stop the conversation's running assistant turn." }
  }, async function assistantChatCancelRoute(request, reply) {
    const routeState = resolveRouteRequestState(request, {
      resolveCurrentAppConfig,
      kind: "runtime",
      requiresWorkspace,
      workspaceScopeSupport
    });
    const response = await request.executeAction({
      actionId: actionIds.conversationCancel,
      surface: routeState.hostSurfaceId,
      input: { ...routeState.actionInput, conversationId: request.input.params.conversationId }
    });
    reply.code(200).send(response);
  });

  router.register(
    "GET",
    `${surfaceRouteBase}/conversations`,
    {
      auth: "required",
      visibility,
      params,
      meta: {
        tags: ["assistant"],
        summary: "List assistant conversations."
      },
      ...createJsonApiResourceRouteContract({
        ...ASSISTANT_CONVERSATIONS_TRANSPORT,
        query: assistantContract.operations.conversationsList.query,
        output: assistantConversationListItemOutputValidator,
        outputKind: "collection"
      })
    },
    async function assistantConversationsRoute(request, reply) {
      const routeState = resolveRouteRequestState(request, {
        resolveCurrentAppConfig,
        kind: "runtime",
        requiresWorkspace,
        workspaceScopeSupport
      });

      const response = await request.executeAction({
        actionId: actionIds.conversationsList,
        surface: routeState.hostSurfaceId,
        input: {
          ...routeState.actionInput,
          query: request.input.query
        }
      });

      reply.code(200).send(response);
    }
  );

  router.register(
    "GET",
    `${surfaceRouteBase}/conversations/:conversationId/messages`,
    {
      auth: "required",
      visibility,
      params: conversationMessagesParams,
      meta: {
        tags: ["assistant"],
        summary: "List assistant conversation messages."
      },
      ...createJsonApiResourceRouteContract({
        ...ASSISTANT_CONVERSATION_MESSAGES_TRANSPORT,
        query: assistantContract.operations.conversationMessagesList.query,
        output: assistantContract.operations.conversationMessagesList.output,
        outputKind: "record",
        getRecordId: resolveAssistantConversationMessagesRecordId
      })
    },
    async function assistantConversationMessagesRoute(request, reply) {
      const routeState = resolveRouteRequestState(request, {
        resolveCurrentAppConfig,
        kind: "runtime",
        requiresWorkspace,
        workspaceScopeSupport
      });

      const response = await request.executeAction({
        actionId: actionIds.conversationMessagesList,
        surface: routeState.hostSurfaceId,
        input: {
          ...routeState.actionInput,
          conversationId: request.input.params.conversationId,
          query: request.input.query
        }
      });

      reply.code(200).send(response);
    }
  );
}

function registerConversationRoutes(
  router,
  resolveCurrentAppConfig,
  { requiresWorkspace = false, workspaceScopeSupport = null, conversationDataSchema = null,
    conversationConfigurationSchema = null, conversationSelectionSchema = null, conversationReplacementSchema = null } = {}
) {
  const routeBase = `${resolveAssistantApiBasePath({ requiresWorkspace })}/:surfaceId/conversations/:conversationId`;
  const visibility = requiresWorkspace ? "workspace" : "public";
  const surfaceParams = requiresWorkspace
    ? requireWorkspaceAssistantRouteParams(workspaceScopeSupport)
    : assistantSurfaceRouteParamsValidator;
  const params = composeSchemaDefinitions([surfaceParams, assistantConversationIdInputValidator], {
    mode: "patch",
    context: "assistant-runtime conversation route params"
  });

  router.register("GET", routeBase, {
    auth: "required", visibility, params,
    query: assistantConversationReadQueryValidator,
    meta: { tags: ["assistant"], summary: "Read assistant conversation state." }
  }, async function assistantConversationReadRoute(request, reply) {
    const routeState = resolveRouteRequestState(request, {
      resolveCurrentAppConfig, requiresWorkspace, workspaceScopeSupport
    });
    const input = { ...routeState.actionInput, conversationId: request.input.params.conversationId };
    for (const key of ["beforeTurnId", "limit"]) {
      if (Object.hasOwn(request.input.query || {}, key)) input[key] = request.input.query[key];
    }
    const response = await request.executeAction({
      actionId: actionIds.conversationRead,
      surface: routeState.hostSurfaceId,
      input
    });
    reply.code(200).send(response);
  });

  router.register("POST", `${routeBase}/messages`, {
    auth: "required", visibility, params,
    body: conversationSendBodyValidator(conversationDataSchema),
    meta: { tags: ["assistant"], summary: "Send an assistant conversation message." }
  }, async function assistantConversationSendRoute(request, reply) {
    const routeState = resolveRouteRequestState(request, {
      resolveCurrentAppConfig, requiresWorkspace, workspaceScopeSupport
    });
    const body = request.input.body;
    const response = await request.executeAction({
      actionId: actionIds.conversationSend,
      surface: routeState.hostSurfaceId,
      input: {
        ...routeState.actionInput,
        conversationId: request.input.params.conversationId,
        messageId: body.messageId,
        text: body.text,
        ...(conversationDataSchema && Object.hasOwn(body, "data") ? { data: body.data } : {}),
        ...(Object.hasOwn(body, "attachmentIds") ? { attachmentIds: body.attachmentIds } : {}),
        ...(Object.hasOwn(body, "steer") ? { steer: body.steer } : {})
      }
    });
    reply.code(202).send(response);
  });

  router.register("POST", `${routeBase}/cancel`, {
    auth: "required", visibility, params,
    meta: { tags: ["assistant"], summary: "Cancel the active assistant conversation turn." }
  }, async function assistantConversationCancelRoute(request, reply) {
    const routeState = resolveRouteRequestState(request, {
      resolveCurrentAppConfig, requiresWorkspace, workspaceScopeSupport
    });
    const response = await request.executeAction({
      actionId: actionIds.conversationCancel,
      surface: routeState.hostSurfaceId,
      input: { ...routeState.actionInput, conversationId: request.input.params.conversationId }
    });
    reply.code(200).send(response);
  });

  router.register("POST", `${routeBase}/deliveries/:messageId/inspect`, {
    auth: "required", visibility,
    params: composeSchemaDefinitions([params, assistantConversationMessageIdInputValidator], {
      mode: "patch", context: "assistant-runtime conversation delivery inspection route params"
    }),
    meta: { tags: ["assistant"], summary: "Inspect assistant message delivery without resubmitting it." }
  }, async function assistantConversationInspectDeliveryRoute(request, reply) {
    const routeState = resolveRouteRequestState(request, {
      resolveCurrentAppConfig, requiresWorkspace, workspaceScopeSupport
    });
    const response = await request.executeAction({
      actionId: actionIds.conversationInspectDelivery,
      surface: routeState.hostSurfaceId,
      input: { ...routeState.actionInput, conversationId: request.input.params.conversationId,
        messageId: request.input.params.messageId }
    });
    reply.code(200).send(response);
  });

  router.register("POST", `${routeBase}/deliveries/:messageId/cancel`, {
    auth: "required", visibility,
    params: composeSchemaDefinitions([params, assistantConversationMessageIdInputValidator], {
      mode: "patch", context: "assistant-runtime conversation delivery cancel route params"
    }),
    meta: { tags: ["assistant"], summary: "Cancel one unsent or unconfirmed assistant message." }
  }, async function assistantConversationCancelDeliveryRoute(request, reply) {
    const routeState = resolveRouteRequestState(request, {
      resolveCurrentAppConfig, requiresWorkspace, workspaceScopeSupport
    });
    const response = await request.executeAction({
      actionId: actionIds.conversationCancelDelivery,
      surface: routeState.hostSurfaceId,
      input: { ...routeState.actionInput, conversationId: request.input.params.conversationId,
        messageId: request.input.params.messageId }
    });
    reply.code(200).send(response);
  });

  for (const method of ["GET", "POST"]) {
    router.register(method, `${routeBase}/goal`, {
      auth: "required", visibility, params,
      ...(method === "POST" ? { body: assistantConversationGoalBodyValidator } : {}),
      meta: { tags: ["assistant"], summary: method === "GET" ? "Read the current conversation goal." : "Update the conversation goal." }
    }, async function assistantConversationGoalRoute(request, reply) {
      const routeState = resolveRouteRequestState(request, {
        resolveCurrentAppConfig, requiresWorkspace, workspaceScopeSupport
      });
      const input = { ...routeState.actionInput, conversationId: request.input.params.conversationId };
      if (method === "POST") {
        for (const key of ["action", "expectedSegmentId", "expectedGoalId", "messageId", "objective", "tokenBudget", "attachmentIds"]) {
          if (Object.hasOwn(request.input.body, key)) input[key] = request.input.body[key];
        }
      }
      const response = await request.executeAction({
        actionId: method === "GET" ? actionIds.conversationGoalRead : actionIds.conversationGoalUpdate,
        surface: routeState.hostSurfaceId, input
      });
      reply.code(response === null ? 204 : 200).send(response);
    });
  }

  if (conversationConfigurationSchema) {
    router.register("PATCH", `${routeBase}/configuration`, {
      auth: "required", visibility, params,
      body: conversationConfigureBodyValidator(conversationConfigurationSchema),
      meta: { tags: ["assistant"], summary: "Apply the application's declared conversation settings." }
    }, async function assistantConversationConfigureRoute(request, reply) {
      const routeState = resolveRouteRequestState(request, {
        resolveCurrentAppConfig, requiresWorkspace, workspaceScopeSupport
      });
      const response = await request.executeAction({
        actionId: actionIds.conversationConfigure,
        surface: routeState.hostSurfaceId,
        input: { ...routeState.actionInput, conversationId: request.input.params.conversationId,
          configuration: request.input.body.configuration }
      });
      reply.code(200).send(response);
    });
  }

  if (conversationSelectionSchema) {
    router.register("POST", `${routeBase}/selection`, {
      auth: "required", visibility, params,
      body: conversationSelectBodyValidator(conversationSelectionSchema),
      meta: { tags: ["assistant"], summary: "Apply an authorized application conversation selection." }
    }, async function assistantConversationSelectRoute(request, reply) {
      const routeState = resolveRouteRequestState(request, {
        resolveCurrentAppConfig, requiresWorkspace, workspaceScopeSupport
      });
      const response = await request.executeAction({
        actionId: actionIds.conversationSelect,
        surface: routeState.hostSurfaceId,
        input: { ...routeState.actionInput, conversationId: request.input.params.conversationId,
          selection: request.input.body.selection }
      });
      reply.code(200).send(response);
    });
  }

  if (conversationReplacementSchema) {
    router.register("POST", `${routeBase}/replacement`, {
      auth: "required", visibility, params,
      body: conversationReplaceBodyValidator(conversationReplacementSchema),
      meta: { tags: ["assistant"], summary: "Apply an authorized application conversation replacement." }
    }, async function assistantConversationReplaceRoute(request, reply) {
      const routeState = resolveRouteRequestState(request, {
        resolveCurrentAppConfig, requiresWorkspace, workspaceScopeSupport
      });
      const response = await request.executeAction({
        actionId: actionIds.conversationReplace,
        surface: routeState.hostSurfaceId,
        input: { ...routeState.actionInput, conversationId: request.input.params.conversationId,
          replacement: request.input.body.replacement }
      });
      reply.code(200).send(response);
    });
  }
}

function registerRoutes(router, {
  config = {},
  workspaceScopeSupport = null,
  conversationRuntime = null,
  conversationAccess = null,
  conversationDataSchema = null,
  conversationConfigurationSchema = null,
  conversationSelectionSchema = null,
  conversationReplacementSchema = null,
  assistantConfigService = null
} = {}) {
  // readable-check: allow method-probe - input validation: an application hands over the router its routes register on
  if (!router || typeof router.register !== "function") {
    throw new Error("registerRoutes requires an HTTP router.");
  }
  // readable-check: allow method-probe - input validation: an application hands over its conversation runtime
  if (conversationRuntime && typeof conversationRuntime.open !== "function") {
    throw new TypeError("Assistant conversation routes require conversationRuntime.open().");
  }
  const resolveCurrentAppConfig = () => config;
  const registerAssistantRuntimeRoutes = conversationRuntime ? registerConversationRoutes : registerRuntimeRoutes;
  const runtimeRouter = conversationRuntime && conversationAccess ? conversationAccess.router : router;
  const includeSettings = !conversationRuntime || Boolean(assistantConfigService);

  if (includeSettings) registerSettingsRoutes(router, resolveCurrentAppConfig, {
    requiresWorkspace: false
  });
  registerAssistantRuntimeRoutes(runtimeRouter, resolveCurrentAppConfig, {
    requiresWorkspace: false,
    conversationDataSchema,
    conversationConfigurationSchema,
    conversationSelectionSchema,
    conversationReplacementSchema
  });

  if (workspaceScopeSupport) {
    if (includeSettings) registerSettingsRoutes(router, resolveCurrentAppConfig, {
      requiresWorkspace: true,
      workspaceScopeSupport
    });
    registerAssistantRuntimeRoutes(runtimeRouter, resolveCurrentAppConfig, {
      requiresWorkspace: true,
      workspaceScopeSupport,
      conversationDataSchema,
      conversationConfigurationSchema,
      conversationSelectionSchema,
      conversationReplacementSchema
    });
  }
}

export { registerRoutes };
