import { withoutExecutionLog } from "@jskit-ai/kernel/server/actions";
import { resolveActorId } from "@jskit-ai/kernel/server/actions/actionContributorHelpers";
import { AppError, resolveApiErrorStatus } from "@jskit-ai/kernel/server/runtime/errors";
import { requireAuth } from "@jskit-ai/kernel/server/runtime";
import { normalizeSurfaceId } from "@jskit-ai/kernel/shared/surface/registry";
import { normalizePositiveInteger, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { errorFieldErrors, validateSchemaPayload } from "@jskit-ai/kernel/shared/validators";
import { cutLongTextFields } from "./longTextFields.js";
import { readFailureFrom, readFailureResult } from "./readFailures.js";
import { resolveWorkspaceSlug } from "./resolveWorkspaceSlug.js";
import { AUTOMATION_CHANNEL, normalizePermissionSpec, resolveActionToolEntries } from "./serviceToolEntries.js";
import { RESULT_READ_ACTION_ID, RESULT_READ_TOOL, createToolResultParts } from "./toolResultParts.js";

const DEFAULT_MAX_DIRECT_TOOLS = 32;
// How many always-available actions are listed beside discovery (after the unsaved ones, which discovery never finds),
// and the most a surface may ask for. The others stay reachable through discovery.
const DEFAULT_MAX_ALWAYS_AVAILABLE_TOOLS = 8;
const MAX_ALWAYS_AVAILABLE_TOOLS_CEILING = 100;
// Why a tool set leaves out an unsaved action.
const UNSAVED_REFUSALS = Object.freeze({
  notOffered: "This assistant does not keep unsaved tool calls out of what it saves, so it is not offered here.",
  discoveryOnly: "Only the discovery tools are offered here, and an unsaved action is never discoverable."
});
const DEFAULT_DISCOVERY_PAGE_SIZE = 10;
const MAX_DISCOVERY_PAGE_SIZE = 20;
const DEFAULT_MAX_TOOL_ARGUMENT_BYTES = 32 * 1024;
const DEFAULT_MAX_TOOL_RESULT_BYTES = 48 * 1024;
const DISCOVERY_TOOL_NAMES = Object.freeze({
  search: "assistant_action_search",
  contract: "assistant_action_contract",
  execute: "assistant_action_execute"
});
// How a part of a result too long to come whole tells the model to read on, with each mode's tools.
const READ_ON = Object.freeze({
  direct: `call ${RESULT_READ_TOOL.name} with { resultId, offset }`,
  discovery: `call ${DISCOVERY_TOOL_NAMES.execute} with { actionId: "${RESULT_READ_ACTION_ID}", input: { resultId, offset } }`
});

const OPEN_OBJECT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: true
});

const ACTION_SEARCH_PARAMETERS = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    query: {
      type: "string",
      maxLength: 200,
      description: "Optional literal words or action-id fragments; every word must match. Use short resource or operation terms such as list. Omit query to browse all available actions."
    },
    cursor: {
      type: "string",
      maxLength: 1000,
      description: "Opaque cursor returned by the previous search page."
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: MAX_DISCOVERY_PAGE_SIZE,
      description: "Maximum compact matches to return."
    }
  }
});

const ACTION_SEARCH_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["items", "nextCursor", "total"],
  properties: {
    items: {
      type: "array",
      maxItems: MAX_DISCOVERY_PAGE_SIZE,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["actionId", "version", "kind", "description", "input"],
        properties: {
          actionId: { type: "string" },
          version: { type: "integer", minimum: 1 },
          kind: { type: "string" },
          description: { type: "string" },
          input: { type: "string" }
        }
      }
    },
    nextCursor: {
      anyOf: [{ type: "string" }, { type: "null" }]
    },
    total: { type: "integer", minimum: 0 }
  }
});

const ACTION_CONTRACT_PARAMETERS = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["actionId"],
  properties: {
    actionId: { type: "string", minLength: 1, maxLength: 300 },
    version: { type: "integer", minimum: 1 }
  }
});

const ACTION_CONTRACT_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["actionId", "version", "kind", "description", "inputSchema", "outputSchema"],
  properties: {
    actionId: { type: "string" },
    version: { type: "integer", minimum: 1 },
    kind: { type: "string" },
    description: { type: "string" },
    inputSchema: OPEN_OBJECT_SCHEMA,
    outputSchema: OPEN_OBJECT_SCHEMA
  }
});

const ACTION_EXECUTE_PARAMETERS = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["actionId", "input"],
  properties: {
    actionId: { type: "string", minLength: 1, maxLength: 300 },
    version: { type: "integer", minimum: 1 },
    input: OPEN_OBJECT_SCHEMA
  }
});

const ACTION_EXECUTE_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["actionId", "version", "result"],
  properties: {
    actionId: { type: "string" },
    version: { type: "integer", minimum: 1 },
    result: {}
  }
});

const DISCOVERY_TOOL_DESCRIPTORS = Object.freeze([
  Object.freeze({
    name: DISCOVERY_TOOL_NAMES.search,
    description: "Discover application actions available to the current user and surface, including list, search, and query operations for multiple records. Search before claiming a capability is unavailable. If terminology does not match, use broader terms or omit query to browse. Returns compact paged matches, each with its input in one line (field: type, required ones marked); follow nextCursor when more discovery is needed.",
    parameters: ACTION_SEARCH_PARAMETERS,
    outputSchema: ACTION_SEARCH_OUTPUT_SCHEMA
  }),
  Object.freeze({
    name: DISCOVERY_TOOL_NAMES.contract,
    description: "Load the exact input and output contract for one available action, when its search result's input line does not say enough.",
    parameters: ACTION_CONTRACT_PARAMETERS,
    outputSchema: ACTION_CONTRACT_OUTPUT_SCHEMA
  }),
  Object.freeze({
    name: DISCOVERY_TOOL_NAMES.execute,
    description: "Execute one available action with its input. The action result is returned in result. Input the action refuses comes back with its validation errors and the action's exact contract.",
    parameters: ACTION_EXECUTE_PARAMETERS,
    outputSchema: ACTION_EXECUTE_OUTPUT_SCHEMA
  })
]);

// Empty arguments mean "no input"; anything else must be one JSON object, so a
// truncated or malformed call fails instead of running the action with {}.
function parseToolPayload(argumentsText) {
  const source = String(argumentsText || "").trim();
  if (!source) {
    return {};
  }

  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw createToolError(400, "assistant_tool_arguments_invalid", "Tool arguments must be a JSON object.");
  }
  return parsed;
}

function normalizeNonNegativeInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function createToolError(status, code, message) {
  return new AppError(status, message, { code });
}

function ensureToolArgumentsSize(argumentsText, maxBytes) {
  const source = String(argumentsText || "");
  if (Buffer.byteLength(source, "utf8") > maxBytes) {
    throw createToolError(
      413,
      "assistant_tool_arguments_too_large",
      "Tool arguments exceed the assistant size limit. Narrow the request and try again."
    );
  }
}

function normalizeDiscoveryQuery(value) {
  return normalizeText(value).toLowerCase().slice(0, 200);
}

function encodeDiscoveryCursor(offset, query) {
  return Buffer.from(JSON.stringify({ v: 1, offset, query }), "utf8").toString("base64url");
}

function decodeDiscoveryCursor(value, query) {
  const normalizedCursor = normalizeText(value);
  if (!normalizedCursor) {
    return 0;
  }

  try {
    const parsed = JSON.parse(Buffer.from(normalizedCursor, "base64url").toString("utf8"));
    if (
      parsed?.v !== 1 ||
      normalizeDiscoveryQuery(parsed?.query) !== query ||
      !Number.isInteger(parsed?.offset) ||
      parsed.offset < 0
    ) {
      throw new Error("invalid cursor");
    }
    return parsed.offset;
  } catch {
    throw createToolError(400, "assistant_action_cursor_invalid", "Action search cursor is invalid for this query.");
  }
}

function truncateDescription(value, maxLength = 240) {
  const description = normalizeText(value);
  if (description.length <= maxLength) {
    return description;
  }
  return `${description.slice(0, Math.max(1, maxLength - 1))}…`;
}

// A refusal's message, followed by its field errors when it is a validation error: the field errors the HTTP
// layer shows a person, whether the action's input check or the action itself refused.
function resolveValidationFailureMessage(error) {
  const baseMessage = normalizeText(error?.message, { fallback: "Validation failed." });
  const fieldErrors = errorFieldErrors(error)?.fieldErrors;
  if (!fieldErrors) {
    return baseMessage;
  }

  const details = Object.entries(fieldErrors)
    .map(([field, message]) => [normalizeText(field), truncateDescription(message, 300)])
    .filter(([field, message]) => field && message)
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(0, 8)
    .map(([field, message]) => `${field}: ${message}`);
  return details.length > 0 ? `${baseMessage} ${details.join(" ")}` : baseMessage;
}

function isJsonRestApiError(error) {
  return /^RestApi/u.test(String(error?.name || "")) || /^REST_API_/u.test(String(error?.code || ""));
}

// The refusal whose message a failed tool call may give the model, which relays it to people: the failure itself, or
// the error the application raised with its own status inside json-rest-api's wrapper. json-rest-api's own errors
// (its RestApi* classes and REST_API_* codes), and an error that copies one's message (a sparse-fieldset refusal
// mapped to a 400), speak developer English naming internal resource types and record ids, so they have none: the
// model gets their status and "Tool call failed.". So does a database error json-rest-api wraps, which has no status.
function applicationRefusal(error) {
  const seen = new Set();
  for (let current = error; current && typeof current === "object" && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (isJsonRestApiError(current)) {
      continue;
    }
    const copiesJsonRestApi = isJsonRestApiError(current.cause) && current.message === current.cause.message;
    const status = Number(current.status || current.statusCode);
    return !copiesJsonRestApi && (current === error || (status >= 400 && status < 500)) ? current : null;
  }
  return null;
}

function canInvokeMethod(permission, context) {
  const permissionSpec = normalizePermissionSpec(permission);

  try {
    requireAuth(
      {
        context
      },
      permissionSpec
    );
    return true;
  } catch {
    return false;
  }
}

function stripWorkspaceSlugFromSchema(schema, context = {}) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return schema;
  }

  const workspaceSlug = resolveWorkspaceSlug(context);
  if (!workspaceSlug) {
    return schema;
  }

  if (schema.type !== "object" || !schema.properties || typeof schema.properties !== "object") {
    return schema;
  }

  if (!Object.hasOwn(schema.properties, "workspaceSlug")) {
    return schema;
  }

  const properties = { ...schema.properties };
  delete properties.workspaceSlug;

  const requiredSource = Array.isArray(schema.required) ? schema.required : [];
  const required = requiredSource.filter((entry) => entry !== "workspaceSlug");

  return {
    ...schema,
    properties,
    ...(Array.isArray(schema.required) ? { required } : {})
  };
}

/**
 * The always-available actions that take a surface's `count` slots: those marked priority first, then the others, each
 * by id, so the same actions in the same order whatever order they were registered in.
 * @param {readonly { descriptor: { actionId: string, alwaysAvailable?: boolean, priority?: boolean } }[]} entries
 * @param {number} count
 */
function slotted(entries, count) {
  const byId = (left, right) => left.descriptor.actionId.localeCompare(right.descriptor.actionId);
  const asking = entries.filter((entry) => entry.descriptor.alwaysAvailable === true);
  return [...asking.filter((entry) => entry.descriptor.priority === true).sort(byId),
    ...asking.filter((entry) => entry.descriptor.priority !== true).sort(byId)].slice(0, count);
}

/** A field's type as the action declares it (json-rest-schema's castType, else the schema's), "or null" when it may be. */
function summarizeFieldType(property = {}) {
  const types = [property.type, ...(Array.isArray(property.anyOf) ? property.anyOf.map((branch) => branch?.type) : [])]
    .flat().filter(Boolean);
  const declared = property["x-json-rest-schema"]?.castType;
  const named = declared ? [declared] : [...new Set(types.filter((type) => type !== "null"))];
  const type = named.length ? named.join(" or ") : "any";
  return types.includes("null") ? `${type} or null` : type;
}

/** An action's input in one line: each top-level field with its type, the required ones marked. */
function summarizeInput(inputSchema) {
  const properties = inputSchema?.properties && typeof inputSchema.properties === "object" ? inputSchema.properties : {};
  const required = new Set(Array.isArray(inputSchema?.required) ? inputSchema.required : []);
  const fields = Object.entries(properties).map(([name, property]) =>
    `${name}: ${summarizeFieldType(property)}${required.has(name) ? " (required)" : ""}`);
  return truncateDescription(fields.length ? fields.join(", ") : "no input");
}

function canUseToolOnSurface(entry = {}, context = {}) {
  const toolSurfaces = Array.isArray(entry.surfaces) ? entry.surfaces : [];
  if (toolSurfaces.length < 1) {
    return true;
  }

  // readable-check: allow no-optional-after-default - input validation: a caller may pass a null context
  const contextSurfaceId = normalizeSurfaceId(context?.surface);
  if (!contextSurfaceId) {
    return true;
  }

  return toolSurfaces.includes("*") || toolSurfaces.includes(contextSurfaceId);
}

// A tool call whose caller does not watch its failures.
function reportNoToolFailure() {}

// Whose kept results a call may read on in: the signed-in person, on one surface and in one workspace. A call
// without a person keeps none.
function resultOwner(context) {
  const actorId = resolveActorId(context);
  return actorId ? JSON.stringify([actorId, normalizeSurfaceId(context.surface), resolveWorkspaceSlug(context)]) : null;
}

/**
 * The assistant tools an application's actions offer one caller: direct tools, or discovery
 * tools when there are too many, each checked against permission, surface and policy.
 * @param {{ listDefinitions(): object[], execute(request: object): Promise<unknown> }} actions The application's action runtime.
 * @param {object} [options]
 * @param {(request: { actionId: string, kind: string, context: object }) => boolean} [options.isActionAvailable]
 * @param {string[] | string} [options.barredActionIds]
 * @param {string[] | string} [options.skipActionPrefixes]
 * @param {number} [options.maxDirectTools]
 * @param {number} [options.maxAlwaysAvailableTools] The actions offered directly beside discovery (8).
 * @param {number} [options.discoveryPageSize]
 * @param {number} [options.maxToolArgumentBytes]
 * @param {number} [options.maxToolResultBytes]
 * @param {number} [options.maxToolCalls] A turn's application tool calls with these tools; without it, the runtime's.
 * @param {{ error: (fields: object, message: string) => void }} [options.logger] Logs each tool call's server fault (a
 *   5xx), with its tool, action and error: the model is told only that the call failed. Without it, nothing is logged.
 */
function createServiceToolCatalog(
  actions,
  {
    isActionAvailable,
    barredActionIds = [],
    skipActionPrefixes = [],
    maxDirectTools: rawMaxDirectTools = DEFAULT_MAX_DIRECT_TOOLS,
    maxAlwaysAvailableTools = DEFAULT_MAX_ALWAYS_AVAILABLE_TOOLS,
    discoveryPageSize: rawDiscoveryPageSize = DEFAULT_DISCOVERY_PAGE_SIZE,
    maxToolArgumentBytes: rawMaxToolArgumentBytes = DEFAULT_MAX_TOOL_ARGUMENT_BYTES,
    maxToolResultBytes: rawMaxToolResultBytes = DEFAULT_MAX_TOOL_RESULT_BYTES,
    maxToolCalls: rawMaxToolCalls,
    includeActionsWithoutOutput = false,
    logger = null
  } = {}
) {
  // readable-check: allow method-probe - input validation: the application passes its action runtime
  if (!actions || typeof actions.listDefinitions !== "function" || typeof actions.execute !== "function") {
    throw new TypeError("createServiceToolCatalog requires runtime.actions.");
  }
  // readable-check: allow method-probe - input validation: an optional action policy must be a function
  if (isActionAvailable !== undefined && typeof isActionAvailable !== "function") {
    throw new TypeError("isActionAvailable must be a synchronous action policy.");
  }

  const normalizedSkipPrefixes = (Array.isArray(skipActionPrefixes) ? skipActionPrefixes : [skipActionPrefixes])
    .map((entry) => normalizeText(entry).toLowerCase())
    .filter(Boolean);
  const maxDirectTools = normalizeNonNegativeInteger(rawMaxDirectTools, DEFAULT_MAX_DIRECT_TOOLS);
  if (!Number.isSafeInteger(maxAlwaysAvailableTools) || maxAlwaysAvailableTools < 1 ||
    maxAlwaysAvailableTools > MAX_ALWAYS_AVAILABLE_TOOLS_CEILING) {
    throw new TypeError(`maxAlwaysAvailableTools must be a whole number from 1 to ${MAX_ALWAYS_AVAILABLE_TOOLS_CEILING}.`);
  }
  const discoveryPageSize = Math.min(
    MAX_DISCOVERY_PAGE_SIZE,
    normalizePositiveInteger(rawDiscoveryPageSize, { fallback: DEFAULT_DISCOVERY_PAGE_SIZE })
  );
  const maxToolArgumentBytes = normalizePositiveInteger(rawMaxToolArgumentBytes, { fallback: DEFAULT_MAX_TOOL_ARGUMENT_BYTES });
  const maxToolResultBytes = normalizePositiveInteger(rawMaxToolResultBytes, { fallback: DEFAULT_MAX_TOOL_RESULT_BYTES });
  const maxToolCalls = normalizePositiveInteger(rawMaxToolCalls, { fallback: 0 });
  // Every tool set carries these, so the calls made with one surface's set keep that surface's limits.
  const limits = Object.freeze({ maxToolArgumentBytes, maxToolResultBytes, ...(maxToolCalls ? { maxToolCalls } : {}) });
  // A result over maxToolResultBytes comes as its first part, kept here for the model to read on.
  const resultParts = createToolResultParts({ maxResultBytes: maxToolResultBytes });
  const toolSetStates = new WeakMap();
  // The contract an action's input refusal comes back with.
  const refusalContracts = new WeakMap();
  // The failures a query action's own execution threw (see executeActionEntry).
  const queryFailures = new WeakSet();
  let methodEntries = null;

  function resolveOrCreateMethodEntries() {
    if (methodEntries) {
      return methodEntries;
    }

    methodEntries = resolveActionToolEntries(actions, {
      barredActionIds,
      skipActionPrefixes: normalizedSkipPrefixes,
      includeActionsWithoutOutput: includeActionsWithoutOutput === true
    });
    return methodEntries;
  }

  function actionAvailable(entry, context) {
    if (!canUseToolOnSurface(entry, context) || !canInvokeMethod(entry.permission, context)) return false;
    if (!isActionAvailable) return true;
    const allowed = isActionAvailable({ actionId: entry.descriptor.actionId, kind: entry.kind, context });
    if (typeof allowed !== "boolean") throw new TypeError("isActionAvailable must return a boolean.");
    return allowed;
  }

  function resolveAuthorizedEntries(context = {}) {
    const entries = [];
    for (const entry of resolveOrCreateMethodEntries()) {
      if (!actionAvailable(entry, context)) {
        continue;
      }

      entries.push(Object.freeze({
        ...entry,
        descriptor: Object.freeze({
          ...entry.descriptor,
          parameters: stripWorkspaceSlugFromSchema(entry.descriptor.parameters, context)
        })
      }));
    }

    return Object.freeze(entries.sort((left, right) => left.descriptor.actionId.localeCompare(right.descriptor.actionId)));
  }

  /**
   * The tools one caller offers its model. An unsaved action is offered only when the caller keeps
   * its calls in the live turn (`offerUnsaved`), and only as a direct tool: through discovery its id,
   * input and result would ride in the discovery calls, which are saved. Otherwise the tool set lists
   * it in `withheld`, with the reason: `unsavedRefusal`, the caller's own, or the catalogue's. A caller
   * whose model cannot call the tool that reads on in a cut result (`offerResultReader: false`) gets its
   * results cut with nothing kept to read on in.
   * @param {object} [context]
   * @param {{ discoveryOnly?: boolean, offerUnsaved?: boolean, unsavedRefusal?: string, offerResultReader?: boolean }} [options]
   */
  function resolveToolSet(context = {}, { discoveryOnly = false, offerUnsaved = false, unsavedRefusal = "", offerResultReader = true } = {}) {
    if (typeof offerUnsaved !== "boolean") throw new TypeError("offerUnsaved must be a boolean.");
    if (typeof offerResultReader !== "boolean") throw new TypeError("offerResultReader must be a boolean.");
    const authorizedEntries = resolveAuthorizedEntries(context);
    // Discovery searches, describes and runs only the actions whose calls may be saved.
    const actionEntries = authorizedEntries.filter((entry) => entry.descriptor.unsaved !== true);
    const unsavedEntries = offerUnsaved && !discoveryOnly
      ? authorizedEntries.filter((entry) => entry.descriptor.unsaved === true) : [];
    // The mode follows what this caller could be offered, so a withheld action never tips it into discovery.
    const useDiscovery = discoveryOnly || actionEntries.length + unsavedEntries.length > maxDirectTools;
    // Beside discovery, every unsaved action, which discovery never finds, then the always-available ones the slots
    // hold: the priority ones first, each group by id, so the tool list is the same from one reply to the next.
    const directBesideDiscovery = useDiscovery && !discoveryOnly
      ? [...unsavedEntries, ...slotted(actionEntries, Math.max(0, maxAlwaysAvailableTools - unsavedEntries.length))]
          .filter((entry) => !Object.values(DISCOVERY_TOOL_NAMES).includes(entry.descriptor.name))
      : [];
    const directEntries = useDiscovery
      ? directBesideDiscovery
      : authorizedEntries.filter((entry) => entry.descriptor.unsaved !== true || offerUnsaved);
    const directEntrySet = new Set(directEntries);
    const refusal = !offerUnsaved ? normalizeText(unsavedRefusal) || UNSAVED_REFUSALS.notOffered : UNSAVED_REFUSALS.discoveryOnly;
    const withheld = authorizedEntries
      .filter((entry) => entry.descriptor.unsaved === true && !directEntrySet.has(entry))
      .map((entry) => Object.freeze({ name: entry.descriptor.name, actionId: entry.descriptor.actionId, reason: refusal }));
    const actionTools = useDiscovery
      ? [
          ...DISCOVERY_TOOL_DESCRIPTORS,
          ...directBesideDiscovery.map((entry) => entry.descriptor)
        ]
      : directEntries.map((entry) => entry.descriptor);
    // Any tool's result may be too long to come whole, so direct tools come with the tool that reads on in one.
    // Discovery reads on through its execute tool, so a native thread's fixed discovery tools stay as they are.
    const tools = actionTools.length && !useDiscovery && offerResultReader ? [...actionTools, RESULT_READ_TOOL] : actionTools;
    const byName = new Map();
    for (const descriptor of tools) {
      byName.set(descriptor.name, descriptor);
    }

    const toolSet = Object.freeze({
      tools: Object.freeze(tools),
      byName,
      withheld: Object.freeze(withheld),
      limits
    });
    const actionEntriesById = new Map();
    const directEntriesByToolName = new Map();
    for (const entry of actionEntries) {
      actionEntriesById.set(entry.descriptor.actionId.toLowerCase(), entry);
    }
    for (const entry of directEntries) {
      directEntriesByToolName.set(entry.descriptor.name, entry);
    }
    toolSetStates.set(toolSet, {
      mode: useDiscovery ? "discovery" : "direct",
      offerResultReader,
      actionEntries,
      actionEntriesById,
      directEntriesByToolName
    });
    return toolSet;
  }

  function toOpenAiToolSchema(tool) {
    return {
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      }
    };
  }

  function requireActionEntry(state, payload = {}) {
    const actionId = normalizeText(payload.actionId);
    const entry = actionId ? state.actionEntriesById.get(actionId.toLowerCase()) : null;
    const requestedVersion = payload.version == null ? null : Number(payload.version);
    if (
      !entry ||
      (requestedVersion != null && requestedVersion !== Number(entry.descriptor.actionVersion))
    ) {
      throw createToolError(404, "assistant_action_unknown", "Action is not available.");
    }
    return entry;
  }

  function searchActionEntries(state, payload = {}) {
    const query = normalizeDiscoveryQuery(payload.query);
    const terms = query.split(/\s+/u).filter(Boolean);
    const matches = terms.length < 1
      ? state.actionEntries
      : state.actionEntries.filter((entry) => {
          const searchable = [
            entry.descriptor.actionId,
            entry.kind,
            entry.descriptor.description
          ].join(" ").toLowerCase();
          return terms.every((term) => searchable.includes(term));
        });
    const offset = decodeDiscoveryCursor(payload.cursor, query);
    const requestedLimit = normalizePositiveInteger(payload.limit, { fallback: discoveryPageSize });
    const limit = Math.min(MAX_DISCOVERY_PAGE_SIZE, requestedLimit);
    const page = matches.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      items: page.map((entry) => ({
        actionId: entry.descriptor.actionId,
        version: entry.descriptor.actionVersion,
        kind: entry.kind,
        description: truncateDescription(entry.descriptor.description),
        input: summarizeInput(entry.descriptor.parameters)
      })),
      nextCursor: nextOffset < matches.length ? encodeDiscoveryCursor(nextOffset, query) : null,
      total: matches.length
    };
  }

  function contractOf(entry) {
    return {
      actionId: entry.descriptor.actionId,
      version: entry.descriptor.actionVersion,
      kind: entry.kind,
      description: entry.descriptor.description,
      inputSchema: entry.descriptor.parameters,
      outputSchema: entry.descriptor.outputSchema
    };
  }

  function resolveActionContract(state, payload = {}) {
    return contractOf(requireActionEntry(state, payload));
  }

  function createActionInput(entry, value, context = {}) {
    const actionInput = value && typeof value === "object" && !Array.isArray(value) ? { ...value } : {};
    const trustedWorkspaceSlug = resolveWorkspaceSlug(context);
    if (trustedWorkspaceSlug && entry.acceptsWorkspaceSlug) {
      actionInput.workspaceSlug = trustedWorkspaceSlug;
    }
    return actionInput;
  }

  async function executeActionEntry(entry, input = {}, context = {}) {
    if (!actionAvailable(entry, context)) throw createToolError(404, "assistant_action_unknown", "Action is not available.");
    const actionInput = createActionInput(entry, input, context);
    const automationContext = {
      ...context,
      channel: AUTOMATION_CHANNEL
    };
    // An unsaved call leaves no line in the action execution log either.
    const executionContext = entry.descriptor.unsaved ? withoutExecutionLog(automationContext) : automationContext;
    let rawResult;
    try {
      rawResult = await actions.execute({
        actionId: entry.descriptor.actionId,
        version: entry.descriptor.actionVersion || null,
        input: actionInput,
        context: executionContext
      });
    } catch (error) {
      // A query changes nothing by its declared kind, so its own failure, whatever its status, is a known outcome.
      if (entry.kind === "query" && error !== null && typeof error === "object") queryFailures.add(error);
      throw error;
    }
    // A read changed nothing, so a result the catalogue cannot show is a read failure (see readFailureFrom).
    try { return await showActionResult(entry, rawResult, actionInput, executionContext); }
    catch (error) { throw entry.kind === "query" ? readFailureFrom(error) : error; }
  }

  // The action's result as the model reads it: its assistant transform's, checked against its output schema.
  async function showActionResult(entry, rawResult, actionInput, executionContext) {
    const transformedResult = entry.transformResult
      ? await entry.transformResult(rawResult, Object.freeze({
          actionId: entry.descriptor.actionId,
          version: entry.descriptor.actionVersion,
          input: Object.freeze({ ...actionInput }),
          context: executionContext
        }))
      : rawResult;

    // Only a remote client's catalogue offers an action without an output schema: it answers as it ran, as its route does.
    if (!entry.outputDefinition) return cutLongTextFields(transformedResult, entry.longText);
    let result;
    try {
      result = validateSchemaPayload(entry.outputDefinition, transformedResult, {
        phase: "output",
        context: `Assistant tool "${entry.descriptor.actionId}" output`
      });
    } catch {
      throw createToolError(500, "assistant_tool_output_invalid", "Assistant tool output validation failed.");
    }
    // Long text is cut in the result as the model reads it, after its check: its Rest fields are the catalogue's.
    return cutLongTextFields(result, entry.longText);
  }

  // An action runs on the input the model sends, which the action checks as it always does: no contract read is needed
  // first. Input it refuses comes back with the contract (refusalContracts), so the next call can be right.
  async function executeDiscoveredAction(state, payload = {}, context = {}) {
    const entry = requireActionEntry(state, payload);
    let result;
    try {
      result = await executeActionEntry(entry, payload.input, context);
    } catch (error) {
      if (error?.code === "ACTION_VALIDATION_FAILED") refusalContracts.set(error, contractOf(entry));
      throw error;
    }
    return {
      actionId: entry.descriptor.actionId,
      version: entry.descriptor.actionVersion,
      result
    };
  }

  // The status the HTTP layer answers with, so a refusal json-rest-api throws without one (REST_API_VALIDATION) is a
  // refusal here too, not an internal failure. Its message is the application's refusal only (applicationRefusal).
  function resolveToolFailure(error) {
    const status = resolveApiErrorStatus(error);
    const refusal = status < 500 ? applicationRefusal(error) : null;
    const contract = refusalContracts.get(error);
    return readFailureResult(error) ?? {
      ok: false,
      error: {
        code: String(error?.code || "assistant_tool_failed").trim() || "assistant_tool_failed",
        message: refusal ? resolveValidationFailureMessage(refusal) : "Tool call failed.",
        status,
        // A failed query changed nothing (createConversationTools then knows the call's outcome); a command's 5xx may have.
        ...(queryFailures.has(error) ? { changedNothing: true } : {}),
        ...(contract ? { contract } : {})
      }
    };
  }

  /**
   * The always-available actions of a surface that its slots cannot list beside discovery (counting its unsaved actions
   * first), by id: discovery still finds and runs them. The assistant runtime logs them when it starts; nothing refuses.
   * @param {string} surfaceId
   * @returns {string[]}
   */
  function discoveryOnlyActions(surfaceId) {
    const onSurface = resolveOrCreateMethodEntries().filter((entry) => canUseToolOnSurface(entry, { surface: surfaceId }));
    const unsaved = onSurface.filter((entry) => entry.descriptor.unsaved === true).length;
    const saved = onSurface.filter((entry) => entry.descriptor.unsaved !== true);
    const listed = new Set(slotted(saved, Math.max(0, maxAlwaysAvailableTools - unsaved)));
    return saved.filter((entry) => entry.descriptor.alwaysAvailable === true && !listed.has(entry))
      .map((entry) => entry.descriptor.actionId).sort();
  }

  async function executeToolCall({ toolName = "", argumentsText = "", context = {}, toolSet = null, onFailure = reportNoToolFailure } = {}) {
    const normalizedToolName = normalizeText(toolName);
    const suppliedState = toolSet && typeof toolSet === "object" ? toolSetStates.get(toolSet) : null;
    const resolvedToolSet = suppliedState ? toolSet : resolveToolSet(context);
    let state = suppliedState || toolSetStates.get(resolvedToolSet);
    const descriptor = normalizedToolName ? resolvedToolSet.byName.get(normalizedToolName) : null;

    if (!descriptor) {
      return {
        ok: false,
        error: {
          code: "assistant_tool_unknown",
          message: "Unknown tool."
        }
      };
    }

    let payload = {};
    try {
      ensureToolArgumentsSize(argumentsText, maxToolArgumentBytes);
      payload = parseToolPayload(argumentsText);
      const owner = resultOwner(context);
      const readOn = READ_ON[state.mode];
      const readsOnInDiscovery = state.mode === "discovery" && state.offerResultReader &&
        normalizedToolName === DISCOVERY_TOOL_NAMES.execute && normalizeText(payload.actionId).toLowerCase() === RESULT_READ_ACTION_ID;
      if (normalizedToolName === RESULT_READ_TOOL.name || readsOnInDiscovery) {
        // Reading on is the action's own read again, so it holds while that action is still the person's.
        const isReadable = (source) => !source || actionAvailable(source, context);
        return { ok: true, result: resultParts.read(readsOnInDiscovery ? payload.input : payload, { owner, isReadable, readOn }) };
      }
      // An unsaved action's result is not kept: reading on would save its parts in the read's own calls.
      const keepFor = (source) => owner !== null && state.offerResultReader && source?.descriptor.unsaved !== true;
      const fit = (result, source) => ({ ok: true, result: resultParts.fit(result, { owner, source, keep: keepFor(source), readOn }) });
      if (state.mode === "discovery") {
        const actionEntries = state.actionEntries.filter(entry => actionAvailable(entry, context));
        state = { ...state, actionEntries,
          actionEntriesById: new Map(actionEntries.map(entry => [entry.descriptor.actionId.toLowerCase(), entry])) };
        if (normalizedToolName === DISCOVERY_TOOL_NAMES.search) {
          return fit(searchActionEntries(state, payload), null);
        }
        if (normalizedToolName === DISCOVERY_TOOL_NAMES.contract) {
          return fit(resolveActionContract(state, payload), null);
        }
        if (normalizedToolName === DISCOVERY_TOOL_NAMES.execute) {
          return fit(await executeDiscoveredAction(state, payload, context), requireActionEntry(state, payload));
        }
      }

      const entry = state.directEntriesByToolName.get(normalizedToolName);
      if (!entry) {
        throw createToolError(404, "assistant_tool_unknown", "Unknown tool.");
      }
      return fit(await executeActionEntry(entry, payload, context), entry);
    } catch (error) {
      onFailure(error);
      const failure = resolveToolFailure(error);
      if (logger && failure.error?.status >= 500) {
        const actionId = normalizedToolName === DISCOVERY_TOOL_NAMES.execute
          ? normalizeText(payload.actionId)
          : descriptor.actionId;
        logger.error({ tool: normalizedToolName, actionId, code: failure.error.code, status: failure.error.status, err: error },
          "Assistant tool call failed");
      }
      return failure;
    }
  }

  return Object.freeze({
    limits,
    resolveToolSet,
    toOpenAiToolSchema,
    executeToolCall,
    discoveryOnlyActions
  });
}

export { createServiceToolCatalog, DEFAULT_MAX_TOOL_ARGUMENT_BYTES, DEFAULT_MAX_TOOL_RESULT_BYTES, DISCOVERY_TOOL_DESCRIPTORS };
