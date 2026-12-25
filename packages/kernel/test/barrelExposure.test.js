import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIRECTORY, "..", "..", "..");

const BARREL_EXPECTATIONS = Object.freeze([
  Object.freeze({
    filePath: path.join(REPO_ROOT, "packages", "kernel", "server", "platform", "index.js"),
    expectedExports: Object.freeze([
      "createInstalledRuntime",
      "createStaticInstalledRuntime",
      "packageCapabilityDrift",
      "registerSurfaceRequestConstraint",
      "resolveRuntimeProfileFromSurface"
    ])
  }),
  Object.freeze({
    filePath: path.join(REPO_ROOT, "packages", "kernel", "server", "actions", "index.js"),
    expectedExports: Object.freeze([
      "ACTION_INPUT_DEFAULT_MODE",
      "ActionProvider",
      "createActionCatalogue",
      "createEntityChangedActionEvent",
      "isExecutionLogged",
      "withoutExecutionLog"
    ])
  }),
  Object.freeze({
    filePath: path.join(REPO_ROOT, "packages", "kernel", "shared", "capabilities", "index.js"),
    expectedExports: Object.freeze([
      "ARCHITECTURE_ID_PATTERN",
      "createCapabilityRuntime",
      "defineProvider"
    ])
  }),
  Object.freeze({
    filePath: path.join(REPO_ROOT, "packages", "kernel", "server", "features", "index.js"),
    expectedExports: Object.freeze([
      "defineFeature"
    ])
  }),
  Object.freeze({
    filePath: path.join(REPO_ROOT, "packages", "kernel", "server", "runtime", "index.js"),
    expectedExports: Object.freeze([
      "AppError",
      "BootstrapProvider",
      "EventProvider",
      "createBootstrapRuntime",
      "createEventRuntime",
      "createValidationError",
      "hideDatabaseError",
      "parsePositiveInteger",
      "requireAuth"
    ])
  }),
  Object.freeze({
    filePath: path.join(REPO_ROOT, "packages", "kernel", "shared", "support", "index.js"),
    expectedExports: Object.freeze([
      "appendQueryString",
      "formatDateTime",
      "hasPermission",
      "isLoopbackAddress",
      "isLoopbackHostname",
      "isRecord",
      "isTransientQueryError",
      "markTransientRetriesSpent",
      "normalizePermissionList",
      "normalizeReturnToPath",
      "pickOwnProperties",
      "splitPathQueryAndHash",
      "toCamelCase",
      "toSnakeCase",
      "shouldRetryTransientQueryFailure",
      "transientQueryRetryDelay"
    ])
  }),
  Object.freeze({
    filePath: path.join(REPO_ROOT, "packages", "kernel", "shared", "validators", "index.js"),
    expectedExports: Object.freeze([
      "HTML_TIME_STRING_SCHEMA",
      "NULLABLE_HTML_TIME_STRING_SCHEMA",
      "RECORD_ID_PATTERN",
      "buildSchemaValidationError",
      "codedFieldErrors",
      "composeSchemaDefinitions",
      "createCursorListValidator",
      "createSchema",
      "cursorPaginationQueryValidator",
      "deriveRequiredFieldsFromSchema",
      "deriveResourceRequiredMetadata",
      "errorFieldErrors",
      "executeJsonRestSchemaDefinition",
      "hasJsonRestSchemaDefinition",
      "isJsonRestSchemaInstance",
      "mergeObjectSchemas",
      "normalizeObjectInput",
      "normalizeRequiredFieldList",
      "normalizeSingleSchemaDefinition",
      "nullableRecordIdSchema",
      "recordIdParamsValidator",
      "recordIdSchema",
      "resolveSchemaTransportSchemaDefinition",
      "resolveValidationIssueCode",
      "validateSchemaPayload"
    ])
  }),
  Object.freeze({
    filePath: path.join(REPO_ROOT, "packages", "kernel", "client", "index.js"),
    expectedExports: Object.freeze([
      "bootstrapClientShellApp",
      "CLIENT_APP_CONFIG_GLOBAL_KEY",
      "createComponentInteractionEmitter",
      "createAsyncModuleRecoveryState",
      "createShellRouter",
      "createTextError",
      "DEFAULT_GUARD_EVALUATOR_KEY",
      "dismissAsyncModuleRecovery",
      "dynamicImportErrorMessage",
      "resolveClientAssetMode",
      "guardedReloadApp",
      "getClientAppConfig",
      "installAsyncModuleRecoveryHandlers",
      "isDynamicImportError",
      "isNotFoundRoute",
      "notifyAsyncModuleLoadError",
      "pageHasUnsavedEdits",
      "registerJskitMessages",
      "registerUnsavedEdits",
      "resolveMobileConfig",
      "resolveClientBootstrapDebugEnabled",
      "setClientAppConfig",
      "setJskitI18n",
      "shellScrollBehavior",
      "staysOnSamePage",
      "useJskitText"
    ])
  }),
  Object.freeze({
    filePath: path.join(REPO_ROOT, "packages", "kernel", "shared", "index.js"),
    expectedExports: Object.freeze([
      "normalizePathname",
      "resolveLinkPath"
    ])
  }),
  Object.freeze({
    filePath: path.join(REPO_ROOT, "packages", "kernel", "server", "http", "index.js"),
    expectedExports: Object.freeze([
      "HttpProvider",
      "attachDirectRequestActionExecutor",
      "createActionRouteScope",
      "createCachedResponseSerializerFactory",
      "createCapabilityHttpRuntime",
      "createProcessRateLimits",
      "createWebBuildResponses",
      "normalizeRouteRateLimit",
      "rateLimitRouteConfig",
      "registerRedirectHosts",
      "registerSecurityHeaders",
      "resolveSecurityHeaders",
      "resolveTrustedProxies"
    ])
  })
]);

function collectBarrelNamedExports(filePath) {
  const source = fs.readFileSync(filePath, "utf8");
  const exportMatches = [...source.matchAll(/export\s*\{([\s\S]*?)\}\s*from\s*["'][^"']+["']/g)];
  const names = [];

  for (const match of exportMatches) {
    const body = String(match[1] || "");
    for (const item of body.split(",")) {
      const entry = String(item || "").trim();
      if (!entry) {
        continue;
      }

      const alias = entry.split(/\sas\s/i).pop().trim();
      if (!alias) {
        continue;
      }
      names.push(alias);
    }
  }

  return [...new Set(names)].sort((left, right) => left.localeCompare(right));
}

test("kernel barrel exports stay intentionally minimal", () => {
  for (const expectation of BARREL_EXPECTATIONS) {
    const observed = collectBarrelNamedExports(expectation.filePath);
    const expected = [...expectation.expectedExports].sort((left, right) => left.localeCompare(right));
    assert.deepEqual(
      observed,
      expected,
      `Unexpected barrel exports in ${path.relative(REPO_ROOT, expectation.filePath)}`
    );
  }
});
