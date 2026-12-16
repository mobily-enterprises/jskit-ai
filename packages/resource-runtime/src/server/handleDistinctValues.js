import { matchesNoRow, requireDefinedFilters } from "./handleGuards.js";

/**
 * A handle's distinctValues(): json-rest-api's, passed through as aggregate() and scopedQuery() are.
 * @param {object} dependencies
 * @param {string} dependencies.name The resource's name.
 * @param {() => any} dependencies.jsonRest The table's json-rest-api resource.
 * @param {(options: object) => object} dependencies.contextOf The call's json-rest-api context, after its scope checks.
 */
function createDistinctValues({ name, jsonRest, contextOf }) {
  /**
   * `{ values, more }`: the distinct non-null values of one stored field among the caller's rows (ownership, the row
   * policy and the filters applied at every step), ascending, strictly after `after`, at most `limit` of them
   * (json-rest-api's page limits: from 1 to pageLimits().request), in one statement; `more` says another value follows.
   * json-rest-api refuses an unknown option, a field that is no plain stored scalar, an `after` that is no string,
   * number or boolean and a limit out of range, as a RestApiValidationError before any statement.
   * @param {{ field: string, after?: string | number | boolean, limit?: number, filters?: object }} params
   * @param {{ context?: object | null, trx?: object | null }} [options]
   */
  return async function distinctValues(params, options = {}) {
    requireDefinedFilters(name, "distinctValues", params?.filters);
    const context = contextOf(options);
    if (matchesNoRow(params?.filters, jsonRest().vars.schemaInfo)) {
      return { values: [], more: false };
    }
    return jsonRest().distinctValues({ ...params, transaction: options.trx || undefined }, context);
  };
}

export { createDistinctValues };
