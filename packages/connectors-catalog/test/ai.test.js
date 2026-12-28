import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { aiAccessLabels, aiCatalogue, aiDefinition, aiStatusLabels, getAiModel, listAiModels } from "../src/shared/ai.js";
import { catalogueProvider } from "../src/shared/ai-definition.js";
import { createAiConnectionResolver } from "../src/server/ai.js";
import { createEnvironmentReferenceResolver } from "../../connectors-core/src/server/environmentReferences.js";
import { parseIntegrationConfiguration, validateIntegrationConfiguration } from "../../connectors-core/src/shared/configuration.js";

const configuration = (patch = {}) => ({ schemaVersion: 1, registrations: {}, integrations: {
  suggestions: { provider: "ai", accountMode: "shared", scopes: [], authentication: { method: "none" }, ...patch }
} });
const actor = { applicationId: "bookings", subjectId: "customer-one" };
const request = { context: actor, integrationId: "suggestions" };
const authorize = async (context) => context?.applicationId === actor.applicationId ? context : null;
const validate = (config) => validateIntegrationConfiguration(config, { providers: [aiDefinition] });

test("AI retains the attributed snapshot with reviewed current identities and explicit deprecations", () => {
  assert.equal(aiCatalogue.extractedAt, "2026-09-10");
  assert.equal(aiCatalogue.providers.length, 213);
  assert.equal(listAiModels({ includeDeprecated: true }).length, 7614);
  assert.match(aiCatalogue.sourceSha256, /^[a-f0-9]{64}$/u);
  assert.equal(getAiModel("opencode/grok-code").status, "deprecated");
  assert.equal(getAiModel("opencode/big-pickle"), undefined);
  assert.equal(listAiModels().some((model) => model.key === "opencode/grok-code"), false);
  assert.equal(aiCatalogue.providers.find((provider) => provider.id === "amazon-bedrock").connection, "framework");
});

test("the AI definition answers every configurable model as the whole catalogue does", () => {
  const field = aiDefinition.settingsFields[0];
  assert.deepEqual(field.items.map((item) => item.value), listAiModels({ configurableOnly: true }).map((model) => model.key));
  assert.deepEqual(aiDefinition.settingsSchema.getFieldDefinitions().model.enum, field.items.map((item) => item.value));
  const configurable = listAiModels({ configurableOnly: true, includeDeprecated: true });
  assert.equal(new Set(configurable.map((model) => model.providerId)).size, 13);
  for (const model of configurable) {
    assert.equal(field.credentialScope(model.key), model.providerId);
    assert.deepEqual(aiDefinition.authenticationMethodsForSettings({ model: model.key }),
      model.access === "free-no-setup" ? ["none", "api-key"] : ["api-key"]);
    assert.equal(field.hint({ model: model.key }).params.model, model.name);
  }
  assert.deepEqual(aiCatalogue.providers.map((provider) => provider.id),
    aiCatalogue.providers.map((provider) => provider.id).sort());
});

test("DeepSeek retains provider-supported saved aliases and exact current model limits", async () => {
  const current = "deepseek/deepseek-flash";
  assert.equal(getAiModel(current).name, "DeepSeek V4.1 Flash");
  assert.deepEqual(getAiModel(current).modalities.input, ["text", "image"]);
  const config = configuration({ settings: { model: current }, authentication: { method: "api-key", secretRef: "env:KEY" } });
  const resolver = createAiConnectionResolver({ configuration: config, authorize, resolveReference: () => "test-key" });
  assert.equal((await resolver.resolve(request)).model, "deepseek-flash");
  assert.deepEqual((await resolver.resolve(request)).modelLimits, { context: 1048576, output: 393216 });
  for (const model of ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-flash-vision-exp"]) {
    assert.equal(getAiModel(model).id, model.slice("deepseek/".length));
    assert.deepEqual(getAiModel(model).modalities.input, ["text", "image"]);
    assert.equal(listAiModels({ providerId: "deepseek" }).some(entry => entry.key === model), true);
    const saved = validate(configuration({ ...config.integrations.suggestions, settings: { model } }));
    assert.equal(saved.integrations.suggestions.settings.model, model);
    const aliasResolver = createAiConnectionResolver({ configuration: saved, authorize, resolveReference: () => "test-key" });
    const connection = await aliasResolver.resolve(request);
    assert.equal(connection.providerId, "deepseek");
    assert.equal(connection.model, model.slice("deepseek/".length));
    assert.deepEqual(connection.modelLimits, { context: 1048576, output: 393216 });
  }
  const pro = getAiModel("deepseek/deepseek-v4-pro");
  assert.deepEqual(pro.limit, { context: 1048576, output: 393216 });
  assert.deepEqual(pro.modalities.input, ["text"]);
});

test("AI lists every active Zen public model first", () => {
  assert.equal(listAiModels()[0].access, "free-no-setup");
  assert.deepEqual(listAiModels({ access: "free-no-setup" }).map((model) => model.id).sort(), [
    "ling-3.0-flash-fin-free", "mimo-v2.5-free", "muse-spark-1.2-contributor-free",
    "muse-spark-1.3-contributor-free", "nemotron-3-ultra-free", "nemotron-3.5-lightning-free"
  ].sort());
  assert.equal(getAiModel("zai/glm-4.7-flash").access, "free-with-connection");
  assert.equal(getAiModel("zai/glm-4.7").access, "paid");
  for (const model of listAiModels({ access: "free-no-setup" })) {
    assert.equal(model.providerId, "opencode"); assert.equal(model.cost.input, 0); assert.equal(model.cost.output, 0);
    assert.ok(Object.values(model.cost).every((value) => value === 0));
  }
});

test("AI has no default model or keyless default and preserves explicit free model choices", () => {
  assert.equal(aiDefinition.authenticationMethods[0], "api-key");
  assert.deepEqual(aiDefinition.authenticationMethodsForSettings({}), ["api-key"]);
  assert.throws(() => validate(configuration()), (error) => {
    assert.ok(error.fieldErrors["integrations.suggestions.settings.model"]);
    assert.ok(error.fieldErrors["integrations.suggestions.authentication.method"]); return true;
  });
  assert.throws(() => validate(configuration({ authentication: { method: "api-key", secretRef: "env:KEY" } })), (error) => {
    assert.deepEqual(Object.keys(error.fieldErrors), ["integrations.suggestions.settings.model"]); return true;
  });
  const config = validate(configuration({ settings: { model: "opencode/mimo-v2.5-free" } }));
  assert.deepEqual(parseIntegrationConfiguration(JSON.stringify(config), { providers: [aiDefinition] }), config);
  assert.equal(JSON.stringify(config).includes("public"), false);
});

test("AI refuses missing models, deprecated models, coding subscriptions and unsupported cloud setup", () => {
  for (const model of ["opencode/removed", "opencode/grok-code", "opencode/big-pickle", "zai-coding-plan/glm-4.7", "amazon-bedrock/anthropic.claude-v2", "constructor"]) {
    assert.throws(() => validate(configuration({ settings: { model } })), { code: "integration_configuration_invalid" });
  }
  for (const model of ["zai/glm-4.7-flash", "zai/glm-4.7", "openai/gpt-5.4"]) {
    assert.throws(() => validate(configuration({ settings: { model } })), (error) => {
      assert.ok(error.fieldErrors["integrations.suggestions.authentication.method"]); return true;
    });
  }
  for (const authentication of [{ method: "none", secretRef: "env:KEY" }, { method: "api-key", secretRef: "raw-key" },
    { method: "oauth2", registrationRef: "codex" }]) {
    assert.throws(() => validate(configuration({ authentication })), { code: "integration_configuration_invalid" });
  }
});

test("AI keeps the reasoning effort an integration declares, refuses one outside the levels, and resolves it with the connection", async () => {
  const model = "deepseek/deepseek-v4-flash";
  const authentication = { method: "api-key", secretRef: "env:KEY" };
  const saved = validate(configuration({ settings: { model, effort: "high" }, authentication }));
  assert.deepEqual(saved.integrations.suggestions.settings, { model, effort: "high" });
  const resolve = settings => createAiConnectionResolver({ configuration: configuration({ settings, authentication }), authorize,
    resolveReference: () => "test-key" }).resolve(request);
  assert.equal((await resolve({ model, effort: "high" })).effort, "high");
  assert.equal(Object.hasOwn(await resolve({ model }), "effort"), false, "Without one the engine's default applies");
  // provider-default sends no reasoning setting, for a model that cannot reason.
  assert.equal((await resolve({ model, effort: "provider-default" })).effort, "provider-default");
  for (const effort of ["extreme", "max", ""]) {
    assert.throws(() => validate(configuration({ settings: { model, effort }, authentication })), (error) => {
      assert.ok(error.fieldErrors["integrations.suggestions.settings.effort"], JSON.stringify(error.fieldErrors)); return true;
    });
  }
});

test("AI resolves explicit no-account SDK parameters without environment, network or an OpenCode runtime", async (t) => {
  t.mock.method(globalThis, "fetch", () => { throw new Error("Network is forbidden in this resolver."); });
  const resolver = createAiConnectionResolver({ configuration: configuration({ settings: { model: "opencode/mimo-v2.5-free" } }), authorize,
    resolveReference: () => { throw new Error("Free mode must not resolve credentials."); } });
  assert.deepEqual(await resolver.resolve(request), { providerId: "opencode", model: "mimo-v2.5-free",
    modelLimits: getAiModel("opencode/mimo-v2.5-free").limit,
    sdkPackage: "@ai-sdk/openai-compatible", baseURL: "https://opencode.ai/zen/v1", apiKey: "public", access: "free-no-setup" });
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  assert.equal(Object.hasOwn(resolver, "invoke"), false);
});

test("AI preserves model-specific SDK protocols including Zen Responses models", async () => {
  const resolver = createAiConnectionResolver({ configuration: configuration({ settings: { model: "opencode/muse-spark-1.3-contributor-free" } }), authorize });
  const result = await resolver.resolve(request);
  assert.equal(result.sdkPackage, "@ai-sdk/openai"); assert.equal(result.model, "muse-spark-1.3-contributor-free");
  assert.equal(result.baseURL, "https://opencode.ai/zen/v1");
});

test("AI shares the administrator's Env key only after application authorization and observes rotation", async () => {
  const env = { APP_AI_API_KEY: "fixture-key-one" }; const decisions = [];
  const resolver = createAiConnectionResolver({ configuration: configuration({ settings: { model: "zai/glm-4.7-flash" },
    authentication: { method: "api-key", secretRef: "env:APP_AI_API_KEY" } }),
  authorize: async (context, operation) => { decisions.push(operation); return authorize(context); },
  resolveReference: createEnvironmentReferenceResolver(env) });
  assert.equal((await resolver.resolve(request)).apiKey, "fixture-key-one"); env.APP_AI_API_KEY = "fixture-key-two";
  const connection = await resolver.resolve({ ...request, context: { ...actor, subjectId: "customer-two" } });
  assert.equal(connection.apiKey, "fixture-key-two"); assert.equal(connection.baseURL, "https://api.z.ai/api/paas/v4");
  assert.equal(connection.model, "glm-4.7-flash");
  assert.deepEqual(decisions[0], { integrationId: "suggestions", operation: "ai.resolve", accountMode: "shared" });
  delete env.APP_AI_API_KEY;
  await assert.rejects(resolver.resolve(request), { code: "connector_binding_missing" });
});

test("AI keeps individual account resolution scoped to the authorized app user and provider", async () => {
  const keys = new Map([["customer-one", "user-one-key"], ["customer-two", "user-two-key"]]);
  const config = configuration({ accountMode: "per-user", settings: { model: "zai/glm-4.7-flash" },
    authentication: { method: "api-key", secretRef: "account:ai-key" } });
  const resolver = createAiConnectionResolver({ configuration: config, authorize, resolveReference: async (ref, owner, slot) => {
    assert.equal(ref, "account:ai-key"); assert.equal(owner.applicationId, actor.applicationId);
    assert.deepEqual(slot, { integrationId: "suggestions", accountMode: "per-user", providerId: "zai" });
    return keys.get(owner.subjectId);
  } });
  assert.equal((await resolver.resolve(request)).apiKey, "user-one-key");
  assert.equal((await resolver.resolve({ ...request, context: { ...actor, subjectId: "customer-two" } })).apiKey, "user-two-key");
  keys.delete("customer-one");
  await assert.rejects(resolver.resolve(request), { code: "connector_binding_missing" });
  assert.equal((await resolver.resolve({ ...request, context: { ...actor, subjectId: "customer-two" } })).apiKey, "user-two-key");
  config.integrations.suggestions.authentication.secretRef = "env:SHARED_KEY";
  await assert.rejects(createAiConnectionResolver({ configuration: config, authorize }).resolve(request), { code: "connector_binding_invalid" });
});

test("AI denies unauthorized subjects before looking up credentials and redacts binding errors", async () => {
  let lookups = 0;
  const config = configuration({ settings: { model: "openai/gpt-5.4" }, authentication: { method: "api-key", secretRef: "env:KEY" } });
  const resolver = createAiConnectionResolver({ configuration: config, authorize, resolveReference: () => {
    lookups++; throw new Error("private-provider-token");
  } });
  for (const context of [null, {}, { ...actor, applicationId: "another-app" }]) {
    await assert.rejects(resolver.resolve({ ...request, context }), { code: "connector_access_denied" });
  }
  assert.equal(lookups, 0);
  await assert.rejects(resolver.resolve({ ...request, integrationId: "constructor" }), { code: "connector_not_found" });
  await assert.rejects(resolver.resolve(request), (error) => error.code === "connector_binding_missing" && !String(error).includes("private-provider-token"));
});

test("AI can hand parameters to an app-owned SDK without making that SDK a dependency", async () => {
  const result = await createAiConnectionResolver({ configuration: configuration({ settings: { model: "zai/glm-4.7-flash" },
    authentication: { method: "api-key", secretRef: "env:KEY" } }), authorize, resolveReference: () => "test-key" }).resolve(request);
  // A controlled SDK factory fixture; no generated application or inference call.
  const createProvider = (options) => ({ model: (id) => ({ endpoint: options.baseURL, id }) });
  assert.deepEqual(createProvider(result).model(result.model), { endpoint: "https://api.z.ai/api/paas/v4", id: "glm-4.7-flash" });
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(Object.keys(pkg.dependencies).some((name) => name.startsWith("@ai-sdk/") || name.includes("opencode")), false);
});

// Each access value's locale key segment, as the picker subtitles and selected-model hints use it.
const accessKeys = { "free-no-setup": "freeNoSetup", "free-with-connection": "freeWithConnection", paid: "paid", unknown: "unknown" };

test("the model hint names the selected model's access and the catalogue date, fixed to UTC", () => {
  const field = aiDefinition.settingsFields[0];
  for (const access of Object.keys(accessKeys)) {
    const model = listAiModels({ configurableOnly: true, includeDeprecated: true, access }).find((entry) => entry.status !== "beta");
    // Every access value has a configurable stable model, so each hint key is checked.
    assert.ok(model, `a configurable stable ${access} model is checked`);
    assert.deepEqual(field.hint({ model: model.key }),
      { key: `jskit.connectors.ai.fields.model.selectedHint.${accessKeys[access]}`, params: { model: model.name, date: "10 September 2026" } });
  }
  assert.ok(listAiModels({ configurableOnly: true, access: "paid" }).length, "a paid configurable model is checked");
  assert.ok(listAiModels({ configurableOnly: true, access: "free-no-setup" }).length, "a free configurable model is checked");
  assert.deepEqual(field.hint({}), { key: "jskit.connectors.ai.fields.model.hint", params: { date: "10 September 2026" } });
  // The app's own formatter gets the catalogue date and the UTC format, so the day never shifts west of UTC.
  const formatted = JSON.parse(field.hint({}, { formatDate: (value, options) => JSON.stringify([value, options]) }).params.date);
  assert.deepEqual(formatted, ["2026-09-10", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }]);
});

test("a beta model is listed beside every stable model and marked beta in the picker, its hint and aiStatusLabels", () => {
  const field = aiDefinition.settingsFields[0];
  const all = listAiModels({ includeDeprecated: true });
  // Beta is available but pre-release: listAiModels hides only deprecated entries, so no stable or beta model is hidden.
  assert.deepEqual(listAiModels().map((model) => model.key), all.filter((model) => model.status !== "deprecated").map((model) => model.key));
  const frameworkProviders = new Set(aiCatalogue.providers.filter((provider) => provider.connection === "framework").map((provider) => provider.id));
  assert.ok(listAiModels().some((model) => model.status === "beta" && frameworkProviders.has(model.providerId)), "a framework beta model is listed");
  assert.deepEqual([...new Set(all.map((model) => model.status).filter(Boolean))].sort(), ["beta", "deprecated"]);
  assert.equal(aiStatusLabels.beta, "jskit.connectors.ai.status.beta");
  const beta = field.items.filter((item) => getAiModel(item.value).status === "beta");
  assert.ok(beta.length, "a configurable beta model is checked");
  for (const item of field.items) {
    const model = getAiModel(item.value);
    const marked = model.status === "beta";
    assert.equal(item.props.subtitle, marked ? `jskit.connectors.ai.access.beta.${accessKeys[model.access]}` : aiAccessLabels[model.access], item.value);
    assert.equal(field.hint({ model: item.value }).key,
      `jskit.connectors.ai.fields.model.selectedHint.${marked ? "beta." : ""}${accessKeys[model.access]}`, item.value);
  }
  // A status the catalogue does not define fails loudly when the snapshot loads, rather than showing as stable.
  assert.throws(() => catalogueProvider({ id: "example", models: [{ id: "next", name: "Next", status: "alpha" }] }, "framework"),
    /example\/next has status "alpha"/u);
});

test("every catalogue model name is display text without surrounding whitespace", () => {
  const untrimmed = listAiModels({ includeDeprecated: true }).filter((model) => typeof model.name !== "string" || !model.name.trim() || model.name !== model.name.trim());
  assert.deepEqual(untrimmed.map((model) => model.key), []);
  assert.equal(getAiModel("kilo/baidu/ernie-4.5-vl-424b-a47b").name, "Baidu: ERNIE 4.5 VL 424B A47B");
  for (const item of aiDefinition.settingsFields[0].items) assert.equal(item.title, item.title.trim());
});

test("the catalogue keeps one record per provider and model key, with access that matches its declared cost", () => {
  const keys = listAiModels({ includeDeprecated: true }).map((model) => model.key);
  assert.equal(new Set(keys).size, keys.length, "model keys are unique, so getAiModel answers the one listed");
  for (const key of keys) assert.equal(getAiModel(key)?.key, key);
  const providerIds = aiCatalogue.providers.map((provider) => provider.id);
  assert.equal(new Set(providerIds).size, providerIds.length, "a provider is in exactly one snapshot file");
  // docs/ai.md's classification table: paid declares a positive input or output charge (or, for a reviewed
  // entry without a fixed price, declares no cost), free declares zero for every cost field, and unknown is neither.
  const declared = (cost) => {
    if (!cost || typeof cost !== "object") return "none";
    if (cost.input > 0 || cost.output > 0) return "paid";
    const values = Object.values(cost);
    return values.length && values.every((value) => value === 0) ? "free" : "none";
  };
  const allowed = { "free-no-setup": ["free"], "free-with-connection": ["free"], paid: ["paid", "none"], unknown: ["none"] };
  const mismatched = listAiModels({ includeDeprecated: true })
    .filter((model) => !Object.hasOwn(aiAccessLabels, model.access) || !allowed[model.access].includes(declared(model.cost)))
    .map((model) => `${model.key}: ${model.access}`);
  assert.deepEqual(mismatched, []);
  assert.deepEqual(listAiModels({ includeDeprecated: true, access: "paid" }).filter((model) => !model.cost).map((model) => model.key).sort(),
    ["deepseek/deepseek-flash", "deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-flash-vision-exp"], "only the reviewed DeepSeek Flash entries are paid without a price");
});
