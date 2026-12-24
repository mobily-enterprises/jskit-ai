import { createSchema } from "json-rest-schema";
// The AI connector's definition, from the configurable providers alone: ai-models.json holds the extraction's details
// and the configurable (direct API-key) providers; the other providers, framework metadata, are in
// ai-framework-models.json, which only the catalogue (ai.js) loads. So the browser catalog ("./shared") carries this
// connector without the whole model snapshot.
import snapshot from "./ai-models.json" with { type: "json" };

// Message keys; render them with the app's text helper (useJskitText().text).
const aiAccessLabels = Object.freeze({
  "free-no-setup": "jskit.connectors.ai.access.freeNoSetup",
  "free-with-connection": "jskit.connectors.ai.access.freeWithConnection",
  paid: "jskit.connectors.ai.access.paid",
  unknown: "jskit.connectors.ai.access.unknown"
});
// The catalogue's model statuses beside stable (no status): beta is available but pre-release, so it is listed and
// marked; deprecated is hidden from the active lists. Any other status fails when the snapshot loads.
const aiStatusLabels = Object.freeze({ beta: "jskit.connectors.ai.status.beta" });
const modelStatuses = new Set(["beta", "deprecated"]);
const betaAccessLabels = Object.freeze({
  "free-no-setup": "jskit.connectors.ai.access.beta.freeNoSetup",
  "free-with-connection": "jskit.connectors.ai.access.beta.freeWithConnection",
  paid: "jskit.connectors.ai.access.beta.paid",
  unknown: "jskit.connectors.ai.access.beta.unknown"
});
const betaSelectedModelHints = Object.freeze({
  "free-no-setup": "jskit.connectors.ai.fields.model.selectedHint.beta.freeNoSetup",
  "free-with-connection": "jskit.connectors.ai.fields.model.selectedHint.beta.freeWithConnection",
  paid: "jskit.connectors.ai.fields.model.selectedHint.beta.paid",
  unknown: "jskit.connectors.ai.fields.model.selectedHint.beta.unknown"
});
const selectedModelHints = Object.freeze({
  "free-no-setup": "jskit.connectors.ai.fields.model.selectedHint.freeNoSetup",
  "free-with-connection": "jskit.connectors.ai.fields.model.selectedHint.freeWithConnection",
  paid: "jskit.connectors.ai.fields.model.selectedHint.paid",
  unknown: "jskit.connectors.ai.fields.model.selectedHint.unknown"
});
const accessOrder = ["free-no-setup", "free-with-connection", "paid", "unknown"];
const byAccessThenKey = (a, b) => accessOrder.indexOf(a.access) - accessOrder.indexOf(b.access) || a.key.localeCompare(b.key);
// A provider record with its connection kind and each model's catalogue key. Upstream names are kept verbatim in
// the snapshot, some with a trailing space or tab; the name is display text, so it is trimmed here.
const catalogueProvider = (provider, connection) => Object.freeze({
  ...provider, connection,
  models: Object.freeze(provider.models.map((model) => {
    if (model.status !== undefined && !modelStatuses.has(model.status)) {
      throw new Error(`AI catalogue model ${provider.id}/${model.id} has status "${model.status}"; a status is beta, deprecated or absent (stable).`);
    }
    return Object.freeze({
      ...model,
      name: model.name.trim(),
      key: `${provider.id}/${model.id}`,
      providerId: provider.id
    });
  }))
});
// These direct API-key routes need no coding subscription or cloud identity exchange.
const configurableProviders = Object.freeze(snapshot.providers.map((provider) => catalogueProvider(provider, "api-key")));
const catalogueDateFormat = Object.freeze({ day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const configurableModels = new Map(configurableProviders.flatMap((provider) => provider.models.map((model) => [model.key, model])));

const activeModels = [...configurableModels.values()].filter((model) => model.status !== "deprecated").sort(byAccessThenKey);
const modelItems = Object.freeze(activeModels.map((model) => Object.freeze({
  value: model.key, title: `${model.name} (${model.providerId})`, props: { subtitle: (model.status === "beta" ? betaAccessLabels : aiAccessLabels)[model.access] }
})));
// The reasoning efforts an AI integration may declare: the AI SDK's standard reasoning levels, which
// each provider sends in its own format; "provider-default" sends none, for a model that cannot reason.
const aiReasoningEfforts = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "provider-default"]);
const aiDefinition = Object.freeze({
  id: "ai", name: "AI", description: "jskit.connectors.ai.description",
  accountModes: ["shared", "per-user"], authenticationMethods: ["api-key", "none"], scopes: [],
  authenticationMethodsForSettings: (settings = {}) => configurableModels.get(settings.model)?.access === "free-no-setup"
    ? ["none", "api-key"] : ["api-key"],
  authenticationLabels: { none: "jskit.connectors.ai.authenticationLabels.none", "api-key": "jskit.connectors.ai.authenticationLabels.apiKey" },
  authenticationHint: "jskit.connectors.ai.authenticationHint",
  // `effort` is optional: the reasoning effort the connection's calls ask for, where the engine's
  // default is not what the model or its host needs.
  settingsSchema: createSchema({ model: { type: "string", required: true,
    enum: modelItems.map((item) => item.value) }, effort: { type: "string", enum: aiReasoningEfforts } }),
  settingsFields: [{ name: "model", label: "jskit.connectors.ai.fields.model.label", searchable: true, items: modelItems,
    credentialScope: (key) => configurableModels.get(key)?.providerId,
    // The catalogue date is display text: formatDate (useJskitText's) uses the app's active
    // locale; without an app language it keeps its fixed English form.
    hint: (settings = {}, { formatDate } = {}) => {
      const model = configurableModels.get(settings.model);
      const date = formatDate ? formatDate(snapshot.extractedAt, catalogueDateFormat)
        : new Date(snapshot.extractedAt).toLocaleDateString("en-GB", catalogueDateFormat);
      return model ? { key: (model.status === "beta" ? betaSelectedModelHints : selectedModelHints)[model.access], params: { model: model.name, date } }
        : { key: "jskit.connectors.ai.fields.model.hint", params: { date } };
    } }],
  apiKeyReferenceHint: "jskit.connectors.ai.apiKeyReferenceHint",
  setup: {
    url: "https://opencode.ai/docs/zen/",
    steps: [
      "Choose a provider and model; no model is preselected. Create a regular API key in that provider's dashboard. Z.AI's GLM-4.7-Flash uses a regular Z.AI key; its Coding Plan is a different product.",
      "For a shared account, store the administrator's key in Env. For individual accounts, your application must provide private key entry, storage and disconnect controls for each authenticated user.",
      "Saving selects configuration; it does not verify a provider account or install an AI library into your application. Follow the AI connection guide for the selected framework."
    ]
  }
});

export { aiAccessLabels, aiDefinition, aiStatusLabels, byAccessThenKey, catalogueProvider, configurableProviders };
