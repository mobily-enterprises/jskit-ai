import diagnosticsChannel from "node:diagnostics_channel";
import { retryDeadlocks } from "@jskit-ai/database-runtime/shared";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";
import { readChangeHorizon } from "./changeHorizon.js";
import { createJsonRestContext } from "./contexts.js";
import { checkBlobReads, checkBlobValues, namedBlobs, refuseBlobsInJson } from "./handleBlobs.js";
import { createDistinctValues } from "./handleDistinctValues.js";
import { createEveryRowReads } from "./handleEveryRow.js";
import { createHiddenFieldReads, createJoinSource, markHandleFunctions } from "./handleHidden.js";
import { aggregateTransactionOf, createLockReads, lockModeOf } from "./handleLocks.js";
import { withCallOptions } from "./filterJoinSources.js";
import { requireHandleTransaction, trackHandleTransaction } from "./handleTransactions.js";
import { MANY_ROW_CHANNEL } from "./manyRowChannel.js";
import { findOrCreateRecord, lockOrCreate } from "./lockOrCreate.js";
import { valueOnlyRaw } from "./rawExpression.js";
import { GroupLimitError, PageSizeError, StaleRecordError, UnpagedQueryError } from "./errors.js";
import {
  formatOf, matchesNoRow, missingOf, passedOn, refuseConditions, refuseTransactionPlace, requireConditionValues, requireDefinedFilters, requireOwners,
  requireOnlyIfValue, requirePatchConditions, requireReadParams, requireUpsertRows, whereSelection
} from "./handleGuards.js";
import {
  aggregateMeasures,
  MANY_RETURNING,
  SINGLE_RETURNING,
  handleRecords,
  handleResult,
  idOf,
  inputData,
  manyResult,
  noRowsAggregate,
  aggregateAnswer,
  patchAnswer,
  pickReturning,
  quietCollections,
  readQueryParams,
  requestedFields,
  textList,
  upsertConflict
} from "./handleRecords.js";
import {
  returnBadRequestWhenJsonRestFieldsetInvalid,
  returnNullWhenJsonRestResourceMissing
} from "./resourceHost.js";

const DEFAULT_CHUNK_SIZE = 500;
// The fewest rows a many-row call's chunk holds. A smaller chunk sends a statement every few rows, as a loop of
// single-row writes does, and a flat-query check allows a many-row call's later chunks.
const MIN_CHUNK_SIZE = 100;
// Why a many-row patch refuses lockVersion: one version does not hold for many records.
const ONE_VERSION = "To change only the rows still at one version, give onlyIf the lock version field and that version; " +
  "to compare each record's own version, patch() it with its lockVersion.";

/**
 * Reports one many-row call while a flat-query test listens: its rows and chunk
 * size tell the test how many statements chunking adds, so a call over more rows
 * is not taken for N+1.
 * @param {string} resource
 * @param {string} operation
 * @param {number} rows
 * @param {number | undefined} chunkSize
 */
function reportManyRow(resource, operation, rows, chunkSize) {
  const channel = diagnosticsChannel.channel(MANY_ROW_CHANNEL);
  if (channel.hasSubscribers) {
    channel.publish(Object.freeze({
      resource,
      operation,
      rows,
      chunkSize: chunkSize || DEFAULT_CHUNK_SIZE
    }));
  }
}

// A many-row call's chunkSize, when given: a whole number of at least MIN_CHUNK_SIZE rows.
function requireChunkSize(name, operation, chunkSize) {
  if (chunkSize !== undefined && !(Number.isSafeInteger(chunkSize) && chunkSize >= MIN_CHUNK_SIZE)) {
    throw new TypeError(
      `${name}.${operation}() chunkSize is a whole number of at least ${MIN_CHUNK_SIZE} rows (${DEFAULT_CHUNK_SIZE} when left out): ` +
      "a smaller chunk sends a statement every few rows."
    );
  }
}

// Opens a transaction for work. When work throws, json-rest-api rolls the transaction back and the caller gets the
// error work threw, with its status and code, reporting the transaction's outcome ("rolledBack") as transactionOutcome
// (not enumerable, so its serialized form is unchanged; a frozen error cannot carry it): a caller that retries a lost
// race, such as one that turned a duplicate key into its own 409, sees that nothing was written. A failed write inside
// work (an error that reports a transactionOutcome, which said "pending") arrives as json-rest-api's RestApiWriteError,
// which reports the outcome after the rollback, as a failed commit does.
// Errors work threw that a transaction marked with its outcome: an enclosing transaction still passes them on as work's
// own, not as a failed write's.
const outcomeMarked = new WeakSet();

async function openTransaction(api, options, work) {
  let own = null;
  try {
    return await api.transaction(async (trx) => {
      trackHandleTransaction(trx);
      try {
        return await work(Object.freeze({ ...passedOn(options), trx }));
      } catch (error) {
        own = { error };
        throw error;
      }
    });
  } catch (error) {
    if (!own || error?.cause !== own.error || (own.error?.transactionOutcome !== undefined && !outcomeMarked.has(own.error))) {
      throw error;
    }
    if (Object.isExtensible(own.error)) {
      Object.defineProperty(own.error, "transactionOutcome", { value: error.transactionOutcome, configurable: true });
      outcomeMarked.add(own.error);
    }
    throw own.error;
  }
}

// A call's own format setting, for the handle's nested call that answers for it.
function formatSetting(options) {
  return options.format === undefined ? {} : { format: options.format };
}

// Whether the call runs inside a transaction (`options.trx` is set): the handle's own reader, never handed out.
function inTransaction(options) {
  return Boolean(options.trx);
}

// A write given no transaction owns one, so it is outermost and may run again.
function write(options, run) {
  return inTransaction(options) ? run() : retryDeadlocks(run);
}

/**
 * One owned table's handle: every read and write of the table, each applying
 * the scope of the call's `options.context` (ownership and row policy) and
 * joining `options.trx` when there is one. Handles answer records:
 * `{ id, ...fields }`, relationships as ids and included records nested.
 * `options.format: "jsonapi"` is the CRUD service's HTTP edge, which answers
 * JSON:API documents instead.
 * @param {object} dependencies
 * @param {import("./types.js").RuntimeJsonRestApi} dependencies.api
 * @param {import("@jskit-ai/resource-core/shared/tableResource").TableResource} dependencies.resource
 * @param {{ afterWrite?: (event: { operation: string, ids: string[], options: object }) => unknown }} dependencies.hooks
 * @param {{ requestRowLimit: number, serverPageSize: number }} dependencies.settings
 * @param {(name: string) => (import("@jskit-ai/resource-core/shared/tableResource").TableResource | null)} dependencies.resourceNamed
 *   The application's table resources by name, which shape included records.
 * @param {(name: string) => ({ lockMany: Function } | null)} dependencies.handleNamed Owned tables' handles, for a lock's include.
 */
function createResourceHandle({ api, resource, hooks, settings, resourceNamed, handleNamed }) {
  const name = resource.name;
  const lockVersionField = resource.lockVersionField || "";
  const quiet = { list: quietCollections(resource, "hydrateOnList"), view: quietCollections(resource, "hydrateOnView") };

  function jsonRest() {
    return api.resources[name];
  }

  /** @param {{ context?: object | null, trx?: object | null }} options The call's, which its join sources are built in. */
  function contextOf(options) {
    requireHandleTransaction(name, options);
    requireOwners(name, resource.ownership, options.context);
    return withCallOptions(createJsonRestContext(options.context), options);
  }

  // The fields a list or a one-record read names (see requestedFields).
  const readFields = (params, kind) => requestedFields(params, quiet[kind], () => jsonRest().vars.schemaInfo);
  // The hidden fields a plain read names, which json-rest-api leaves out (see handleHidden.js).
  const hiddenFields = createHiddenFieldReads({ resource, scopedQuery, column });
  // The table as a join source, with its visible columns only (see handleHidden.js).
  const joinSource = createJoinSource({ resource, jsonRest, scopedQuery, column });
  // lock, lockMany, lockWhere, lockPages and claim (see handleLocks.js).
  const { lock, lockMany, lockWhere, lockPages, claim } = createLockReads({ api, name, resource, jsonRest, readFields, contextOf, hiddenFields, handleNamed, resourceNamed, settings });

  /**
   * Runs work in the caller's transaction (`options.trx`), or in one it opens,
   * commits and, when the database aborts it as a deadlock victim, runs again
   * whole, up to three more times (a lock wait timeout is not retried). `work` receives the frozen options
   * it must pass to every call inside: the context and the transaction, and no setting of the caller's
   * (`returning`, `missing`, `format`...), which was for the call it was named on. When work throws, the caller gets work's
   * own error; a failed write inside it, or a failed commit, arrives as
   * json-rest-api's RestApiWriteError with the transaction's outcome.
   * Settings ride in options: `{ ...options, retry: false }` runs work once, for work that cannot be repeated (it calls a
   * provider); `{ ...options, outermost: true }` refuses a call inside a transaction, for work that must commit before
   * the caller goes on (mail sent after it, say); `{ ...options, joinOnly: true }` refuses a call outside one, for work
   * that must commit or roll back with its caller's (see refuseTransactionPlace).
   * @template T
   * @param {{ trx?: object | null, context?: object | null, retry?: boolean, outermost?: boolean, joinOnly?: boolean }} options
   * @param {(txOptions: Readonly<{ context?: object | null, trx: object }>) => Promise<T> | T} work
   * @returns {Promise<T>}
   */
  async function withTransaction(options, work, ...rest) {
    if (rest.length > 0) {
      throw new TypeError(`${name}.withTransaction() takes (options, work); settings ride in options: withTransaction({ ...options, retry: false }, work).`);
    }
    const { retry = true, outermost = false, joinOnly = false, ...callOptions } = options;
    requireHandleTransaction(name, callOptions);
    const joined = inTransaction(callOptions);
    refuseTransactionPlace(name, { outermost, joinOnly }, joined);
    if (joined) {
      return work(passedOn(callOptions));
    }
    const run = () => openTransaction(api, callOptions, work);
    return retry ? retryDeadlocks(run) : run();
  }

  // With an afterWrite hook, the write and the hook share one transaction, in the caller's scope. A context the table's
  // ownership refuses is refused before that transaction's BEGIN, as run() refuses it without a hook.
  async function hooked(operation, options, run, idsOf) {
    if (!hooks.afterWrite) {
      return write(options, () => run(options));
    }
    requireOwners(name, resource.ownership, options.context);
    return withTransaction(options, async (txOptions) => {
      const result = await run(txOptions);
      await hooks.afterWrite({ operation, ids: idsOf(result), options: txOptions });
      return result;
    });
  }

  /**
   * The largest page query() serves and the most groups one aggregate() answers (`request`), the page size of every-row
   * reads (`server`), and the most rows queryAll() and queryPages() read in a request context (`requestRows`).
   */
  function pageLimits() {
    return Object.freeze({
      request: jsonRest().vars.queryMaxLimit,
      server: settings.serverPageSize,
      requestRows: settings.requestRowLimit
    });
  }

  /**
   * One page of the records the filters match: `{ records, page: { size, hasMore, next } }`.
   * `page.size` is required and at most pageLimits().request. A scrolling list
   * passes the previous page's `next` as `page.after`; a numbered page passes
   * `page.number` (from 1), answered as `page: { size, number, hasMore, next }`
   * with `next` the following number. Either costs one statement, with no count.
   * @param {{ filters?: object, sort?: string | string[], include?: string | string[], fields?: string[] | object, page?: { size: number, after?: string, number?: number } }} [params]
   * @param {{ context?: object | null, trx?: object | null, format?: "jsonapi" }} [options]
   */
  async function query(params = {}, options = {}) {
    const format = formatOf(name, options);
    const read = { ...params, fields: readFields(params, "list") };
    const queryParams = readQueryParams(resource, read, { page: true, caller: "query" });
    const hidden = hiddenFields.named(params.fields, format);
    const blobs = namedBlobs(resource, params.fields, resourceNamed);
    if (format === "jsonapi") {
      refuseBlobsInJson(name, blobs);
    }
    const size = params.page?.size;
    if (size == null && format !== "jsonapi") {
      throw new UnpagedQueryError(name);
    }
    if (size != null && Number(size) > pageLimits().request) {
      throw new PageSizeError(name, size, pageLimits().request);
    }
    checkBlobReads(name, "query", blobs, Number(size));
    const context = contextOf(options);
    const payload = format !== "jsonapi" && matchesNoRow(params.filters, jsonRest().vars.schemaInfo)
      ? { data: [] }
      : await returnBadRequestWhenJsonRestFieldsetInvalid(() => jsonRest().query(
        {
          queryParams,
          transaction: options.trx || undefined,
          format
        },
        context
      ));
    if (format === "jsonapi") {
      return payload;
    }
    const pagination = payload.meta?.pagination;
    const hasMore = pagination?.hasMore === true;
    const number = params.page?.number;
    return Object.freeze({
      records: await hiddenFields.add(handleRecords(resource, payload.data, read, resourceNamed), hidden, options),
      page: Object.freeze(number === undefined
        ? { size: Number(size), hasMore, next: hasMore ? pagination.cursor?.next ?? null : null }
        : { size: Number(size), number, hasMore, next: hasMore ? number + 1 : null })
    });
  }

  // queryAll and queryPages (see handleEveryRow.js).
  const { queryAll, queryPages } = createEveryRowReads({ api, name, resource, jsonRest, readFields, contextOf, hiddenFields, settings, resourceNamed });
  // distinctValues (see handleDistinctValues.js).
  const distinctValues = createDistinctValues({ name, jsonRest, contextOf });

  /**
   * One record. A missing or hidden one throws json-rest-api's not-found error
   * (404 at the HTTP edge), or answers null with `missing: "skip"`.
   * @param {unknown} id
   * @param {{ include?: string | string[], fields?: string[] | object }} [params]
   * @param {{ context?: object | null, trx?: object | null, format?: "jsonapi", missing?: "throw" | "skip" }} [options]
   */
  async function get(id, params = {}, options = {}) {
    requireReadParams(name, params);
    const format = formatOf(name, options);
    const named = { ...params, fields: readFields(params, "view") };
    const hidden = hiddenFields.named(params.fields, format);
    const blobs = namedBlobs(resource, params.fields, resourceNamed);
    if (format === "jsonapi") {
      refuseBlobsInJson(name, blobs);
    }
    checkBlobReads(name, "get", blobs);
    const read = () => returnBadRequestWhenJsonRestFieldsetInvalid(() => jsonRest().get(
      {
        id,
        queryParams: readQueryParams(resource, named, { page: false, caller: "get" }),
        transaction: options.trx || undefined,
        format
      },
      contextOf(options)
    ));
    const result = missingOf(name, "get", options.missing) === "skip" ? await returnNullWhenJsonRestResourceMissing(read) : await read();
    return result === null ? null : hiddenFields.addOne(handleResult(resource, result, format, named, resourceNamed), hidden, options);
  }

  /**
   * Totals: `measures` ({ name: { count | countDistinct | sum | avg | min | max: field, where? } })
   * over the filtered rows, grouped by `groupBy` fields or date buckets. Answers the rows.
   * One statement answers at most pageLimits().request groups: a grouped aggregate without `page` answers every group
   * or, when there are more, throws GroupLimitError rather than answer part of them. `page: { size, number }` (number
   * from 1) answers one page of groups as query() does, `{ rows, page: { size, number, hasMore, next } }`: read the
   * next while `page.hasMore`. With `lockMode` the rows of one row of totals stay locked: see aggregateTransactionOf().
   * @param {{ measures: object, groupBy?: Array<string | object>, filters?: object, sort?: string[], page?: { size: number, number?: number } }} spec
   * @param {{ context?: object | null, trx?: object | null, lockMode?: "update" | "noKeyUpdate" | "share" }} [options]
   */
  async function aggregate({ measures, groupBy, filters, sort, page }, options = {}) {
    requireDefinedFilters(name, "aggregate", filters);
    if (page !== undefined && page?.size == null) {
      throw new TypeError(`${name}.aggregate() page needs size (at most pageLimits().request) and takes number from 1: page: { size, number }.`);
    }
    const transaction = aggregateTransactionOf(name, { groupBy, page }, options);
    const context = contextOf(options);
    if (matchesNoRow(filters, jsonRest().vars.schemaInfo)) {
      return aggregateAnswer(noRowsAggregate(measures, groupBy), page, false);
    }
    // json-rest-api pages grouped rows at its default page size when none is named, and says so only in meta.
    const groupLimit = page === undefined && Array.isArray(groupBy) && groupBy.length > 0 ? pageLimits().request : undefined;
    const result = await jsonRest().aggregate(
      {
        measures: aggregateMeasures(measures),
        ...(groupBy === undefined ? {} : { groupBy }),
        queryParams: {
          ...(filters === undefined ? {} : { filters }),
          ...(sort === undefined ? {} : { sort: textList(sort) }),
          ...(page === undefined ? {} : { page }),
          ...(groupLimit === undefined ? {} : { page: { size: groupLimit } })
        },
        ...transaction
      },
      context
    );
    if (groupLimit !== undefined && result.meta?.page?.hasMore === true) {
      throw new GroupLimitError(name, groupLimit);
    }
    return aggregateAnswer(result.data, page, result.meta?.page?.hasMore === true);
  }

  /**
   * Creates one record, stamping its owner from the context. `options.returning`:
   * "record" (default) reads it back, "id" answers its id, "none" nothing.
   * @param {Record<string, unknown>} attributes
   * @param {{ context?: object | null, trx?: object | null, returning?: "record" | "id" | "none", format?: "jsonapi" }} [options]
   */
  async function create(attributes, options = {}) {
    checkBlobValues(resource, [attributes]);
    const returning = pickReturning(SINGLE_RETURNING, options.returning, "record", `${name}.create()`);
    const format = formatOf(name, options);
    // An afterWrite hook needs the new id, so a create returning nothing still asks for it.
    const askFor = hooks.afterWrite && returning === "none" ? "id" : returning;
    const result = await hooked("create", options, (callOptions) => jsonRest().post(
      {
        data: inputData(resource, attributes, "create", options.context),
        returning: SINGLE_RETURNING[askFor],
        transaction: callOptions.trx || undefined,
        format
      },
      contextOf(callOptions)
    ), (created) => [String(idOf(created, format))]);
    if (returning === "none") {
      return undefined;
    }
    return returning === "id" ? idOf(result, format) : handleResult(resource, result, format);
  }

  /**
   * The record with `attributes.id`, created when it is missing (findOrCreateRecord).
   * @param {{ id: unknown } & Record<string, unknown>} attributes
   * @param {{ context?: object | null, trx?: object | null }} [options]
   */
  async function findOrCreate(attributes, options = {}) {
    checkBlobValues(resource, [attributes]);
    return findOrCreateRecord({ get, create }, attributes, passedOn(options));
  }

  // One row's UPDATE, where a missing or hidden row throws. An empty patch reads the record instead, unless it moves
  // the lock version on: a lockVersion patch always writes.
  async function patchRecord(id, attributes, options, returning, { advance = false } = {}) {
    const format = formatOf(name, options);
    if (Object.keys(attributes).length < 1 && !advance) {
      return patchAnswer(id, await get(id, {}, { ...passedOn(options), ...formatSetting(options) }), returning);
    }
    const result = await hooked("patch", options, (callOptions) => jsonRest().patch(
      {
        id,
        data: inputData(resource, attributes, "update", options.context),
        returning: SINGLE_RETURNING[returning],
        transaction: callOptions.trx || undefined,
        format
      },
      contextOf(callOptions)
    ), () => [String(id)]);
    return patchAnswer(id, returning === "record" ? handleResult(resource, result, format) : undefined, returning);
  }

  // patch() with missing: "skip": one UPDATE that carries the scope (and onlyIf), so a missing, hidden or changed row
  // is left alone, answers null and fails no transaction.
  async function patchIfPresent(id, attributes, options, returning, onlyIf) {
    if (formatOf(name, options) === "jsonapi") {
      throw new TypeError(`${name}.patch() with missing: "skip" answers records, not JSON:API documents.`);
    }
    if (Object.keys(attributes).length < 1) {
      // No change, so no UPDATE compares onlyIf: a read compares it in SQL instead (holdsOnlyIf).
      const holds = onlyIf === undefined || await holdsOnlyIf(id, onlyIf, options);
      const current = holds ? await get(id, {}, { ...passedOn(options), missing: "skip" }) : null;
      return current ? patchAnswer(id, current, returning) : null;
    }
    const full = returning === "record";
    const result = await hooked("patch", options, (callOptions) => jsonRest().patchMany(
      {
        data: [{ id, ...inputData(resource, attributes, "update", options.context) }],
        missing: "skip",
        ...(onlyIf === undefined ? {} : { onlyIf }),
        returning: full ? "full" : "minimal",
        transaction: callOptions.trx || undefined,
        ...(full ? { format: "plain" } : {})
      },
      contextOf(callOptions)
    ), (written) => manyResult(resource, written, "ids"));
    const [row] = manyResult(resource, result, full ? "records" : "ids");
    return row === undefined ? null : patchAnswer(id, row, returning);
  }

  /**
   * Patches one record and answers it (`returning`: "record", "id" or "none").
   * A missing or hidden record throws json-rest-api's not-found error (404 at
   * the HTTP edge); with `missing: "skip"` it answers null, in one UPDATE that
   * fails no transaction. `lockVersion` patches only while the record's
   * lockVersionField still holds it (StaleRecordError, 409, otherwise), locking
   * the row first; the lock version advances on every update. `onlyIf: { field:
   * value }` patches only while the stored values still equal these, and
   * answers null otherwise.
   * @param {unknown} id
   * @param {Record<string, unknown>} attributes
   * @param {{ context?: object | null, trx?: object | null, returning?: "record" | "id" | "none", lockVersion?: number, onlyIf?: Record<string, unknown>, missing?: "throw" | "skip", format?: "jsonapi" }} [options]
   */
  async function patch(id, attributes, options = {}) {
    if (!isRecord(attributes)) {
      throw new TypeError(`${name}.patch() takes attributes as an object.`);
    }
    // Before any statement: a lockVersion patch locks the row first, and an afterWrite hook opens a transaction.
    checkBlobValues(resource, [attributes]);
    requirePatchConditions(name, lockVersionField, attributes, options);
    const { lockVersion, onlyIf, missing: missingOption, ...callOptions } = options;
    const missing = missingOf(name, "patch", missingOption);
    const returning = pickReturning(SINGLE_RETURNING, callOptions.returning, "record", `${name}.patch()`);
    if (lockVersion === undefined && missing === "skip") {
      return patchIfPresent(id, attributes, callOptions, returning, onlyIf);
    }
    if (lockVersion === undefined && onlyIf === undefined) {
      return patchRecord(id, attributes, callOptions, returning);
    }
    // A lockVersion patch, or an onlyIf one with no changes, locks the row first, reading only the lock version; an onlyIf
    // one with changes locks it only when its UPDATE changed nothing. Either way a missing row throws. onlyIf is compared in
    // SQL (by the UPDATE or holdsOnlyIf), so a hidden field, which no read answers, compares too, and an id however given.
    const compared = lockVersion === undefined ? [] : [lockVersionField];
    const updateFirst = lockVersion === undefined && Object.keys(attributes).length > 0;
    return withTransaction(callOptions, async (transaction) => {
      // The patch's own format goes on to its write; work in a transaction receives only the context and transaction.
      const txOptions = { ...transaction, ...formatSetting(callOptions) };
      const patched = updateFirst ? await patchIfPresent(id, attributes, txOptions, returning, onlyIf) : null;
      const [current] = patched === null ? await lockMany([id], { ...transaction, missing, fields: compared }) : [];
      if (updateFirst || !current) {
        return patched;
      }
      if (lockVersion !== undefined && Number(current[lockVersionField]) !== lockVersion) {
        throw new StaleRecordError();
      }
      if (onlyIf !== undefined && Object.keys(attributes).length > 0) {
        return patchIfPresent(id, attributes, txOptions, returning, onlyIf);
      }
      if (onlyIf !== undefined && !(await holdsOnlyIf(id, onlyIf, transaction))) {
        return null;
      }
      return patchRecord(id, attributes, txOptions, returning, { advance: lockVersion !== undefined });
    });
  }

  /**
   * Deletes one record and answers its id. A missing or hidden record throws
   * json-rest-api's not-found error; with `missing: "skip"` it answers null, in
   * one DELETE that fails no transaction. It compares no lockVersion or onlyIf, and refuses them.
   * @param {unknown} id
   * @param {{ context?: object | null, trx?: object | null, missing?: "throw" | "skip" }} [options]
   */
  async function deleteRecord(id, options = {}) {
    refuseConditions(name, "delete", options, ["lockVersion", "onlyIf"],
      "To delete a record only while it holds some values, lock() it in withTransaction(), compare them, then delete it.");
    const { missing: missingOption, ...callOptions } = options;
    const format = formatOf(name, callOptions);
    if (missingOf(name, "delete", missingOption) === "skip") {
      const deleted = await hooked("delete", callOptions, (txOptions) => jsonRest().deleteMany(
        { ids: [id], missing: "skip", returning: "minimal", transaction: txOptions.trx || undefined },
        contextOf(txOptions)
      ), (result) => manyResult(resource, result, "ids"));
      return manyResult(resource, deleted, "ids").length > 0 ? id : null;
    }
    await hooked("delete", callOptions, (txOptions) => jsonRest().delete(
      {
        id,
        returning: "none",
        transaction: txOptions.trx || undefined,
        format
      },
      contextOf(txOptions)
    ), () => [String(id)]);
    return id;
  }

  function manyRowWrite(operation, rows, options, request) {
    requireChunkSize(name, operation, options.chunkSize);
    const returning = pickReturning(MANY_RETURNING, options.returning, "none", `${name}.${operation}()`);
    const askFor = hooks.afterWrite && (returning === "none" || returning === "count") ? "ids" : returning;
    reportManyRow(name, operation, rows, options.chunkSize);
    return hooked(operation, options, (callOptions) => request(
      {
        returning: MANY_RETURNING[askFor],
        ...(options.chunkSize === undefined ? {} : { chunkSize: options.chunkSize }),
        transaction: callOptions.trx || undefined,
        ...(askFor === "records" ? { format: "plain" } : {})
      },
      contextOf(callOptions)
    ), (result) => manyResult(resource, result, "ids")).then((result) => manyResult(resource, result, returning));
  }

  /**
   * Creates every row with one INSERT per chunk, all or nothing. `onConflict:
   * { keys, action: "ignore" | "merge", merge? }` upserts; the keys must include
   * the ownership fields, and merge is refused under a row policy. A table with
   * no owners and no row policy may key it on the id alone (`keys: ["id"]`).
   * `returning`: "none" (default), "ids", "records" or "count". lockVersion and onlyIf, which compare a stored
   * record, are refused.
   * @param {Array<Record<string, unknown>>} rows
   * @param {{ context?: object | null, trx?: object | null, returning?: "none" | "ids" | "records" | "count", onConflict?: object, chunkSize?: number }} [options]
   */
  async function createMany(rows, options = {}) {
    if (!Array.isArray(rows)) {
      throw new TypeError(`${name}.createMany() takes an array of rows.`);
    }
    checkBlobValues(resource, rows);
    refuseConditions(name, "createMany", options, ["lockVersion", "onlyIf"],
      "A create has no stored record to compare; onConflict says what happens to a record that exists.");
    if (options.onConflict) {
      requireUpsertRows(name, rows, options.onConflict, resource.idProperty);
    }
    return manyRowWrite("createMany", rows.length, options, (params, context) => jsonRest().postMany(
      { ...params, data: rows.map((row) => inputData(resource, row, "create", options.context)),
        ...(options.onConflict ? { onConflict: upsertConflict(resource, rows, options.onConflict, options.context, jsonRest().vars.schemaInfo.ownershipFields ?? []) } : {}) },
      context
    ));
  }

  /**
   * Patches each row's own changes into the record with its id: `[{ id, ...changes }]`,
   * one UPDATE per chunk. Ids the caller cannot see throw unless `missing: "skip"`;
   * `onlyIf` changes only rows whose stored values still equal it. lockVersion is refused (see ONE_VERSION).
   * @param {Array<Record<string, unknown> & { id: unknown }>} rows
   * @param {{ context?: object | null, trx?: object | null, returning?: "none" | "ids" | "records", onlyIf?: object, missing?: "throw" | "skip", chunkSize?: number }} [options]
   */
  async function patchMany(rows, options = {}) {
    if (!Array.isArray(rows)) {
      throw new TypeError(`${name}.patchMany() takes an array of { id, ...changes } rows.`);
    }
    checkBlobValues(resource, rows);
    refuseConditions(name, "patchMany", options, ["lockVersion"], ONE_VERSION);
    requireConditionValues(name, "patchMany", options, ["onlyIf"]);
    return manyRowWrite("patchMany", rows.length, options, (params, context) => jsonRest().patchMany(
      {
        ...params,
        data: rows.map(({ id, ...changes }) => ({ id, ...inputData(resource, changes, "update", options.context) })),
        ...(options.onlyIf ? { onlyIf: options.onlyIf } : {}),
        ...(options.missing ? { missing: options.missing } : {})
      },
      context
    ));
  }

  /**
   * The same changes to every record the filters select (the caller's own rows only), in one statement
   * that carries the scope and filters, so a row gone meanwhile is skipped. Empty filters change every
   * row the caller owns, so they need `all: true`. `returning: "count"` answers how many changed. lockVersion is
   * refused (see ONE_VERSION). `lockMode` is the row lock its selection takes before the write, as the locks take it
   * (see handleLocks.js).
   * @param {object} filters
   * @param {Record<string, unknown>} attributes
   * @param {{ context?: object | null, trx?: object | null, returning?: "none" | "ids" | "records" | "count", onlyIf?: object, all?: boolean, chunkSize?: number, lockMode?: "update" | "noKeyUpdate" }} [options]
   */
  async function patchWhere(filters, attributes, options = {}) {
    checkBlobValues(resource, [attributes]);
    refuseConditions(name, "patchWhere", options, ["lockVersion"], ONE_VERSION);
    requireConditionValues(name, "patchWhere", options, ["onlyIf"]);
    const selection = whereSelection(name, "patchWhere", filters, options);
    const mode = lockModeOf(name, "patchWhere", options.lockMode);
    return manyRowWrite("patchWhere", 0, options, (params, context) => jsonRest().patchWhere(
      { ...params, ...selection, ...mode, data: inputData(resource, attributes, "update", options.context),
        ...(options.onlyIf ? { onlyIf: options.onlyIf } : {}) },
      context
    ));
  }

  /**
   * Deletes every record the filters select (the caller's own rows only), as patchWhere selects them.
   * Empty filters delete every row the caller owns, so they need `all: true`. `returning: "count"`
   * answers how many it deleted, with no ids read back. lockVersion and onlyIf are refused: the filters are what
   * it compares, on each row once it holds the row's lock.
   * @param {object} filters
   * @param {{ context?: object | null, trx?: object | null, returning?: "none" | "ids" | "count", all?: boolean, chunkSize?: number }} [options]
   */
  async function deleteWhere(filters, options = {}) {
    refuseConditions(name, "deleteWhere", options, ["lockVersion", "onlyIf"],
      "Put the values the rows must hold in its filters: it compares them on each row it deletes.");
    if (options.returning === "records") {
      throw new TypeError(`${name}.deleteWhere() returning is "none", "ids" or "count".`);
    }
    const selection = whereSelection(name, "deleteWhere", filters, options);
    return manyRowWrite("deleteWhere", 0, options, ({ format: _format, ...params }, context) => jsonRest().deleteWhere(
      { ...params, ...selection },
      context
    ));
  }

  // Runs work on the record with row.id, locked, creating it first when missing (see lockOrCreate.js).
  async function lockOrCreateRecord(row, options, work) {
    checkBlobValues(resource, [row]);
    return lockOrCreate({ name, withTransaction, lock, createMany }, row, options, work);
  }

  /**
   * `{ query }`: a SELECT-only Knex builder on the table, with ownership, the row
   * policy and the filters applied, for a report the resource cannot express.
   * (A builder is thenable, so it comes wrapped.) `purpose` is "report" (default),
   * "bulk-write", "lock" or "claim".
   * @param {{ filters?: object, alias?: string, purpose?: string }} [params]
   * @param {{ context?: object | null, trx?: object | null }} [options]
   */
  async function scopedQuery(params = {}, options = {}) {
    requireDefinedFilters(name, "scopedQuery", params.filters);
    return jsonRest().scopedQuery({ ...params, transaction: options.trx || undefined }, contextOf(options));
  }

  /**
   * Whether the caller's record with this id holds every value onlyIf names, compared in SQL as the UPDATE of a patch
   * with changes compares them (json-rest-api's patchMany), so a hidden field, which no read answers, compares too, and
   * an id compares however the caller gives it. onlyIf names the fields that UPDATE takes: stored fields other than the
   * id, each with a scalar, a Date or null.
   * @param {unknown} id
   * @param {Record<string, unknown>} onlyIf
   * @param {{ context?: object | null, trx?: object | null }} options
   */
  async function holdsOnlyIf(id, onlyIf, options) {
    const { schemaStructure } = jsonRest().vars.schemaInfo;
    const adapter = api.knex.helpers.getStorageAdapter(name);
    let { query } = await scopedQuery({ filters: { id: [id] } }, options);
    for (const [field, value] of Object.entries(onlyIf)) {
      requireOnlyIfValue(name, schemaStructure, field, value);
      query = value === null ? query.whereNull(column(field)) : query.where(column(field), adapter.translateFilterValue(field, value));
    }
    return (await query.first(column("id"))) !== undefined;
  }

  /**
   * A field's storage column, qualified by the table or the given alias.
   * @param {string} field
   * @param {string} [alias]
   */
  function column(field, alias = resource.tableName) {
    const adapter = api.knex.helpers.getStorageAdapter(name);
    const storageColumn = field === "id" ? adapter.getIdColumn() : adapter.translateColumn(field);
    return alias ? `${alias}.${storageColumn}` : storageColumn;
  }

  /**
   * One SQL expression for a scoped query or a write's value: a literal string,
   * with its values (and its identifiers, as `??` with column()) given as
   * bindings. It is a value only: awaiting it, or running it any other way, throws.
   * @param {string} sql
   * @param {unknown[]} [bindings]
   */
  function raw(sql, bindings, ...rest) {
    return valueOnlyRaw(`${name}.raw()`, api.knex.instance, [sql, bindings, ...rest]);
  }

  /**
   * PostgreSQL's snapshot horizon, as decimal text, in the caller's transaction when there is one (see readChangeHorizon).
   * @param {{ context?: object | null, trx?: object | null }} [options]
   */
  async function changeHorizon(options = {}) {
    contextOf(options);
    return readChangeHorizon(name, options.trx || api.knex.instance, settings.changeHorizonScope);
  }

  markHandleFunctions({ scopedQuery, withTransaction, lockOrCreate: lockOrCreateRecord });
  return Object.freeze({
    name,
    pageLimits,
    withTransaction,
    query,
    queryAll,
    queryPages,
    get,
    aggregate,
    distinctValues,
    create,
    findOrCreate,
    patch,
    delete: deleteRecord,
    createMany,
    patchMany,
    patchWhere,
    deleteWhere,
    lock,
    lockMany,
    lockWhere,
    lockPages,
    lockOrCreate: lockOrCreateRecord,
    claim,
    changeHorizon,
    scopedQuery,
    joinSource,
    column,
    raw
  });
}

export { MANY_ROW_CHANNEL, createResourceHandle };
