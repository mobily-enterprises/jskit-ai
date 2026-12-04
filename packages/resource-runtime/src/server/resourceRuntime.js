import { readOnlyQueryBuilder } from "json-rest-api";
import { toDatabaseDateTimeUtc } from "@jskit-ai/database-runtime/shared";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";
import { isTableResource } from "@jskit-ai/resource-core/shared/tableResource";
import { CHANGE_HORIZON_SCOPES } from "./changeHorizon.js";
import { callerOf, createSystemContext } from "./contexts.js";
import { DuplicateOwnerError } from "./errors.js";
import { callOptionsOf, filterJoinSources, joinSourceHooks } from "./filterJoinSources.js";
import { policyCallOptions } from "./handleTransactions.js";
import { createResourceHandle } from "./resourceHandle.js";
import { resourceScopeOptions } from "./resourceHost.js";

const DEFAULT_REQUEST_ROW_LIMIT = 10000;
const DEFAULT_SERVER_PAGE_SIZE = 1000;
// A row policy's `requires` when its feature was owned with none (a test's runtime.own(featureId, owns)).
const NO_REQUIRES = Object.freeze({});
const ENTRY_KEYS = Object.freeze(["resource", "rowPolicy", "hooks", "acceptsContributions", "normalizeId", "queryFields", "searchSchema"]);
// Every table resource's datetime-utc fields are written as UTC database date-times.
const WRITE_SERIALIZERS = Object.freeze({ "datetime-utc": toDatabaseDateTimeUtc });

/**
 * One `owns` entry as `{ resource, ...serverOnlyExtras }`.
 * @param {unknown} entry
 * @param {string} featureId
 */
function ownedEntry(entry, featureId) {
  const normalized = isTableResource(entry) ? { resource: entry } : entry;
  if (!isRecord(normalized) || !isTableResource(normalized.resource)) {
    throw new TypeError(`Feature "${featureId}" owns entries must be table resources or { resource, ...extras } with a table resource.`);
  }
  for (const key of Object.keys(normalized)) {
    if (!ENTRY_KEYS.includes(key)) {
      throw new TypeError(`Feature "${featureId}" owns entry for "${normalized.resource.name}" does not take "${key}"; it takes ${ENTRY_KEYS.join(", ")}.`);
    }
  }
  const hooks = normalized.hooks === undefined ? {} : normalized.hooks;
  if (!isRecord(hooks) || Object.keys(hooks).some((key) => key !== "afterWrite")) {
    throw new TypeError(`Feature "${featureId}" hooks for "${normalized.resource.name}" take only afterWrite.`);
  }
  // readable-check: allow method-probe - input validation: a row policy is the owner's optional function
  if (normalized.rowPolicy !== undefined && typeof normalized.rowPolicy !== "function") {
    throw new TypeError(`Feature "${featureId}" rowPolicy for "${normalized.resource.name}" must be a function.`);
  }
  return Object.freeze({
    ...normalized,
    hooks: Object.freeze({ ...hooks })
  });
}

/**
 * The filters of a resource's search that read another table: each `actualField` or `oneOf` path
 * "resource.field" (or "a.b.field", whose last resource holds the field), as { filter, tables, target, field }, where
 * `tables` names every resource the path joins and `target` the last.
 * @param {Record<string, any>} scopeOptions The resource's json-rest-api scope options.
 */
function crossTableFilters(scopeOptions) {
  const declared = [
    ...Object.entries(scopeOptions.searchSchema || {}),
    ...Object.entries(scopeOptions.schema || {}).filter(([, field]) => isRecord(field?.search)).map(([name, field]) => [name, field.search])
  ];
  return declared.flatMap(([filter, entry]) => [entry?.actualField, ...(Array.isArray(entry?.oneOf) ? entry.oneOf : [])]
    .filter((path) => typeof path === "string" && path.includes("."))
    .map((path) => {
      const segments = path.split(".");
      return { filter, tables: segments.slice(0, -1), target: segments.at(-2), field: segments.at(-1) };
    }));
}

// The calls a row policy makes on its query: where, andWhere and orWhere and their kin (whereIn, whereExists, whereNot,
// orWhereNull...). They replay inside one where group, where Knex compiles predicates only: a join there is dropped
// without a word, and the policy would no longer narrow the rows. Any other call is refused.
const POLICY_CALL = /^(?:where|andWhere|orWhere)/u;

/**
 * Applies one row policy, the owner's or a contribution, inside its own
 * parenthesised group, so whatever it writes (an orWhere among it) only narrows
 * the rows ownership and the other policies left.
 * The policy writes to a recorder; its calls replay inside `query.where(...)`. A call other than a where call (see
 * POLICY_CALL) throws a TypeError naming the policy, when the policy makes it.
 * @param {Function} policy
 * @param {Record<string, any>} args
 * @param {string} label The policy, for the message: its feature and the resource it narrows.
 */
async function applyGrouped(policy, args, label) {
  const calls = [];
  const recorder = new Proxy({}, {
    get(_target, method) {
      if (method === "then" || typeof method === "symbol") {
        return undefined;
      }
      if (!POLICY_CALL.test(method)) {
        return () => {
          throw new TypeError(
            `${label} calls query.${method}(), which a row policy cannot use: its calls run inside one where group, where ` +
              "Knex compiles predicates only and drops a join, so the policy would no longer narrow the rows. A row policy " +
              "narrows with where calls (where, andWhere, orWhere, whereIn, whereExists, whereNot and their kin). To narrow " +
              "through another table, tie a subquery to the row: query.whereExists(ownTable(name).select(1).join(...)" +
              ".whereColumn(...)), or the same over another owner's joinSource({ alias }, options)."
          );
        };
      }
      return (...callArgs) => {
        calls.push([method, callArgs]);
        return recorder;
      };
    }
  });
  const result = await policy({ ...args, query: recorder });
  if (result === true && calls.length > 0) {
    args.query.where(function contributedPredicates() {
      for (const [method, callArgs] of calls) {
        this[method](...callArgs);
      }
    });
  }
  return result;
}

/**
 * The resource runtime behind `runtime.resources`: features own their tables
 * through it (`own`), and a feature that declares a system scope gets its
 * system context factory from it (`declareSystemScope`).
 * @param {object} dependencies
 * @param {import("./types.js").RuntimeJsonRestApi} dependencies.api The host from createResourceHost.
 * @param {number} [dependencies.requestRowLimit] Rows queryAll() may read in a request context.
 * @param {number} [dependencies.serverPageSize] Page size of queryAll()'s reads.
 * @param {"server" | "database"} [dependencies.changeHorizonScope] Which open transactions a handle's changeHorizon()
 *   waits on: the server's (the default) or only this database's (DB_CHANGE_HORIZON=database; changeHorizon.js).
 */
function createResourceRuntime({
  api,
  requestRowLimit = DEFAULT_REQUEST_ROW_LIMIT,
  serverPageSize = DEFAULT_SERVER_PAGE_SIZE,
  changeHorizonScope = "server"
}) {
  if (!CHANGE_HORIZON_SCOPES.includes(changeHorizonScope)) {
    throw new TypeError(`createResourceRuntime's changeHorizonScope must be ${CHANGE_HORIZON_SCOPES.join(" or ")}; it is "${changeHorizonScope}".`);
  }
  const settings = Object.freeze({ requestRowLimit, serverPageSize, changeHorizonScope });
  /** @type {Map<string, { featureId: string, resource: object, acceptsContributions: boolean, contributions: Function[] }>} */
  const ownedByName = new Map();
  /** @type {Map<string, string>} */
  const ownerByTable = new Map();
  /** @type {Map<string, object>} Each owned table's handle, by resource name: a lock's include locks through it. */
  const handleByName = new Map();
  // Cross-table filters whose target table no feature owns yet: they are checked when its owner owns it.
  const pendingCrossTableFilters = [];
  /** @type {Map<string, string>} The system scope each feature declared. */
  const scopeByFeature = new Map();

  function claim(featureId, resource) {
    const tableOwner = ownerByTable.get(resource.tableName);
    if (tableOwner) {
      throw new DuplicateOwnerError(`Feature "${featureId}" owns table "${resource.tableName}", which feature "${tableOwner}" already owns. One table has one owner.`);
    }
    if (ownedByName.has(resource.name) || api.resources[resource.name]) {
      throw new DuplicateOwnerError(`Feature "${featureId}" owns resource "${resource.name}", a name another feature already registered.`);
    }
  }

  /**
   * The table resource a feature owns under `name`, or null: a handle shapes included records with it, and the CRUD
   * contracts check at boot what their includes list of it.
   * @param {string} name
   */
  function tableResource(name) {
    return ownedByName.get(name)?.resource ?? null;
  }

  /**
   * The handle of the table a feature owns under `name`, or null: a lock's include locks related records through it.
   * @param {string} name
   */
  function handleNamed(name) {
    return handleByName.get(name) ?? null;
  }

  // A SELECT-only builder over one of the feature's own tables, for a row policy's subqueries.
  function ownTableReader(featureId, db) {
    return function ownTable(name) {
      const owned = ownedByName.get(name);
      if (!owned || owned.featureId !== featureId) {
        throw new TypeError(`ownTable("${name}"): a row policy reads only its own feature's tables, which are ${[...ownedByName].filter(([, entry]) => entry.featureId === featureId).map(([ownedName]) => ownedName).join(", ")}.`);
      }
      return readOnlyQueryBuilder(db(owned.resource.tableName), { resourceType: name });
    };
  }

  // The owner's policy, then every contribution, each in its own group ANDed with ownership: a policy only narrows.
  // Each gets who the call runs for as `caller` (see callerOf), its one way to tell: json-rest-api's own `system` flag
  // is left out. Each gets the call's own options as `options`, `{ context, trx }` as the caller passed them, with the
  // transaction the read runs in when the caller named none (see policyCallOptions), to pass on to an owner it reads
  // (another owner's joinSource or handle call), never one built by hand. The owner's policy also gets the
  // owning feature's dependencies as `requires`; a contribution is a function its feature built in setup, with its own.
  function composedRowPolicy(featureId, entry, contributions, requires) {
    if (!entry.rowPolicy && !entry.acceptsContributions) {
      return undefined;
    }
    const resourceName = entry.resource.name;
    const labelOf = (policyFeatureId, policy, relation) =>
      `Feature "${policyFeatureId}" row policy ${policy.name ? `${policy.name} ` : ""}${relation} "${resourceName}"`;
    return async function ownedRowPolicy(jsonRestArgs) {
      const args = { ...jsonRestArgs, options: policyCallOptions(callOptionsOf(jsonRestArgs.context), jsonRestArgs.context) };
      delete args.system;
      const caller = callerOf(args.context);
      if (entry.rowPolicy) {
        const policyArgs = { ...args, caller, ownTable: ownTableReader(featureId, args.db), requires };
        const result = await applyGrouped(entry.rowPolicy, policyArgs, labelOf(featureId, entry.rowPolicy, "for"));
        if (result !== true) {
          return result;
        }
      }
      for (const contribution of contributions) {
        const policyArgs = { ...args, caller, ownTable: ownTableReader(contribution.featureId, args.db) };
        const result = await applyGrouped(contribution.policy, policyArgs, labelOf(contribution.featureId, contribution.policy, "contributed to"));
        if (result !== true) {
          return result;
        }
      }
      return true;
    };
  }

  function contributeRowPolicy(featureId, name, policy) {
    const owned = ownedByName.get(name);
    if (!owned) {
      throw new TypeError(`Feature "${featureId}" contributes a row policy to "${name}", which no feature owns.`);
    }
    if (!owned.acceptsContributions) {
      throw new TypeError(`Feature "${featureId}" contributes a row policy to "${name}", whose owner "${owned.featureId}" does not accept contributions.`);
    }
    if (typeof policy !== "function") {
      throw new TypeError(`Feature "${featureId}" row policy for "${name}" must be a function.`);
    }
    owned.contributions.push(Object.freeze({ featureId, policy }));
  }

  /**
   * Refuses, at startup, a cross-table filter json-rest-api would not search, or would search outside its owner's
   * consent. json-rest-api joins each table the path names as that table's own read in the caller's scope (its
   * ownership, its owner's row policy and the policies contributed to it), and searches only a field its owner declares
   * `indexed: true`, which it otherwise refuses only at the first query. Two tables no scope guards are refused here: a
   * `system` table, which only its owner's system context reads, joined into a table that is not `system` itself (a
   * request would read it), and a hidden field, whose value a filter would tell a caller who may not read it. A filter
   * whose tables no feature owns yet waits for them.
   * @param {ReadonlyArray<{ resource: Record<string, any> }>} entries The resources being owned now.
   * @param {ReadonlyArray<Record<string, any>>} scopes Their json-rest-api scope options, in the same order.
   */
  function checkCrossTableFilters(entries, scopes) {
    const owning = new Map(entries.map(({ resource }) => [resource.name, resource]));
    const resourceOf = (name) => owning.get(name) || ownedByName.get(name)?.resource;
    const filters = [
      ...pendingCrossTableFilters.splice(0),
      ...entries.flatMap(({ resource }, index) => crossTableFilters(scopes[index]).map((filter) => ({ ...filter, source: resource })))
    ];
    for (const filter of filters) {
      if (!filter.tables.every(resourceOf)) {
        pendingCrossTableFilters.push(filter);
        continue;
      }
      const { source, filter: name, target, field } = filter;
      const on = `Table resource "${source.name}" filters "${name}" on ${target}.${field}`;
      const instead = `filter on a field of "${source.name}", or have the owner of "${target}" answer the ids it matches ` +
        "(an owner API) and filter by them.";
      const system = filter.tables.find((table) => resourceOf(table).ownership === "system");
      if (system && source.ownership !== "system") {
        throw new TypeError(
          `${on}, which reads "${system}", a system table: only its owner's system context reads it, and the filter ` +
          `would read it in the caller's scope, a request's too. Make "${system}" a table the caller's scope guards, or ${instead}`
        );
      }
      const definition = resourceOf(target).schema?.[field];
      if (definition?.hidden === true) {
        throw new TypeError(
          `${on}, a field "${target}" hides: a filter on it would tell a caller who may not read it which rows hold a ` +
          `value. Filter on a field "${target}" shows, or ${instead}`
        );
      }
      if (definition?.indexed !== true) {
        throw new TypeError(
          `${on}, which "${target}" does not declare indexed: true. A cross-table filter reads another table by that field: ` +
          `give the field indexed: true and its column a database index, or filter on a field of "${source.name}".`
        );
      }
    }
  }

  /**
   * Registers the feature as the one owner of each resource and answers their
   * handles, by resource name. The answer's contributeRowPolicy(name, policy)
   * narrows another feature's resource whose owner accepts contributions.
   * @param {string} featureId
   * @param {ReadonlyArray<object>} owns
   * @param {{ requires?: Readonly<Record<string, unknown>> }} [options] The feature's dependencies, by local name, as its
   *   setup receives them (defineFeature passes them): each entry's rowPolicy receives them as `requires`.
   */
  async function own(featureId, owns, { requires = NO_REQUIRES } = {}) {
    const entries = owns.map((entry) => ownedEntry(entry, featureId));
    const names = new Set();
    for (const { resource } of entries) {
      if (names.has(resource.name)) {
        throw new DuplicateOwnerError(`Feature "${featureId}" lists resource "${resource.name}" twice.`);
      }
      names.add(resource.name);
      claim(featureId, resource);
    }
    const contributions = entries.map(() => []);
    // Filters that read other tables through their owners' join sources (see filterJoinSources.js).
    const searches = entries.map((entry) => filterJoinSources(featureId, entry.resource, entry.searchSchema));
    const scopes = entries.map((entry, index) => resourceScopeOptions(entry.resource, {
      writeSerializers: WRITE_SERIALIZERS,
      normalizeId: entry.normalizeId,
      rowPolicy: composedRowPolicy(featureId, entry, contributions[index], requires),
      searchSchema: searches[index].searchSchema,
      queryFields: entry.queryFields
    }));
    checkCrossTableFilters(entries, scopes);
    const handles = {};
    // A join source's picker gets the feature's dependencies and its own handles, built below before any read.
    const ownerOf = (pick) => pick({ requires, owned: handles });
    for (const [index, { declared }] of searches.entries()) {
      if (declared.length > 0) {
        scopes[index].hooks = joinSourceHooks({ resourceName: entries[index].resource.name, declared, ownerOf });
      }
    }
    for (const [index, entry] of entries.entries()) {
      const { resource } = entry;
      ownedByName.set(resource.name, {
        featureId,
        resource,
        acceptsContributions: entry.acceptsContributions === true,
        contributions: contributions[index]
      });
      ownerByTable.set(resource.tableName, featureId);
      await api.addResource(resource.name, scopes[index]);
      handles[resource.name] = createResourceHandle({ api, resource, hooks: entry.hooks, settings, resourceNamed: tableResource, handleNamed });
      handleByName.set(resource.name, handles[resource.name]);
    }
    Object.defineProperty(handles, "contributeRowPolicy", {
      value: (name, policy) => contributeRowPolicy(featureId, name, policy),
      enumerable: false
    });
    return Object.freeze(handles);
  }

  /** Every owned table, with its resource name and owning feature. */
  function ownedTables() {
    return [...ownedByName].map(([name, { featureId, resource }]) => Object.freeze({ name, tableName: resource.tableName, featureId }));
  }

  /**
   * Records that the feature works across every workspace and user, and answers its system context factory, the only
   * way to a system context: each call names its reason, so every place that skips the ownership scope says why. A
   * feature declares one scope; declaring it again answers another factory for it.
   * @param {string} featureId
   * @param {string} systemScope Why the feature works across every workspace and user.
   */
  function declareSystemScope(featureId, systemScope) {
    const scope = typeof systemScope === "string" ? systemScope.trim() : "";
    if (!scope) {
      throw new TypeError(`Feature "${featureId}" systemScope must say why it works across every workspace and user.`);
    }
    if (scopeByFeature.has(featureId) && scopeByFeature.get(featureId) !== scope) {
      throw new TypeError(`Feature "${featureId}" declares one system scope, and it already declared "${scopeByFeature.get(featureId)}".`);
    }
    scopeByFeature.set(featureId, scope);
    return function systemContext(reason) {
      if (typeof reason !== "string" || !reason.trim()) {
        throw new TypeError(`Feature "${featureId}" systemContext(reason) needs the reason this work reads or writes every workspace's rows.`);
      }
      return createSystemContext({ feature: featureId, systemScope: scope, reason: reason.trim() });
    };
  }

  /** Every feature that declared a system scope, with the scope. */
  function systemScopes() {
    return [...scopeByFeature].map(([featureId, systemScope]) => Object.freeze({ featureId, systemScope }));
  }

  return Object.freeze({
    own,
    ownedTables,
    tableResource,
    declareSystemScope,
    systemScopes
  });
}

export { DEFAULT_REQUEST_ROW_LIMIT, DEFAULT_SERVER_PAGE_SIZE, createResourceRuntime };
