import { isRecord } from "../support/normalize.js";
import { hasJsonRestSchemaDefinition, resolveSchemaTransportSchemaDefinition } from "./schemaDefinitions.js";

function normalizeRequiredFieldList(value) {
  if (!Array.isArray(value)) {
    return Object.freeze([]);
  }

  const normalized = value
    .map((entry) => String(entry || "").trim())
    .filter(Boolean);

  return Object.freeze(Array.from(new Set(normalized)));
}

function deriveRequiredFieldsFromSchema(schema) {
  if (!isRecord(schema)) {
    return Object.freeze([]);
  }

  return normalizeRequiredFieldList(schema.required);
}

// An operation's body: a contract's json-rest-schema definition ({ schema, mode }), whose required fields are those
// its transport schema requires in its mode (the operation's when it names none), or a plain JSON Schema under schema.
function deriveRequiredFieldsFromBody(body, operationName) {
  if (hasJsonRestSchemaDefinition(body)) {
    return deriveRequiredFieldsFromSchema(resolveSchemaTransportSchemaDefinition(body, {
      context: `operations.${operationName}.body`,
      defaultMode: operationName
    }));
  }
  return deriveRequiredFieldsFromSchema(body?.schema);
}

function deriveResourceRequiredMetadata(resourceSchema) {
  const operations = resourceSchema && typeof resourceSchema === "object"
    ? resourceSchema.operations
    : null;

  return Object.freeze({
    create: deriveRequiredFieldsFromBody(operations?.create?.body, "create"),
    replace: deriveRequiredFieldsFromBody(operations?.replace?.body, "replace"),
    patch: deriveRequiredFieldsFromBody(operations?.patch?.body, "patch")
  });
}

export {
  normalizeRequiredFieldList,
  deriveRequiredFieldsFromSchema,
  deriveResourceRequiredMetadata
};
