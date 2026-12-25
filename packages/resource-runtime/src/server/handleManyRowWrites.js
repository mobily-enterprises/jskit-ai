import { AsyncLocalStorage } from "node:async_hooks";
import diagnosticsChannel from "node:diagnostics_channel";
import { checkBlobValues } from "./handleBlobs.js";
import { lockModeOf } from "./handleLocks.js";
import { refuseConditions, requireConditionValues, requireUpsertRows, whereSelection } from "./handleGuards.js";
import { MANY_RETURNING, inputData, manyResult, pickReturning, upsertConflict } from "./handleRecords.js";
import { MANY_ROW_CHANNEL } from "./manyRowChannel.js";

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

// The selection write (patchWhere, deleteWhere) open in the current async context, whose statements it counts.
const openSelectionWrite = new AsyncLocalStorage();

// A statement with its values and the length of its id lists taken out, so each chunk's reads the same.
const statementShape = (sql) => sql.replace(/\$\d+/gu, "?").replace(/\(\s*\?(?:\s*,\s*\?)*\s*\)/gu, "(?)");

/**
 * Runs `write`, a patchWhere or deleteWhere, and answers its result with how many times it sent each statement
 * (its own and its transaction's, not other work's meanwhile). Only a flat-query test listening calls it.
 * @template T
 * @param {{ on: Function, off: Function }} knex The handle's Knex, which reports its transactions' statements too.
 * @param {string} operation
 * @param {() => Promise<T>} write
 * @returns {Promise<{ result: T, sent: Map<string, number> }>}
 */
async function countedSelectionWrite(knex, operation, write) {
  const call = Symbol(operation);
  const sent = new Map();
  const count = ({ sql }) => {
    if (openSelectionWrite.getStore() === call) {
      const shape = statementShape(String(sql));
      sent.set(shape, (sent.get(shape) || 0) + 1);
    }
  };
  knex.on("query", count);
  try {
    return { result: await openSelectionWrite.run(call, write), sent };
  } finally {
    knex.off("query", count);
  }
}

/**
 * Reports a selection write once it has run, when its rows are known: each statement it repeated, once per chunk of
 * its rows, is a pass over those rows in chunks, allowed one repeat per chunk after the first and no more, so a
 * statement it sent for each row still counts as growth.
 * @param {string} resource
 * @param {string} operation
 * @param {number} rows The rows it wrote.
 * @param {number | undefined} chunkSize
 * @param {Map<string, number>} sent
 */
function reportSelectionWrite(resource, operation, rows, chunkSize, sent) {
  const size = chunkSize || DEFAULT_CHUNK_SIZE;
  for (const times of sent.values()) {
    if (times > 1 && rows > size) {
      reportManyRow(resource, operation, Math.min(rows, times * size), size);
    }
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

/**
 * A handle's many-row writes: createMany and patchMany, given their rows, and patchWhere and deleteWhere, whose filters
 * select them. Each writes in chunks of `chunkSize` rows, runs its afterWrite hook as one-row writes do, and tells a
 * listening flat-query test how many rows it wrote (see MANY_ROW_CHANNEL).
 * @param {object} dependencies
 * @param {{ knex: { instance: any } }} dependencies.api The table's json-rest-api, whose Knex sends its statements.
 * @param {string} dependencies.name The resource's name.
 * @param {import("@jskit-ai/resource-core/shared/tableResource").TableResource} dependencies.resource
 * @param {{ afterWrite?: Function }} dependencies.hooks
 * @param {() => any} dependencies.jsonRest The table's json-rest-api resource.
 * @param {(options: object) => object} dependencies.contextOf The call's json-rest-api context, after its scope checks.
 * @param {(operation: string, options: object, run: Function, idsOf: Function) => Promise<any>} dependencies.hooked
 *   Runs a write with the handle's afterWrite hook, in one transaction with it.
 */
function createManyRowWrites({ api, name, resource, hooks, jsonRest, contextOf, hooked }) {
  /**
   * A many-row write. `rows` is how many rows createMany and patchMany were given; patchWhere and deleteWhere pass
   * null, as their selection finds their rows, so while a flat-query test listens they ask for at least the count and
   * report once written (see reportSelectionWrite).
   */
  function manyRowWrite(operation, rows, options, request) {
    requireChunkSize(name, operation, options.chunkSize);
    const returning = pickReturning(MANY_RETURNING, options.returning, "none", `${name}.${operation}()`);
    const counting = rows === null && diagnosticsChannel.channel(MANY_ROW_CHANNEL).hasSubscribers;
    const counted = counting && returning === "none" ? "count" : returning;
    const askFor = hooks.afterWrite && (counted === "none" || counted === "count") ? "ids" : counted;
    if (rows !== null) {
      reportManyRow(name, operation, rows, options.chunkSize);
    }
    const write = () => hooked(operation, options, (callOptions) => request(
      {
        returning: MANY_RETURNING[askFor],
        ...(options.chunkSize === undefined ? {} : { chunkSize: options.chunkSize }),
        transaction: callOptions.trx || undefined,
        ...(askFor === "records" ? { format: "plain" } : {})
      },
      contextOf(callOptions)
    ), (result) => manyResult(resource, result, "ids"));
    if (!counting) {
      return write().then((result) => manyResult(resource, result, returning));
    }
    return countedSelectionWrite(api.knex.instance, operation, write).then(({ result, sent }) => {
      reportSelectionWrite(name, operation, manyResult(resource, result, "count"), options.chunkSize, sent);
      return manyResult(resource, result, returning);
    });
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
   * The same changes to every record the filters select (the caller's own rows only): it reads the ids they select,
   * then writes them one UPDATE per chunk, each carrying the scope and filters, so a row gone meanwhile is skipped.
   * Empty filters change every row the caller owns, so they need `all: true`. `returning: "count"` answers how many changed. lockVersion is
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
    return manyRowWrite("patchWhere", null, options, (params, context) => jsonRest().patchWhere(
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
    return manyRowWrite("deleteWhere", null, options, ({ format: _format, ...params }, context) => jsonRest().deleteWhere(
      { ...params, ...selection },
      context
    ));
  }

  return Object.freeze({
    createMany,
    patchMany,
    patchWhere,
    deleteWhere
  });
}

export { createManyRowWrites };
