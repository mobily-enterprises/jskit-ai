import { normalizeSurfaceId } from "@jskit-ai/kernel/shared/surface/registry";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { resolveSchemaTransportSchemaDefinition } from "@jskit-ai/kernel/shared/validators";
import { longTextNote, normalizeLongTextDeclarations } from "./longTextFields.js";
import { RESULT_READ_TOOL } from "./toolResultParts.js";

// Which application actions become assistant tools: an action on the automation channel with
// input and output schemas, minus the barred and excluded ones, each under one unique tool name.
// A remote client's catalogue (`includeActionsWithoutOutput`) also takes the actions without an
// output schema, which answer as they ran, and leaves out streams, which it cannot follow.

const AUTOMATION_CHANNEL = "automation";
// What an unsaved tool's description adds for the model.
const UNSAVED_TOOL_NOTE = "Private: its call and result are kept only for this reply, so call it again when a later message needs them.";

function normalizeAssistantExtension(value, actionId = "") {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  // readable-check: allow method-probe - input validation: an action's assistant extension may bring its own result transform
  if (source.transformResult != null && typeof source.transformResult !== "function") {
    throw new TypeError(`Action "${actionId || "<unknown>"}" sets extensions.assistant.transformResult, which must be a function when provided.`);
  }

  return Object.freeze({
    description: normalizeText(source.description),
    exclude: normalizeText(source.exclude),
    alwaysAvailable: source.alwaysAvailable === true,
    // An always-available action listed ahead of the others when a surface's slots cannot list them all.
    priority: source.priority === true,
    // Its calls and results stay in the live turn: nothing saves, sends or logs them.
    unsaved: source.unsaved === true,
    // What a client that asks before changes reads: the action removes or overwrites what cannot be had back, or it
    // reaches people or systems outside the application (mail, a payment, another service).
    destructive: source.destructive === true,
    sendsOutside: source.sendsOutside === true,
    output: Object.hasOwn(source, "output") ? source.output : null,
    transformResult: source.transformResult ?? null
  });
}

function normalizeAssistantActionExtension(action = {}) {
  const source = action && typeof action === "object" && !Array.isArray(action) ? action : {};
  const actionId = normalizeText(source.id);

  if (Object.prototype.hasOwnProperty.call(source, "assistantTool")) {
    throw new Error(
      `Action definition \"${actionId || "<unknown>"}\" assistantTool is not supported. Use extensions.assistant instead.`
    );
  }

  const extensions = source.extensions && typeof source.extensions === "object" && !Array.isArray(source.extensions)
    ? source.extensions
    : {};
  return normalizeAssistantExtension(extensions.assistant, actionId);
}

function normalizeBarredEntry(value) {
  return normalizeText(value).toLowerCase();
}

function normalizeBarredActionSet(value) {
  const source = Array.isArray(value) ? value : [value];
  const exact = new Set();
  const prefixes = [];

  for (const entry of source) {
    const normalized = normalizeBarredEntry(entry);
    if (!normalized) {
      continue;
    }

    if (normalized.endsWith(".*")) {
      const prefix = normalized.slice(0, -1);
      if (prefix) {
        prefixes.push(prefix);
      }
      continue;
    }

    exact.add(normalized);
  }

  return Object.freeze({
    exact,
    prefixes: Object.freeze(prefixes)
  });
}

function isActionBarred(barredRules, actionId) {
  const normalizedActionId = normalizeText(actionId).toLowerCase();
  if (!normalizedActionId) {
    return true;
  }

  if (barredRules.exact.has(normalizedActionId)) {
    return true;
  }

  return barredRules.prefixes.some((prefix) => normalizedActionId.startsWith(prefix));
}

function sanitizeToolName(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");

  if (!normalized) {
    return "tool";
  }

  return normalized;
}

function resolveUniqueToolName(baseName, used) {
  const normalizedBase = sanitizeToolName(baseName) || "tool";
  let candidate = normalizedBase.slice(0, 64);
  let suffix = 1;

  while (used.has(candidate)) {
    const suffixText = `_${suffix}`;
    const baseBudget = Math.max(1, 64 - suffixText.length);
    candidate = `${normalizedBase.slice(0, baseBudget)}${suffixText}`;
    suffix += 1;
  }

  used.add(candidate);
  return candidate;
}

function normalizePermissionSpec(permission) {
  const source = permission && typeof permission === "object" && !Array.isArray(permission)
    ? permission
    : {};
  const requireMode = normalizeText(source.require || "none").toLowerCase();
  const permissions = Array.isArray(source.permissions) ? source.permissions : [];

  return Object.freeze({
    require: requireMode || "none",
    permissions,
    message: normalizeText(source.message),
    code: normalizeText(source.code)
  });
}

function hasAutomationChannel(action = {}) {
  const channels = Array.isArray(action.channels) ? action.channels : [];
  return channels.some((channel) => normalizeText(channel).toLowerCase() === AUTOMATION_CHANNEL);
}

function normalizeSurfaceList(value) {
  const source = Array.isArray(value) ? value : [value];
  const resolved = [];

  for (const entry of source) {
    const normalized = normalizeSurfaceId(entry);
    if (normalized) {
      resolved.push(normalized);
    }
  }

  return Object.freeze(resolved);
}

/**
 * The automation actions that can become tools, by action id.
 * @param {{ listDefinitions(): object[] }} actions The action runtime the tool catalogue has validated.
 */
// The hints an action may declare in extensions.assistant, each true or false.
const DECLARED_HINTS = Object.freeze(["unsaved", "destructive", "sendsOutside", "priority"]);

function resolveActionBackedToolEntries(actions, { includeActionsWithoutOutput = false } = {}) {
  const entriesByActionId = new Map();
  const definitions = actions.listDefinitions();
  // What a long-text declaration may name to read on: a query on the automation channel.
  const readActionIds = new Set(definitions
    .filter((action) => action && hasAutomationChannel(action) && normalizeText(action.kind).toLowerCase() === "query")
    .map((action) => normalizeText(action.id).toLowerCase()));
  for (const action of definitions) {
    if (!action || typeof action !== "object") {
      continue;
    }
    if (!hasAutomationChannel(action)) {
      continue;
    }

    const actionId = normalizeText(action.id);
    if (!actionId) {
      continue;
    }
    // A wrong privacy or hint declaration stops the catalogue: leaving the action out would hide the mistake.
    for (const hint of DECLARED_HINTS) {
      const declared = action.extensions?.assistant?.[hint];
      if (declared !== undefined && typeof declared !== "boolean") {
        const shown = typeof declared === "string" ? JSON.stringify(declared) : String(declared);
        throw new TypeError(`Action "${actionId}" sets extensions.assistant.${hint} to ${shown}: it must be true or false.`);
      }
    }
    const longText = normalizeLongTextDeclarations(actionId, action.extensions?.assistant?.longText,
      (readActionId) => readActionIds.has(normalizeText(readActionId).toLowerCase()));

    // A wrong transformResult or a legacy assistantTool field stops the catalogue too, for the same reason.
    const assistantExtension = normalizeAssistantActionExtension(action);

    if (assistantExtension.exclude) {
      continue;
    }

    const outputDefinition = assistantExtension.output || action.output;
    const inputSchema = resolveSchemaTransportSchemaDefinition(action.input, {
      context: `Action definition "${actionId}" input`,
      defaultMode: "patch"
    }) || null;
    const outputSchema = resolveSchemaTransportSchemaDefinition(outputDefinition, {
      context: `Action definition "${actionId}" assistant output`,
      defaultMode: "replace"
    }) || null;
    const kind = normalizeText(action.kind).toLowerCase() || "command";
    if (!inputSchema || (!outputSchema && !includeActionsWithoutOutput) || (includeActionsWithoutOutput && kind === "stream")) {
      continue;
    }

    const actionVersion = Number(action.version) || 1;
    const description = assistantExtension.description || `Run ${actionId}.`;
    const actionKey = actionId.toLowerCase();
    const nextEntry = Object.freeze({
      actionId,
      actionVersion,
      kind,
      toolBaseName: actionId,
      // The model learns from the tool itself how its long text comes and how to read on.
      description: longText.length ? `${description} ${longTextNote(longText)}` : description,
      alwaysAvailable: assistantExtension.alwaysAvailable,
      priority: assistantExtension.priority,
      unsaved: assistantExtension.unsaved,
      hints: Object.freeze({
        readOnly: kind === "query",
        destructive: kind !== "query" && assistantExtension.destructive,
        sendsOutside: assistantExtension.sendsOutside
      }),
      inputSchema,
      outputDefinition: outputSchema ? outputDefinition : null,
      outputSchema,
      transformResult: assistantExtension.transformResult,
      longText,
      permission: normalizePermissionSpec(action.permission),
      surfaces: normalizeSurfaceList(action.surfaces)
    });
    const existing = entriesByActionId.get(actionKey);
    if (!existing || actionVersion >= Number(existing.actionVersion || 0)) {
      entriesByActionId.set(actionKey, nextEntry);
    }
  }

  return entriesByActionId;
}

function resolveActionToolEntries(
  actions,
  { barredActionIds = [], skipActionPrefixes = [], includeActionsWithoutOutput = false } = {}
) {
  const actionBackedEntries = resolveActionBackedToolEntries(actions, { includeActionsWithoutOutput });
  const barredRules = normalizeBarredActionSet(barredActionIds);
  // The catalogue's own reading tool keeps its name in every tool set.
  const usedToolNames = new Set([RESULT_READ_TOOL.name]);
  const entries = [];

  for (const actionEntry of actionBackedEntries.values()) {
    const actionId = normalizeText(actionEntry?.actionId);
    if (!actionId) {
      continue;
    }

    const normalizedActionId = actionId.toLowerCase();
    const skipByPrefix = skipActionPrefixes.some((prefix) => normalizedActionId.startsWith(prefix));
    if (skipByPrefix) {
      continue;
    }

    if (isActionBarred(barredRules, actionId)) {
      continue;
    }

    const toolName = resolveUniqueToolName(actionEntry.toolBaseName, usedToolNames);
    const description = normalizeText(actionEntry.description) || `Run ${actionId}.`;
    entries.push(
      Object.freeze({
        descriptor: Object.freeze({
          name: toolName,
          actionId,
          actionVersion: Number(actionEntry.actionVersion) || null,
          // Later replies never see an unsaved call, so the model learns that from the tool itself.
          description: actionEntry.unsaved ? `${description} ${UNSAVED_TOOL_NOTE}` : description,
          alwaysAvailable: actionEntry.alwaysAvailable === true,
          priority: actionEntry.priority === true,
          unsaved: actionEntry.unsaved === true,
          hints: actionEntry.hints,
          parameters: actionEntry.inputSchema,
          outputSchema: actionEntry.outputSchema
        }),
        kind: actionEntry.kind,
        acceptsWorkspaceSlug: Object.hasOwn(actionEntry.inputSchema.properties || {}, "workspaceSlug"),
        outputDefinition: actionEntry.outputDefinition,
        transformResult: actionEntry.transformResult,
        longText: actionEntry.longText,
        permission: actionEntry.permission,
        surfaces: actionEntry.surfaces
      })
    );
  }

  return Object.freeze(entries.sort((left, right) => left.descriptor.name.localeCompare(right.descriptor.name)));
}

export { AUTOMATION_CHANNEL, normalizePermissionSpec, resolveActionToolEntries };
