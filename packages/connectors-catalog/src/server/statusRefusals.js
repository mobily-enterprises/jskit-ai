import { ConnectorError } from "@jskit-ai/connectors-core/server";

/**
 * A provider's 404: the record is missing or not visible to this connection,
 * which a retry does not change.
 * @param {string} provider The provider's name, shown to the person.
 */
function resourceUnavailable(provider) {
  return new ConnectorError("connector_resource_not_found", `This ${provider} resource is not available.`, { statusCode: 404, messageCode: "connectors.shared.resourceUnavailable", messageParams: { provider } });
}

/**
 * Sends a provider request through the parsed-JSON client and replaces a
 * failed status that has its own refusal; every other status keeps
 * connectors-core's mapping.
 * @param {Function} request The `request` an `exchange()` receives.
 * @param {string} address
 * @param {object} options
 * @param {Record<number, () => ConnectorError>} refusals The refusal for each status.
 */
async function requestWithRefusals(request, address, options, refusals) {
  try { return await request(address, options); } catch (error) {
    const refusal = refusals[Number(error?.status || error?.statusCode)];
    if (refusal) throw refusal();
    throw error;
  }
}

export { requestWithRefusals, resourceUnavailable };
