import {
  createJsonApiResourceObject,
  createJsonApiResourceRouteContract
} from "@jskit-ai/http-runtime/shared";
import {
  composeSchemaDefinitions,
  recordIdParamsValidator
} from "@jskit-ai/kernel/shared/validators";
import {
  createStandardCrudListQueryValidators,
  createStandardCrudViewQueryValidators,
  listSearchQueryValidator as defaultListSearchQueryValidator,
  lookupIncludeQueryValidator as defaultLookupIncludeQueryValidator
} from "./listQueryValidators.js";
import { isRecord, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { resolveDeclaredLookupContainerKey, resolveJsonApiRelationshipEntries } from "./jsonApiResourceContract.js";
import { normalizeOptionalText } from "./normalizeOptionalText.js";

function readOwnValue(source = {}, key = "") {
  if (isRecord(source) && Object.hasOwn(source, key)) {
    return {
      found: true,
      value: source[key]
    };
  }

  return {
    found: false,
    value: undefined
  };
}

function resolveLookupContainer(record, lookupContainerKey = "") {
  const normalizedLookupContainerKey = normalizeText(lookupContainerKey);
  if (!normalizedLookupContainerKey || !isRecord(record?.[normalizedLookupContainerKey])) {
    return {};
  }

  return record[normalizedLookupContainerKey];
}

function resolveRelationshipValueSource(record = {}, entry = {}, {
  lookupContainerKey = "",
  preferLookup = false
} = {}) {
  const lookups = resolveLookupContainer(record, lookupContainerKey);
  const lookupValueByAttributeKey = readOwnValue(lookups, entry.attributeKey);
  const lookupValue = lookupValueByAttributeKey.found
    ? lookupValueByAttributeKey
    : readOwnValue(lookups, entry.relationshipName);
  const recordValue = readOwnValue(record, entry.attributeKey);

  if (preferLookup) {
    return lookupValue.found ? lookupValue : recordValue;
  }

  return recordValue.found ? recordValue : lookupValue;
}

function normalizeRelationshipIdentifierId(value = null) {
  if (isRecord(value)) {
    if (isRecord(value.data)) {
      return normalizeOptionalText(value.data.id);
    }
    return normalizeOptionalText(value.id);
  }

  return normalizeOptionalText(value);
}

function buildRelationshipIdentifier(entry = {}, value = null) {
  const id = normalizeRelationshipIdentifierId(value);
  if (!id) {
    return null;
  }

  return {
    type: entry.relationshipType,
    id
  };
}

function createRecordAttributesResolver(definition = null, {
  excludeKeys = []
} = {}) {
  const relationshipEntries = resolveJsonApiRelationshipEntries(definition);
  const excludedKeys = new Set(
    relationshipEntries
      .map((entry) => normalizeText(entry.attributeKey))
      .filter(Boolean)
  );

  for (const key of excludeKeys) {
    const normalizedKey = normalizeText(key);
    if (normalizedKey) {
      excludedKeys.add(normalizedKey);
    }
  }

  if (excludedKeys.size < 1) {
    return null;
  }

  return function getRecordAttributes(record = {}) {
    if (!isRecord(record)) {
      return {};
    }

    const attributes = {
      ...record
    };
    delete attributes.id;
    for (const key of excludedKeys) {
      delete attributes[key];
    }
    return attributes;
  };
}

function createRecordRelationshipsResolver(definition = null, {
  lookupContainerKey = ""
} = {}) {
  const relationshipEntries = resolveJsonApiRelationshipEntries(definition);
  if (relationshipEntries.length < 1) {
    return null;
  }

  return function getRecordRelationships(record = {}) {
    if (!isRecord(record)) {
      return undefined;
    }

    const relationships = {};

    for (const entry of relationshipEntries) {
      const relationshipSource = resolveRelationshipValueSource(record, entry, {
        lookupContainerKey,
        preferLookup: entry.many === true
      });
      if (!relationshipSource.found) {
        continue;
      }

      const value = relationshipSource.value;
      if (entry.many === true) {
        const items = Array.isArray(value) ? value : [];
        relationships[entry.relationshipName] = {
          data: items
            .map((item) => buildRelationshipIdentifier(entry, item))
            .filter(Boolean)
        };
        continue;
      }

      relationships[entry.relationshipName] = {
        data: buildRelationshipIdentifier(entry, value)
      };
    }

    return Object.keys(relationships).length > 0 ? relationships : undefined;
  };
}

function createRequestRelationshipMapper(definition = null) {
  const relationshipEntries = resolveJsonApiRelationshipEntries(definition);
  if (relationshipEntries.length < 1) {
    return null;
  }

  return function mapRequestRelationships(relationships = {}) {
    const source = isRecord(relationships) ? relationships : {};
    const mapped = {};

    for (const entry of relationshipEntries) {
      if (!Object.hasOwn(source, entry.relationshipName)) {
        continue;
      }

      const relationship = isRecord(source[entry.relationshipName])
        ? source[entry.relationshipName]
        : {};
      const data = relationship.data;

      if (data == null) {
        mapped[entry.attributeKey] = entry.many === true ? [] : null;
        continue;
      }

      if (entry.many === true) {
        mapped[entry.attributeKey] = Array.isArray(data)
          ? data
              .map((item) => normalizeRelationshipIdentifierId(item))
              .filter(Boolean)
          : [];
        continue;
      }

      if (isRecord(data) && data.id != null && String(data.id).trim()) {
        mapped[entry.attributeKey] = data.id;
      }
    }

    return mapped;
  };
}

function resolveOutputAttributeExcludeKeys(resource) {
  const lookupContainerKey = resolveDeclaredLookupContainerKey(resource);
  return lookupContainerKey ? Object.freeze([lookupContainerKey]) : Object.freeze([]);
}

function normalizeIncludedLookupRecord(source = null, fallbackId = null) {
  if (!isRecord(source)) {
    return null;
  }

  const directId = normalizeOptionalText(source.id);
  if (directId) {
    return {
      id: directId,
      ...source
    };
  }

  const preferredNestedRecord = normalizeOptionalText(fallbackId) && isRecord(source[fallbackId])
    ? source[fallbackId]
    : null;
  if (preferredNestedRecord) {
    return {
      id: normalizeOptionalText(preferredNestedRecord.id ?? fallbackId),
      ...preferredNestedRecord
    };
  }

  const nestedEntries = Object.entries(source).filter(([, value]) => isRecord(value));
  if (nestedEntries.length !== 1) {
    const fallbackRecordId = normalizeOptionalText(fallbackId);
    if (!fallbackRecordId) {
      return null;
    }

    return {
      id: fallbackRecordId,
      ...source
    };
  }

  const [nestedKey, nestedRecord] = nestedEntries[0];
  const nestedId = normalizeOptionalText(nestedRecord.id ?? nestedKey ?? fallbackId);
  if (!nestedId) {
    return null;
  }

  return {
    id: nestedId,
    ...nestedRecord
  };
}

function appendIncludedRelationshipResource({
  included = [],
  seen = new Set(),
  entry = {},
  lookupRecord = null,
  fallbackId = null
} = {}) {
  const normalizedLookupRecord = normalizeIncludedLookupRecord(lookupRecord, fallbackId);
  const includedId = normalizeOptionalText(normalizedLookupRecord?.id ?? fallbackId);
  if (!normalizedLookupRecord || !includedId) {
    return;
  }

  const resourceKey = `${entry.relationshipType}:${includedId}`;
  if (seen.has(resourceKey)) {
    return;
  }
  seen.add(resourceKey);

  const attributes = {
    ...normalizedLookupRecord
  };
  delete attributes.id;
  delete attributes.type;
  delete attributes.relationships;
  delete attributes.links;
  delete attributes.meta;

  included.push(createJsonApiResourceObject({
    type: entry.relationshipType,
    id: includedId,
    attributes
  }));
}

function createLookupIncludedResolver(definition = null, {
  lookupContainerKey = ""
} = {}) {
  const relationshipEntries = resolveJsonApiRelationshipEntries(definition);
  const normalizedLookupContainerKey = normalizeText(lookupContainerKey);
  if (!normalizedLookupContainerKey || relationshipEntries.length < 1) {
    return null;
  }

  return function getIncluded(payload) {
    const sourceRecords = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.items)
        ? payload.items
        : isRecord(payload)
          ? [payload]
          : [];
    const included = [];
    const seen = new Set();

    for (const record of sourceRecords) {
      if (!isRecord(record)) {
        continue;
      }

      const sourceLookups = isRecord(record[normalizedLookupContainerKey])
        ? record[normalizedLookupContainerKey]
        : {};

      for (const entry of relationshipEntries) {
        if (entry.many === true) {
          const relationshipSource = resolveRelationshipValueSource(record, entry, {
            lookupContainerKey: normalizedLookupContainerKey,
            preferLookup: true
          });
          const lookupRecords = Array.isArray(relationshipSource.value) ? relationshipSource.value : [];
          for (const lookupRecord of lookupRecords) {
            appendIncludedRelationshipResource({
              included,
              seen,
              entry,
              lookupRecord,
              fallbackId: lookupRecord?.id
            });
          }
          continue;
        }

        const relationshipId = normalizeOptionalText(record[entry.attributeKey]);
        const lookupRecord = sourceLookups[entry.attributeKey] ?? sourceLookups[entry.relationshipName];
        appendIncludedRelationshipResource({
          included,
          seen,
          entry,
          lookupRecord,
          fallbackId: relationshipId
        });
      }
    }

    return included;
  };
}

/**
 * The transport contracts of a CRUD resource's routes, derived from its definition and input schemas.
 * @param {object} [options]
 * @param {object} [options.resource]
 * @param {object | null} [options.routeParamsValidator]
 * @param {readonly string[]} [options.operations]
 * @param {{ create?: object, update?: object }} [options.operationInputs]
 * @param {object} [options.listSearchQueryValidator]
 * @param {object} [options.lookupIncludeQueryValidator]
 * @param {object | null} [options.listFilterQueryValidator]
 */
function createCrudJsonApiRouteContracts({
  // readable-check: allow dependency-default - data: a resource definition
  resource = {},
  routeParamsValidator = null,
  operations = ["list", "view", "create", "update", "delete"],
  operationInputs = {},
  listSearchQueryValidator = defaultListSearchQueryValidator,
  lookupIncludeQueryValidator = defaultLookupIncludeQueryValidator,
  // readable-check: allow dependency-default - data: an optional input schema
  listFilterQueryValidator = null
} = {}) {
  const enabledOperations = new Set(operations);
  const listRouteQueryValidator = composeSchemaDefinitions(
    createStandardCrudListQueryValidators({
      resource,
      listFilterQueryValidator,
      searchQueryValidator: listSearchQueryValidator,
      includeQueryValidator: lookupIncludeQueryValidator
    })
  );
  const viewRouteQueryValidator = composeSchemaDefinitions(
    createStandardCrudViewQueryValidators({
      includeQueryValidator: lookupIncludeQueryValidator
    })
  );
  // The record ids the contract's recordId says it takes, else positive integers (see defineCrudContract).
  const recordIdParams = resource.recordIdParams ?? recordIdParamsValidator;
  const recordRouteParamsValidator = routeParamsValidator
    ? composeSchemaDefinitions([
        routeParamsValidator,
        recordIdParams
      ])
    : recordIdParams;
  const routeType = resource.namespace;
  const viewOutput = resource.operations?.view?.output;
  const createBody = operationInputs.create || resource.operations?.create?.body;
  const createOutput = resource.operations?.create?.output;
  const patchBody = operationInputs.update || resource.operations?.patch?.body;
  const patchOutput = resource.operations?.patch?.output;
  const outputAttributeExcludeKeys = resolveOutputAttributeExcludeKeys(resource);
  const lookupContainerKey = resolveDeclaredLookupContainerKey(resource);
  const viewOutputRelationships = resolveJsonApiRelationshipEntries(viewOutput);
  const createBodyRelationships = resolveJsonApiRelationshipEntries(createBody);
  const createOutputRelationships = resolveJsonApiRelationshipEntries(createOutput);
  const patchBodyRelationships = resolveJsonApiRelationshipEntries(patchBody);
  const patchOutputRelationships = resolveJsonApiRelationshipEntries(patchOutput);
  const viewRecordAttributes = createRecordAttributesResolver(viewOutput, {
    excludeKeys: outputAttributeExcludeKeys
  });
  const viewRecordRelationships = createRecordRelationshipsResolver(viewOutput, {
    lookupContainerKey
  });
  const createRecordAttributes = createRecordAttributesResolver(createOutput, {
    excludeKeys: outputAttributeExcludeKeys
  });
  const createRecordRelationships = createRecordRelationshipsResolver(createOutput, {
    lookupContainerKey
  });
  const patchRecordAttributes = createRecordAttributesResolver(patchOutput, {
    excludeKeys: outputAttributeExcludeKeys
  });
  const patchRecordRelationships = createRecordRelationshipsResolver(patchOutput, {
    lookupContainerKey
  });
  const createRequestRelationships = createRequestRelationshipMapper(createBody);
  const patchRequestRelationships = createRequestRelationshipMapper(patchBody);
  const viewIncluded = createLookupIncludedResolver(viewOutput, {
    lookupContainerKey
  });
  const createIncluded = createLookupIncludedResolver(createOutput, {
    lookupContainerKey
  });
  const patchIncluded = createLookupIncludedResolver(patchOutput, {
    lookupContainerKey
  });

  return Object.freeze({
    listRouteContract: enabledOperations.has("list") ? createJsonApiResourceRouteContract({
      type: routeType,
      query: listRouteQueryValidator,
      output: viewOutput,
      outputKind: "collection",
      includeValidation400: true,
      outputAttributeExcludeKeys,
      outputRelationshipEntries: viewOutputRelationships,
      allowSparseFields: true,
      getRecordAttributes: viewRecordAttributes,
      getRecordRelationships: viewRecordRelationships,
      getIncluded: viewIncluded
    }) : null,
    viewRouteContract: enabledOperations.has("view") ? createJsonApiResourceRouteContract({
      type: routeType,
      query: viewRouteQueryValidator,
      output: viewOutput,
      outputKind: "record",
      includeValidation400: true,
      outputAttributeExcludeKeys,
      outputRelationshipEntries: viewOutputRelationships,
      allowSparseFields: true,
      getRecordAttributes: viewRecordAttributes,
      getRecordRelationships: viewRecordRelationships,
      getIncluded: viewIncluded
    }) : null,
    createRouteContract: enabledOperations.has("create") ? createJsonApiResourceRouteContract({
      type: routeType,
      body: createBody,
      output: createOutput,
      outputKind: "record",
      successStatus: 201,
      includeValidation400: true,
      bodyRelationshipEntries: createBodyRelationships,
      outputAttributeExcludeKeys,
      outputRelationshipEntries: createOutputRelationships,
      mapRequestRelationships: createRequestRelationships,
      getRecordAttributes: createRecordAttributes,
      getRecordRelationships: createRecordRelationships,
      getIncluded: createIncluded
    }) : null,
    updateRouteContract: enabledOperations.has("update") ? createJsonApiResourceRouteContract({
      type: routeType,
      body: patchBody,
      output: patchOutput,
      outputKind: "record",
      includeValidation400: true,
      bodyRelationshipEntries: patchBodyRelationships,
      outputAttributeExcludeKeys,
      outputRelationshipEntries: patchOutputRelationships,
      mapRequestRelationships: patchRequestRelationships,
      getRecordAttributes: patchRecordAttributes,
      getRecordRelationships: patchRecordRelationships,
      getIncluded: patchIncluded
    }) : null,
    deleteRouteContract: enabledOperations.has("delete") ? createJsonApiResourceRouteContract({
      type: routeType,
      outputKind: "no-content",
      successStatus: 204
    }) : null,
    recordRouteParamsValidator
  });
}

export { createCrudJsonApiRouteContracts, resolveJsonApiRelationshipEntries };
