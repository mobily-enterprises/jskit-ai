import { pathToFileURL } from "node:url";
import { Buffer } from "node:buffer";
import path from "node:path";
import { isLoopbackHostname } from "@jskit-ai/kernel/shared/support/loopback";
import { normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeNullableText } from "./normalize.js";

const OPENCODE_RESPONSE_LIMIT_BYTES = 2 * 1024 * 1024;
const OPENCODE_CATALOG_LIMIT_BYTES = 32 * 1024 * 1024;
const OPENCODE_EVENT_LIMIT_BYTES = 2 * 1024 * 1024;
// A page of native history holds every part of its rows, tool output among them, and one native message alone can
// be as large as the history export accepts, so a paged read is bounded like an export page, not like a status read.
const OPENCODE_HISTORY_PAGE_LIMIT_BYTES = 64 * 1024 * 1024;
// Sessions one storage inventory page asks for, and the most a directory's inventory may hold.
const OPENCODE_INVENTORY_PAGE_ROWS = 1000;
const OPENCODE_DIRECTORY_INVENTORY_LIMIT = 10_000;

/** An event reader whose caller does not wait for the stream to open. */
function reportNoReadiness() {}

function openCodeServerError(message, {
  body = null,
  code = "assistant_opencode_server_request_failed",
  method = "",
  path = "",
  status = 0
} = {}) {
  const error = new Error(message);
  error.body = body;
  error.code = code;
  error.method = method;
  error.path = path;
  error.statusCode = status;
  return error;
}

async function readBoundedResponse(response, limitBytes = OPENCODE_RESPONSE_LIMIT_BYTES) {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      length += next.value.byteLength;
      if (length > limitBytes) {
        throw openCodeServerError(
          "OpenCode returned more data than the bridge accepts.",
          { code: "assistant_opencode_response_too_large", status: response.status }
        );
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), length).toString("utf8");
}

function parsedJson(value = "") {
  const source = String(value || "").trim();
  if (!source) {
    return null;
  }
  try {
    return JSON.parse(source);
  } catch {
    return null;
  }
}

function responseErrorMessage(payload = null, fallback = "OpenCode rejected the request.") {
  return normalizeNullableText(
    payload?.message ||
    payload?.error?.message ||
    payload?.error ||
    payload?.data?.message
  ) || fallback;
}

function queryString(values = {}) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && String(value).length > 0) {
      params.set(name, String(value));
    }
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

function sessionPath(sessionId = "", suffix = "") {
  const id = encodeURIComponent(normalizeNullableText(sessionId));
  if (!id) {
    throw new TypeError("OpenCode session requests require a session id.");
  }
  return `/api/session/${id}${suffix}`;
}

function stableSessionPath(sessionId = "", suffix = "") {
  const id = encodeURIComponent(normalizeNullableText(sessionId));
  if (!id) {
    throw new TypeError("OpenCode session requests require a session id.");
  }
  return `/session/${id}${suffix}`;
}

function normalizedMessageRows(value = null) {
  const rows = Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : [];
  return rows.map((message) => {
    const info = message?.info;
    if (!info || typeof info !== "object" || Array.isArray(info)) {
      return message;
    }
    return {
      ...info,
      content: Array.isArray(message.parts) ? message.parts : [],
      type: normalizeNullableText(info.role)
    };
  });
}

function providerCapabilityMedia(value = null) {
  const source = normalizeObject(value);
  return Object.fromEntries([
    "audio",
    "image",
    "pdf",
    "text",
    "video"
  ].filter((name) => typeof source[name] === "boolean").map((name) => [name, source[name]]));
}

function sanitizedOpenCodeModel(model = {}, fallbackId = "") {
  const source = normalizeObject(model);
  const id = normalizeNullableText(fallbackId);
  const context = Number(source.limit?.context);
  const output = Number(source.limit?.output);
  return {
    capabilities: {
      attachment: source.capabilities?.attachment === true,
      input: providerCapabilityMedia(source.capabilities?.input),
      output: providerCapabilityMedia(source.capabilities?.output),
      reasoning: source.capabilities?.reasoning === true,
      toolcall: source.capabilities?.toolcall === true
    },
    family: normalizeNullableText(source.family),
    id,
    limit: {
      ...(Number.isSafeInteger(context) && context > 0 ? { context } : {}),
      ...(Number.isSafeInteger(output) && output > 0 ? { output } : {})
    },
    name: normalizeNullableText(source.name) || id,
    release_date: normalizeNullableText(source.release_date),
    status: normalizeNullableText(source.status),
    variants: Object.fromEntries(Object.keys(normalizeObject(source.variants))
      .filter(Boolean)
      .map((variantId) => [variantId, {}]))
  };
}

function invalidOpenCodeCatalogError() {
  return openCodeServerError("OpenCode returned an invalid provider catalogue.", {
    code: "assistant_opencode_catalog_invalid",
    method: "GET",
    path: "/provider",
    status: 502
  });
}

function sanitizedOpenCodeProviderCatalog(value = null) {
  const source = normalizeObject(value);
  if (!Array.isArray(source.all) || source.all.length === 0) {
    throw invalidOpenCodeCatalogError();
  }
  const all = source.all.map((provider) => {
    const candidate = normalizeObject(provider);
    const id = normalizeNullableText(candidate.id);
    const environmentNames = Array.isArray(candidate.env)
      ? candidate.env.map(normalizeNullableText).filter(Boolean)
      : [];
    const models = normalizeObject(candidate.models);
    return {
      apiKeyCompatible: environmentNames.length === 1 || [
        "amazon-bedrock",
        "google"
      ].includes(id),
      id,
      models: Object.fromEntries(Object.entries(models)
        .map(([modelId, model]) => [normalizeNullableText(modelId), sanitizedOpenCodeModel(model, modelId)])
        .filter(([modelId, model]) => modelId && model.id)),
      name: normalizeNullableText(candidate.name) || id
    };
  }).filter((provider) => provider.id);
  if (all.length === 0) {
    throw invalidOpenCodeCatalogError();
  }
  const defaults = normalizeObject(source.default);
  return {
    all,
    default: Object.fromEntries(Object.entries(defaults)
      .map(([providerId, modelId]) => [normalizeNullableText(providerId), normalizeNullableText(modelId)])
      .filter(([providerId, modelId]) => providerId && modelId))
  };
}

function stablePromptBody(input = {}) {
  const model = input.model && typeof input.model === "object" ? input.model : {};
  const modelID = normalizeNullableText(model.modelID || model.id);
  const providerID = normalizeNullableText(model.providerID);
  const prompt = typeof input.prompt?.text === "string" ? input.prompt.text : "";
  const content = (input.prompt?.content || []).map(part => {
    if (part.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
    if (part.type === "image" && part.image instanceof Uint8Array && ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(part.mediaType)) {
      return { type: "file", mime: part.mediaType, url: `data:${part.mediaType};base64,${Buffer.from(part.image).toString("base64")}` };
    }
    throw new TypeError("OpenCode prompt content must contain text or authorized image bytes.");
  });
  if (!prompt.trim() && !content.length) {
    throw new TypeError("OpenCode prompt requests require text or attachment content.");
  }
  return {
    ...(normalizeNullableText(input.agent) ? { agent: normalizeNullableText(input.agent) } : {}),
    ...(normalizeNullableText(input.id) ? { messageID: normalizeNullableText(input.id) } : {}),
    ...(modelID && providerID ? { model: { modelID, providerID } } : {}),
    parts: [...(prompt ? [{ text: prompt, type: "text" }] : []), ...content, ...(input.attachments || [])
      .filter((attachment) => attachment.contentType?.startsWith("image/"))
      .map((attachment) => ({
        type: "file", mime: attachment.contentType, filename: attachment.fileName,
        url: pathToFileURL(attachment.path).href
      }))],
    ...(normalizeNullableText(model.variant) ? { variant: normalizeNullableText(model.variant) } : {})
  };
}

function eventSessionId(value = null) {
  const payload = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const properties = payload.properties && typeof payload.properties === "object"
    ? payload.properties
    : {};
  return normalizeNullableText(
    payload.sessionID ||
    properties.sessionID ||
    properties.info?.sessionID ||
    properties.part?.sessionID
  );
}

function decodeOpenCodeEventData(value = "") {
  const first = parsedJson(value);
  if (typeof first !== "string") {
    return first;
  }
  return parsedJson(first) ?? first;
}

/**
 * OpenCode loads one instance per directory and keeps it, with the credentials it
 * read, until that directory is disposed. Every client derived from one server
 * shares the record of the directories it has addressed; `defaultDirectory` is
 * the server's working directory, which requests without a directory reach.
 * @param {object} [options]
 * @param {boolean} [options.allowAttachmentDirectories]
 * @param {string} [options.baseUrl]
 * @param {string} [options.defaultDirectory]
 * @param {string} [options.directory]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {{ addressed: Map<string, number>, sequence: number }} [options.instances]
 * @param {string} [options.password]
 * @param {string} [options.username]
 */
function createOpenCodeServerClient({
  allowAttachmentDirectories = false,
  baseUrl = "",
  defaultDirectory = "",
  directory = "",
  fetchImpl = globalThis.fetch,
  instances = { addressed: new Map(), sequence: 0 },
  password = "",
  username = "opencode"
} = {}) {
  const origin = new URL(baseUrl);
  if (origin.protocol !== "http:" || !isLoopbackHostname(origin.hostname)) {
    throw new TypeError("OpenCode bridge clients require a loopback HTTP server.");
  }
  // readable-check: allow method-probe - input validation: the fetch implementation a host hands the OpenCode client
  if (typeof fetchImpl !== "function") {
    throw new TypeError("OpenCode bridge clients require fetch().");
  }
  const authorization = `Basic ${Buffer.from(`${normalizeNullableText(username) || "opencode"}:${String(password)}`).toString("base64")}`;
  const scopedDirectory = normalizeNullableText(directory);

  function instanceDirectory(requestDirectory = scopedDirectory) {
    const value = normalizeNullableText(requestDirectory) || normalizeNullableText(defaultDirectory);
    return value ? path.resolve(value) : "";
  }

  function addressInstance(requestPath, requestDirectory) {
    // Global routes and disposal itself load no directory instance.
    const instance = /^\/(?:global|instance)\//u.test(requestPath) ? "" : instanceDirectory(requestDirectory);
    if (instance) instances.addressed.set(instance, ++instances.sequence);
  }

  function requestHeaders(accept = "application/json", body = undefined, directory = scopedDirectory) {
    return {
      accept,
      authorization,
      ...(directory ? { "x-opencode-directory": directory } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" })
    };
  }

  async function requestResponse(method = "GET", requestPath = "/", {
    body,
    directory = scopedDirectory,
    limitBytes = OPENCODE_RESPONSE_LIMIT_BYTES,
    signal
  } = {}) {
    addressInstance(requestPath, directory);
    const response = await fetchImpl(new URL(requestPath, origin), {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: requestHeaders("application/json", body, directory),
      method,
      signal
    });
    try {
      const source = response.status === 204 ? "" : await readBoundedResponse(response, limitBytes);
      if (!response.ok) {
        const payload = parsedJson(source);
        throw openCodeServerError(responseErrorMessage(payload), {
          body: payload, method, path: requestPath, status: response.status
        });
      }
      return { source, headers: response.headers };
    } finally { await response.body?.cancel().catch(() => {}); }
  }

  async function request(method, requestPath, options) {
    return parsedJson((await requestResponse(method, requestPath, options)).source);
  }

  async function requestStorageResponse(route, { signal, maxBytes = 4 * 1024 * 1024, body } = {}) {
    // The first storage request can initialize the saved directory after the
    // global health endpoint is ready. Allow the normal startup deadline.
    const deadline = AbortSignal.timeout(30_000);
    const boundedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    boundedSignal.throwIfAborted();
    const { source, headers } = await requestResponse(body === undefined ? "GET" : "PATCH", route, {
      body, signal: boundedSignal, limitBytes: maxBytes, directory: ""
    });
    boundedSignal.throwIfAborted();
    return { data: source ? JSON.parse(source) : null, headers };
  }

  async function storageInventory(route, options) {
    const { data: rows } = await requestStorageResponse(route, options);
    return validateStorageInventory(rows);
  }

  function validateStorageInventory(rows) {
    if (!Array.isArray(rows) || rows.length > OPENCODE_INVENTORY_PAGE_ROWS || rows.some((row) => !/^ses_[a-zA-Z0-9]+$/u.test(row?.id))) {
      throw new Error("OpenCode returned an incomplete or invalid storage inventory.");
    }
    return rows;
  }

  function storageConversationPath(conversationId) {
    if (!/^ses_[a-zA-Z0-9]+$/u.test(conversationId)) throw new TypeError("Invalid OpenCode conversation id.");
    return `/session/${encodeURIComponent(conversationId)}`;
  }

  async function *events(sessionId = "", { onReady = reportNoReadiness, signal } = {}) {
    const requestPath = "/event";
    addressInstance(requestPath, scopedDirectory);
    const response = await fetchImpl(new URL(requestPath, origin), {
      headers: requestHeaders("text/event-stream"),
      method: "GET",
      signal
    });
    if (!response.ok || !response.body) {
      const source = await readBoundedResponse(response);
      const payload = parsedJson(source);
      throw openCodeServerError(responseErrorMessage(payload), {
        body: payload,
        method: "GET",
        path: requestPath,
        status: response.status
      });
    }
    onReady();
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let buffered = "";
    let event = { data: [], event: "message", id: "" };
    let eventBytes = 0;
    const dispatch = () => {
      if (!event.data.length) {
        event = { data: [], event: "message", id: "" };
        eventBytes = 0;
        return null;
      }
      const value = {
        data: decodeOpenCodeEventData(event.data.join("\n")),
        event: event.event,
        id: event.id
      };
      event = { data: [], event: "message", id: "" };
      eventBytes = 0;
      return value;
    };
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) {
          const finalEvent = dispatch();
          const finalSessionId = eventSessionId(finalEvent?.data);
          if (finalEvent && (!finalSessionId || finalSessionId === normalizeNullableText(sessionId))) {
            yield finalEvent;
          }
          return;
        }
        buffered += decoder.decode(next.value, { stream: true });
        let lineEnd = buffered.indexOf("\n");
        while (lineEnd >= 0) {
          const line = buffered.slice(0, lineEnd).replace(/\r$/u, "");
          buffered = buffered.slice(lineEnd + 1);
          if (!line) {
            const value = dispatch();
            const valueSessionId = eventSessionId(value?.data);
            if (value && (!valueSessionId || valueSessionId === normalizeNullableText(sessionId))) {
              yield value;
            }
          } else if (!line.startsWith(":")) {
            const separator = line.indexOf(":");
            const field = separator < 0 ? line : line.slice(0, separator);
            const value = separator < 0
              ? ""
              : line.slice(separator + 1).replace(/^ /u, "");
            if (field === "data") {
              eventBytes += Buffer.byteLength(value);
              if (eventBytes > OPENCODE_EVENT_LIMIT_BYTES) {
                throw openCodeServerError("An OpenCode event exceeded the bridge limit.", {
                  code: "assistant_opencode_event_too_large",
                  method: "GET",
                  path: requestPath,
                  status: response.status
                });
              }
              event.data.push(value);
            } else if (field === "event") {
              event.event = value;
            } else if (field === "id") {
              event.id = value;
            }
          }
          lineEnd = buffered.indexOf("\n");
        }
      }
    } finally {
      await reader.cancel().catch(() => null);
      reader.releaseLock();
    }
  }

  async function allowConversationAttachments(conversationId, attachments) {
    const route = storageConversationPath(conversationId);
    const { data: session } = await requestStorageResponse(route);
    if (session?.id !== conversationId) throw new Error("OpenCode returned another conversation.");
    const permission = [...(session.permission || [])];
    const previousLength = permission.length;
    for (const attachment of attachments) {
      const pattern = path.join(path.dirname(attachment.path), "*").replaceAll("\\", "/");
      const rule = permission.findLast((item) => item.permission === "external_directory" && item.pattern === pattern);
      if (rule?.action !== "allow") permission.push({ permission: "external_directory", pattern, action: "allow" });
    }
    if (permission.length !== previousLength) {
      await requestStorageResponse(route, { body: { permission } });
    }
  }

  async function listConversationChildren(conversationId, { signal } = {}) {
    const children = await storageInventory(`${storageConversationPath(conversationId)}/children`, { signal });
    if (children.some((child) => child.parentID !== conversationId)) {
      throw new Error("OpenCode returned an incomplete or invalid child inventory.");
    }
    return children;
  }

  async function listConversationsForDirectory(directory, { signal } = {}) {
    if (!path.isAbsolute(directory || "")) throw new TypeError("OpenCode inventory requires an absolute native directory.");
    // Use the global persisted inventory: the project-scoped /session
    // listing loses its Git project identity once archived source is gone.
    // It answers newest first, in pages: `cursor` keeps the sessions updated
    // strictly before it, and `x-next-cursor` is the last row's update time.
    // Each next page starts one millisecond later and repeats that time, so a
    // session sharing the last row's time is never skipped; ids remove repeats.
    const seen = new Map();
    let cursor = "";
    for (;;) {
      const query = new URLSearchParams({ directory, limit: String(OPENCODE_INVENTORY_PAGE_ROWS), ...(cursor ? { cursor } : {}) });
      const { data: rows, headers } = await requestStorageResponse(`/experimental/session?${query}`, { signal });
      validateStorageInventory(rows);
      if (rows.some((row) => typeof row.directory !== "string")) throw new Error("OpenCode inventory has no native directory.");
      const before = seen.size;
      for (const row of rows) seen.set(row.id, row);
      if (seen.size > OPENCODE_DIRECTORY_INVENTORY_LIMIT) {
        throw new Error(`OpenCode holds more than ${OPENCODE_DIRECTORY_INVENTORY_LIMIT} sessions for this directory; retire some in OpenCode first.`);
      }
      const next = headers.get("x-next-cursor");
      if (!next) break;
      if (!/^\d{1,16}$/u.test(next)) throw new Error("OpenCode returned an invalid session inventory cursor.");
      if (seen.size === before) {
        throw new Error(`OpenCode inventory could not page past ${OPENCODE_INVENTORY_PAGE_ROWS} sessions updated at the same time.`);
      }
      cursor = String(Number(next) + 1);
    }
    // OpenCode matches the directory exactly; this keeps that true whatever it answers.
    return [...seen.values()].filter((row) => row.directory === directory);
  }

  async function readConversationStorage(conversationId, { signal } = {}) {
    // The native storage record does not resolve a live source workspace.
    const { data } = await requestStorageResponse(storageConversationPath(conversationId), { signal });
    if (data?.id !== conversationId || !path.isAbsolute(data.directory || "")) {
      throw new Error("OpenCode returned an invalid native conversation record.");
    }
    return data;
  }

  async function readConversationStoragePage(conversationId, { before = "", signal } = {}) {
    const route = `${storageConversationPath(conversationId)}/message`;
    if (typeof before !== "string" || before.length > 8192) throw new TypeError("Invalid OpenCode storage cursor.");
    const query = new URLSearchParams({ limit: "1", ...(before ? { before } : {}) });
    const { data, headers } = await requestStorageResponse(`${route}?${query}`, {
      signal, maxBytes: 64 * 1024 * 1024
    });
    const nextCursor = headers.get("x-next-cursor");
    if (!nextCursor && /rel="next"/u.test(headers.get("link") || "")) {
      throw new Error("OpenCode omitted its native history continuation cursor.");
    }
    return { data, nextCursor };
  }

  async function agents({ directory = "", signal } = {}) {
    return request("GET", `/agent${queryString({ directory })}`, {
      limitBytes: OPENCODE_CATALOG_LIMIT_BYTES,
      signal
    });
  }

  async function authenticateApiKey(modelProviderId = "", apiKey = "", { signal } = {}) {
    const providerId = encodeURIComponent(normalizeNullableText(modelProviderId));
    if (!providerId || !String(apiKey)) {
      throw new TypeError("OpenCode API-key authentication requires a provider id and key.");
    }
    return request("PUT", `/auth/${providerId}`, {
      body: { key: String(apiKey), type: "api" },
      signal
    });
  }

  async function createSession(input = {}, { signal } = {}) {
    return (await request("POST", "/api/session", { body: input, signal }))?.data || null;
  }

  async function deleteSession(sessionId = "", { signal } = {}) {
    return request("DELETE", `/session/${encodeURIComponent(normalizeNullableText(sessionId))}`, { signal });
  }

  async function deleteMessage(sessionId, messageId, { signal } = {}) {
    if (!normalizeNullableText(messageId)) throw new TypeError("OpenCode message deletion requires a message id.");
    return request("DELETE", stableSessionPath(sessionId, `/message/${encodeURIComponent(normalizeNullableText(messageId))}`), { signal });
  }

  /**
   * The next request to this client's directory loads a new instance, which
   * reads the server's current credentials. A turn in flight there is aborted.
   */
  async function disposeInstance({ signal } = {}) {
    const instance = instanceDirectory();
    const sequence = instances.sequence;
    await request("POST", "/instance/dispose", { signal });
    // A request that reached the directory during disposal may have loaded it again.
    if (instance && (instances.addressed.get(instance) ?? 0) <= sequence) instances.addressed.delete(instance);
  }

  function forDirectory(nextDirectory = "") {
    const normalizedDirectory = normalizeNullableText(nextDirectory);
    if (!normalizedDirectory) {
      throw new TypeError("OpenCode project clients require a working directory.");
    }
    return createOpenCodeServerClient({
      allowAttachmentDirectories,
      baseUrl: origin.toString(),
      defaultDirectory,
      directory: normalizedDirectory,
      fetchImpl,
      instances,
      password,
      username
    });
  }

  /** Absolute directories whose loaded instances may hold older credentials. */
  function instanceDirectories() {
    return [...instances.addressed.keys()];
  }

  async function health({ signal } = {}) {
    return request("GET", "/global/health", { signal });
  }

  async function prepareDirectory({ signal } = {}) {
    // Global health and the v2 session routes do not initialize the directory
    // used by prompt/abort. Complete that native startup before exposing a
    // conversation whose first Stop would otherwise wait for plugin installs.
    const deadline = AbortSignal.timeout(30_000);
    const boundedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    boundedSignal.throwIfAborted();
    const result = await request("GET", "/path", { signal: boundedSignal });
    boundedSignal.throwIfAborted();
    if (!normalizeNullableText(result?.directory)) {
      throw openCodeServerError("OpenCode did not confirm its conversation directory is ready.", {
        code: "assistant_opencode_directory_unavailable", method: "GET", path: "/path"
      });
    }
  }

  async function interrupt(sessionId = "", { signal } = {}) {
    return request("POST", stableSessionPath(sessionId, "/abort"), { signal });
  }

  async function sessionStatus(sessionId = "", { signal } = {}) {
    const statuses = await request("GET", "/session/status", { signal });
    return statuses?.[normalizeNullableText(sessionId)] || { type: "idle" };
  }

  async function messages(sessionId = "", input = {}, { signal } = {}) {
    // A limited read is the newest page; `before` continues with older rows. A read with no limit is held to the
    // ordinary response limit, so a whole history is read page by page (readOpenCodeMessagesUntil).
    const { source, headers } = await requestResponse(
      "GET",
      `${stableSessionPath(sessionId, "/message")}${queryString({ limit: input.limit, before: input.before })}`,
      { signal, limitBytes: input.limit ? OPENCODE_HISTORY_PAGE_LIMIT_BYTES : OPENCODE_RESPONSE_LIMIT_BYTES }
    );
    const nextCursor = headers.get("x-next-cursor");
    return { data: normalizedMessageRows(parsedJson(source)), ...(nextCursor ? { nextCursor } : {}) };
  }

  async function prompt(sessionId = "", input = {}, { signal } = {}) {
    const body = stablePromptBody(input);
    if (allowAttachmentDirectories && input.attachments?.length) {
      // Native tools check the parent directory when reopening a supplied file.
      // Keep these exceptions on this conversation, alongside its existing rules.
      const session = await request("GET", stableSessionPath(sessionId), { signal });
      const permission = [...(session.permission || [])];
      const previousLength = permission.length;
      for (const attachment of input.attachments) {
        const pattern = path.join(path.dirname(attachment.path), "*").replaceAll("\\", "/");
        const rule = permission.findLast((item) => item.permission === "external_directory" && item.pattern === pattern);
        if (rule?.action !== "allow") {
          permission.push({ permission: "external_directory", pattern, action: "allow" });
        }
      }
      if (permission.length !== previousLength) {
        await request("PATCH", stableSessionPath(sessionId), { body: { permission }, signal });
      }
    }
    await request("POST", stableSessionPath(sessionId, "/prompt_async"), {
      body,
      signal
    });
    return {
      delivery: normalizeNullableText(input.delivery),
      id: normalizeNullableText(input.id),
      sessionID: normalizeNullableText(sessionId)
    };
  }

  async function providers({ directory = "", signal } = {}) {
    return sanitizedOpenCodeProviderCatalog(await request("GET", `/provider${queryString({ directory })}`, {
      limitBytes: OPENCODE_CATALOG_LIMIT_BYTES,
      signal
    }));
  }

  async function readSession(sessionId = "", { signal } = {}) {
    return (await request("GET", sessionPath(sessionId), { signal }))?.data || null;
  }

  async function removeAuthentication(modelProviderId = "", { signal } = {}) {
    return request("DELETE", `/auth/${encodeURIComponent(normalizeNullableText(modelProviderId))}`, { signal });
  }

  async function switchAgent(sessionId = "", agent = "", { signal } = {}) {
    return request("POST", sessionPath(sessionId, "/agent"), {
      body: { agent: normalizeNullableText(agent) },
      signal
    });
  }

  async function switchModel(sessionId = "", model = {}, { signal } = {}) {
    return request("POST", sessionPath(sessionId, "/model"), {
      body: { model },
      signal
    });
  }

  return Object.freeze({
    allowConversationAttachments,
    listConversationChildren,
    listConversationsForDirectory,
    readConversationStorage,
    readConversationStoragePage,
    agents,
    authenticateApiKey,
    createSession,
    deleteSession,
    deleteMessage,
    disposeInstance,
    events,
    forDirectory,
    instanceDirectories,
    health,
    prepareDirectory,
    interrupt,
    sessionStatus,
    messages,
    prompt,
    providers,
    readSession,
    removeAuthentication,
    switchAgent,
    switchModel
  });
}

/** Read text snapshots without trimming the whitespace at a streaming boundary. */
function openCodeAssistantMessageText(message = {}) {
  const values = [
    message.text,
    ...(message.content || [])
      .filter((part) => part?.type === "text")
      .map((part) => part.text)
  ].filter((value) => typeof value === "string" && value.trim());
  return [...new Set(values)].join("\n\n");
}

export {
  openCodeAssistantMessageText,
  OPENCODE_RESPONSE_LIMIT_BYTES,
  createOpenCodeServerClient,
  normalizedMessageRows,
  readBoundedResponse
};
