import assert from "node:assert/strict";
import test from "node:test";
import { ConnectorError, providerError, providerStatusError } from "../src/server/errors.js";

function refusal(error) {
  assert.ok(error instanceof ConnectorError);
  return { code: error.code, statusCode: error.statusCode, messageCode: error.messageCode };
}

test("providerStatusError maps a provider's 404 to connector_resource_not_found", () => {
  assert.deepEqual(refusal(providerStatusError(404)), {
    code: "connector_resource_not_found",
    statusCode: 404,
    messageCode: "connectors.connection.providerResourceNotFound"
  });
});

test("providerStatusError maps a provider's 409 to connector_conflict", () => {
  assert.deepEqual(refusal(providerStatusError(409)), {
    code: "connector_conflict",
    statusCode: 409,
    messageCode: "connectors.connection.providerConflict"
  });
});

test("providerError maps a failed response's 404 and 409 the same way", () => {
  assert.equal(providerError({ status: 404 }).code, "connector_resource_not_found");
  assert.equal(providerError({ statusCode: 409 }).code, "connector_conflict");
});

test("providerStatusError keeps its other mappings", () => {
  assert.equal(providerStatusError(401).code, "connector_reconnect_required");
  assert.equal(providerStatusError(403).code, "connector_permission_denied");
  assert.equal(providerStatusError(429).code, "connector_rate_limited");
  assert.deepEqual(refusal(providerStatusError(500)), {
    code: "connector_provider_failed",
    statusCode: 502,
    messageCode: "connectors.connection.providerRequestFailedTryAgain"
  });
});
