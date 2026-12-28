import assert from "node:assert/strict";

/**
 * An assert.rejects / assert.throws matcher for a refusal of the input naming
 * exactly these fields (none for a refusal that names no field), so each
 * invalid case proves its own rule.
 * @param {string[]} fields
 * @param {string} [message] the first field's message, or the refusal's own
 *   message when it names no field
 */
const refusedFor = (fields, message) => (error) => {
  assert.equal(error.code, "connector_input_invalid", error.message);
  assert.deepEqual(Object.keys(error.fieldErrors || {}), fields);
  if (message) assert.equal(fields.length ? error.fieldErrors[fields[0]] : error.message, message);
  return true;
};

/**
 * A matcher for a configuration refused for exactly these fields.
 * @param {string[]} fields
 */
const configurationRefusedFor = (fields) => (error) => {
  assert.equal(error.code, "integration_configuration_invalid", error.message);
  assert.deepEqual(Object.keys(error.fieldErrors || {}), fields);
  return true;
};

/**
 * A matcher for a validation error (one with no connector code, such as a setup
 * helper's schema refusal) naming exactly these fields.
 * @param {string[]} fields
 */
const fieldErrorsFor = (fields) => (error) => {
  assert.deepEqual(Object.keys(error.fieldErrors || {}), fields, error.message);
  return true;
};

export { configurationRefusedFor, fieldErrorsFor, refusedFor };
