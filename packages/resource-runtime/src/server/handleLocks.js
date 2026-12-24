import { RestApiLockOutsideTransactionError } from "json-rest-api";
import { detectDialectFromClient } from "@jskit-ai/database-runtime/shared";
import { isJobContext } from "./contexts.js";
import { RowLimitError } from "./errors.js";
import { checkBlobReads, namedBlobs } from "./handleBlobs.js";
import { missingOf, requireDefinedFilters } from "./handleGuards.js";
import { defaultFieldList, handleRecords, includedRelationships, sparseFieldset, textList } from "./handleRecords.js";
import { resolveJsonRestCollectionRelationships } from "./jsonRestValues.js";

// The row lock a locking read takes. "update" (the default) is FOR UPDATE. "noKeyUpdate" is PostgreSQL's FOR NO KEY
// UPDATE, which still keeps every other lock and write of the row out but lets other transactions insert rows that
// reference it (a foreign key's check takes FOR KEY SHARE); MySQL, MariaDB and SQLite have no weaker exclusive lock and
// lock as for "update".
const LOCK_MODES = Object.freeze(["update", "noKeyUpdate"]);
// lock, lockMany, lockWhere and a locking aggregate() also take "share": FOR SHARE (LOCK IN SHARE MODE on MySQL and
// MariaDB), which other reads and shared locks pass and writes and exclusive locks wait for, for a read check whose rows
// must not change until the transaction ends. A row held shared is never written in the same transaction: two
// transactions that each hold it shared and then write it deadlock.
const SHARED_LOCK_MODES = Object.freeze([...LOCK_MODES, "share"]);
// Why the methods that take or write their rows refuse "share".
const NO_SHARE = Object.freeze({
  claim: "a claimed row is taken to be worked on, and a shared lock would let another worker claim it too",
  patchWhere: "it writes the rows it selects, and two transactions that each hold a row shared and then write it deadlock",
  lockOrCreate: "its work writes the record it locks, and two transactions that each hold it shared and then write it deadlock"
});

/**
 * json-rest-api's lock mode for a locking read: none when the call names none, so json-rest-api takes its default.
 * Another value is a TypeError naming the handle method, before anything runs: "share" too for claim, patchWhere and
 * lockOrCreate, which take or write their rows.
 * @param {string} name The resource's name.
 * @param {string} caller The handle method, for the message.
 * @param {unknown} lockMode
 */
function lockModeOf(name, caller, lockMode) {
  if (lockMode === undefined) {
    return {};
  }
  const refusal = Object.hasOwn(NO_SHARE, caller) ? NO_SHARE[/** @type {keyof typeof NO_SHARE} */ (caller)] : null;
  if (lockMode === "share" && refusal) {
    throw new TypeError(`${name}.${caller}() takes lockMode "update" (the default) or "noKeyUpdate", not "share": ${refusal}.`);
  }
  if (!(refusal ? LOCK_MODES : SHARED_LOCK_MODES).includes(/** @type {string} */ (lockMode))) {
    const modes = refusal ? '"update" (the default) or "noKeyUpdate"' : '"update" (the default), "noKeyUpdate" or "share"';
    throw new TypeError(`${name}.${caller}() lockMode is ${modes}. Received: ${JSON.stringify(lockMode)}`);
  }
  return { lockMode };
}

/**
 * The transaction of an aggregate() read, `{ transaction }`, with its lock when `options.lockMode` names one: then it reads
 * one row of totals with that row lock on the rows they read, held until the transaction ends, for a save that checks a
 * count or sum that must stay as read, and no row is read into the application however many there are. "share" lets
 * other transactions' checks share the rows while their writes wait; "update" or "noKeyUpdate" hold them exclusively. An
 * insert of a new matching row waits on MySQL and MariaDB (InnoDB locks the index range) and goes on on PostgreSQL. With
 * a lock mode, groupBy and page are a TypeError and a call outside a transaction is RestApiLockOutsideTransactionError
 * (json-rest-api refuses it too, but filters that match no row answer without asking it), before any statement.
 * @param {string} name The resource's name.
 * @param {{ groupBy?: unknown, page?: unknown }} spec The aggregate's groupBy and page.
 * @param {{ trx?: object | null, lockMode?: unknown }} options
 * @returns {{ transaction: object | undefined, lockMode?: string }}
 */
function aggregateTransactionOf(name, { groupBy, page }, options) {
  const mode = lockModeOf(name, "aggregate", options.lockMode);
  if (mode.lockMode !== undefined && ((Array.isArray(groupBy) && groupBy.length > 0) || page !== undefined)) {
    throw new TypeError(
      `${name}.aggregate() with lockMode reads one row of totals and takes no groupBy or page: total each group with a ` +
        'measure with a where ({ open: { count: "*", where: { status: "open" } } }), or lock the rows with lockWhere().'
    );
  }
  if (mode.lockMode !== undefined && !options.trx) {
    throw new RestApiLockOutsideTransactionError({ resourceType: name, operation: "aggregate" });
  }
  return { ...mode, transaction: options.trx || undefined };
}

// The most rows one read of the locked rows' links names, as the lock itself reads its ids in chunks of 1,000.
const LINKS_PER_READ = 1000;

/**
 * The most ids one read of the locked rows' links names: LINKS_PER_READ, and on MariaDB fewer than the server's
 * in_predicate_conversion_threshold, which json-rest-api reads as it starts. MariaDB turns an IN list that long into a
 * join, which a locking read may plan through other rows than the listed ones, and lock them too.
 * @param {{ knex: { capabilities?: { dbInfo?: { inPredicateConversionThreshold?: number } } } }} api
 */
function linksPerRead(api) {
  const threshold = api.knex.capabilities?.dbInfo?.inPredicateConversionThreshold;
  return Number.isSafeInteger(threshold) && threshold > 1 ? Math.min(LINKS_PER_READ, threshold - 1) : LINKS_PER_READ;
}

// The most rows a page of lockPages() locks: json-rest-api's most for one lockWhere.
const MAX_LOCK_PAGE = 1000;

/**
 * The relationships a locking read includes, each a belongs-to field of the resource named by its relationship (`as`,
 * or the field's own name): `{ relationshipName, field, target, below }`, `below` the include paths under it. A lock
 * includes the records its rows name, each locked after them; a collection, or a name that is no belongs-to
 * relationship, is a TypeError before anything runs.
 * @param {{ name: string, schema: Record<string, any> }} resource
 * @param {string} caller The handle method, for the message.
 * @param {unknown} include
 */
function lockedIncludes(resource, caller, include) {
  const links = new Map(Object.entries(resource.schema)
    .filter(([, definition]) => typeof definition?.belongsTo === "string")
    .map(([field, definition]) => [definition.as || field, { field, target: definition.belongsTo }]));
  return [...includedRelationships(include)].map(([relationshipName, below]) => {
    const link = links.get(relationshipName);
    if (!link) {
      throw new TypeError(
        `${resource.name}.${caller}() includes "${relationshipName}", which is no belongs-to relationship of ` +
          `${resource.name}: a lock includes only the records its rows name, and locks each of them after its rows. ` +
          "Lock a collection's rows with that table's own lockWhere() in the same transaction."
      );
    }
    return Object.freeze({
      relationshipName,
      ...link,
      below
    });
  });
}

/**
 * A handle's locking reads: lock, lockMany, lockWhere, lockPages and claim. Each needs the
 * caller's transaction (`options.trx`), locks only rows the caller may see, and
 * reads the fields `options.fields` names, or every field a one-record read
 * answers, so a belongs-to field left out costs no check that its related
 * record is visible. `include` names belongs-to relationships whose records the
 * lock locks too, after its own rows (see withLockedIncludes).
 * @param {object} dependencies
 * @param {{ knex: { instance: any, helpers: { getStorageAdapter(scopeName: string): any }, capabilities?: { dbInfo?: { inPredicateConversionThreshold?: number } } } }} dependencies.api
 *   The table's json-rest-api host, whose storage adapter names the table's columns and whose capabilities name the
 *   database server's limits.
 * @param {string} dependencies.name The resource's name.
 * @param {{ name: string, tableName: string, schema: Record<string, any> }} dependencies.resource
 * @param {() => Record<string, any>} dependencies.jsonRest The table's json-rest-api resource.
 * @param {(params: { fields?: unknown }, kind: "view") => unknown} dependencies.readFields The fields a read names.
 * @param {(options: object) => object} dependencies.contextOf The call's json-rest-api context, after its scope checks.
 * @param {import("./types.js").HiddenFieldReads} dependencies.hiddenFields The hidden
 *   fields `options.fields` names, read after the lock.
 * @param {(name: string) => ({ lockMany: Function } | null)} dependencies.handleNamed The handles of the application's
 *   owned tables by resource name, which lock included records.
 * @param {(name: string) => ({ schema: Record<string, any>, relationships?: Record<string, any> } | null)} dependencies.resourceNamed
 *   The application's table resources by name, whose collections an included record leaves out.
 * @param {{ requestRowLimit: number }} dependencies.settings The most rows lockPages() locks in a request context.
 */
function createLockReads({ api, name, resource, jsonRest, readFields, contextOf, hiddenFields, handleNamed, resourceNamed, settings }) {
  /**
   * The collections of a related table an included record leaves out, as a read's include does (see handleRecord):
   * every one it does not include itself.
   * @param {string} target
   * @param {string[]} below The include paths under the relationship.
   */
  function collectionsLeftOut(target, below) {
    const included = includedRelationships(below);
    return Object.keys(resolveJsonRestCollectionRelationships(resourceNamed(target))).filter((relationshipName) => !included.has(relationshipName));
  }

  /**
   * The fields a locking read with includes names: the caller's own, or every field a one-record read answers, less
   * the included relationships, whose links withLockedIncludes reads itself.
   * @param {unknown} fields
   * @param {ReadonlyArray<{ relationshipName: string, field: string }>} includes
   */
  function fieldsBeside(fields, includes) {
    const left = new Set(includes.flatMap(({ relationshipName, field }) => [relationshipName, field]));
    const named = fields === undefined ? defaultFieldList(jsonRest().vars.schemaInfo) : fields;
    return Array.isArray(named) ? named.filter((field) => !left.has(field)) : named;
  }

  /**
   * The locked rows' links as the database holds them now, `{ [field]: id | null }` by row id, for the belongs-to
   * fields named: on MySQL and MariaDB a locking read (FOR SHARE, of rows this transaction already holds), which sees
   * them as locked whatever snapshot the transaction's plain reads keep; elsewhere a plain read, which sees them too.
   * The rows are the lock's own, so its scope already applied: only their links are read. The locking read goes
   * through the primary key (FORCE INDEX), in id lists MariaDB keeps as lists (see linksPerRead), so it examines, and
   * holds, those rows alone: left to choose, the optimizer reads a list that names much of the table by scanning the
   * whole table, and InnoDB then holds every row it passed, every owner's, until the transaction ends.
   * @param {string[]} ids
   * @param {string[]} fields
   * @param {{ trx: any }} options
   */
  async function currentLinks(ids, fields, options) {
    const links = new Map();
    for (const [id, row] of await currentRows(ids, fields, options)) {
      links.set(id, Object.fromEntries(fields.map((field) => [field, row[field] == null ? null : String(row[field])])));
    }
    return links;
  }

  /**
   * The locked rows' stored values of `fields`, `{ id, [field]: value }` by row id, read as currentLinks reads links:
   * on MySQL and MariaDB a locking read through the primary key, which sees the rows as locked; elsewhere a plain read.
   * A lock reads its hidden fields with it, so a row committed after the transaction's first plain read is answered
   * with its committed values, never left out or answered with older ones.
   * @param {unknown[]} ids
   * @param {string[]} fields
   * @param {{ trx: any }} options
   * @returns {Promise<Map<string, Record<string, unknown>>>}
   */
  async function currentRows(ids, fields, options) {
    const adapter = api.knex.helpers.getStorageAdapter(name);
    const idColumn = adapter.getIdColumn();
    const locking = detectDialectFromClient(options.trx) === "mysql";
    const table = locking && !adapter.isCanonical()
      ? options.trx.raw("?? force index (primary)", [resource.tableName])
      : resource.tableName;
    const perRead = locking ? linksPerRead(api) : LINKS_PER_READ;
    const rows = new Map();
    for (let start = 0; start < ids.length; start += perRead) {
      const part = ids.slice(start, start + perRead).map((id) => adapter.translateFilterValue("id", String(id)));
      const read = options.trx.from(table)
        .whereIn(idColumn, part)
        .select({ id: idColumn, ...Object.fromEntries(fields.map((field) => [field, adapter.translateColumn(field)])) });
      for (const row of await (locking ? read.forShare() : read)) {
        rows.set(String(row.id), row);
      }
    }
    return rows;
  }

  /**
   * The locked records with each included record locked and nested under its relationship, as a read's include
   * nests it: through the related table's own handle (its scope, its row policy, its hidden fields), in id order,
   * after the lock's rows, with `missing: "skip"`, in the call's lock mode, each included type once however many rows
   * name it, and the paths below it included the same way. The links come from currentLinks, so a record committed
   * after the transaction's first plain read is found and locked. A link to a record the caller may not see reads as
   * a read's does: the belongs-to field null, the relationship undefined.
   * @param {Array<Record<string, any>>} records
   * @param {ReadonlyArray<{ relationshipName: string, field: string, target: string, below: string[] }>} includes
   * @param {{ context?: object | null, trx: any, lockMode?: string }} options
   */
  async function withLockedIncludes(records, includes, options) {
    if (records.length < 1) {
      return records;
    }
    const links = await currentLinks(records.map(({ id }) => String(id)), includes.map(({ field }) => field), options);
    const answered = records.map((record) => ({ ...record }));
    for (const { relationshipName, field, target, below } of includes) {
      const handle = handleNamed(target);
      if (!handle) {
        throw new TypeError(`${name} includes "${relationshipName}" from "${target}", which no feature owns.`);
      }
      const linked = (record) => links.get(String(record.id))?.[field] ?? null;
      const ids = [...new Set(answered.map(linked).filter((id) => id !== null))];
      const locked = ids.length < 1 ? [] : await handle.lockMany(ids, {
        context: options.context,
        trx: options.trx,
        missing: "skip",
        ...(options.lockMode === undefined ? {} : { lockMode: options.lockMode }),
        ...(below.length > 0 ? { include: below } : {})
      });
      const leftOut = collectionsLeftOut(target, below);
      const byId = new Map(locked.map((record) => {
        const shaped = { ...record };
        for (const relationshipName of leftOut) {
          delete shaped[relationshipName];
        }
        return [String(record.id), shaped];
      }));
      // As a read answers it: a record it may not see, or none, leaves the link null and the relationship undefined.
      for (const record of answered) {
        const related = byId.get(String(linked(record)));
        if (relationshipName !== field) {
          record[field] = related === undefined ? null : String(related.id);
        }
        record[relationshipName] = related;
      }
    }
    return answered;
  }

  // A locking read (json-rest-api's lockByIds, lockWhere or claim) of the fields options.fields names, as records, in the
  // lock mode options.lockMode names, with the records `include` names locked after it. `caller` is the handle method,
  // for the messages.
  async function lockRead(caller, method, read, options, include = options.include) {
    const includes = lockedIncludes(resource, caller, include);
    // lock() and lockMany() hold their ids' blobs, lockWhere() and claim() any number of rows, so they name none.
    checkBlobReads(name, caller, namedBlobs(resource, options.fields, () => null), method === "lockByIds" ? read.ids.length : Infinity);
    const mode = lockModeOf(name, caller, options.lockMode);
    const hidden = hiddenFields.named(options.fields, "plain");
    const named = readFields({ fields: options.fields }, "view");
    const fields = includes.length > 0 ? fieldsBeside(named, includes) : named;
    const { data } = await jsonRest()[method]({
      ...read,
      ...mode,
      transaction: options.trx,
      format: "plain",
      ...(fields ? { queryParams: { fields: sparseFieldset(resource, fields) } } : {})
    }, contextOf(options));
    // The hidden fields are read as the rows were locked (currentRows): a plain read would see the transaction's
    // snapshot on MySQL and MariaDB, which may predate a row the lock holds.
    const records = await hiddenFields.add(handleRecords(resource, data, { fields }), hidden, options, currentRows);
    return includes.length > 0 ? withLockedIncludes(records, includes, options) : records;
  }

  /**
   * Locks the visible rows among the ids, in id order, and answers them; hidden or missing ids throw, or are
   * left out with `missing: "skip"`. MySQL locks every listed id, a hidden one too: take ids from scoped reads.
   * `fields` names the fields the lock reads, so a belongs-to field left out costs no check that its related
   * record is visible; without it every field is read. `lockMode: "noKeyUpdate"` takes PostgreSQL's FOR NO KEY
   * UPDATE, so other transactions may still insert rows that reference the locked ones (see LOCK_MODES), and
   * `lockMode: "share"` a shared lock, which other reads and shared locks pass, for rows this transaction only reads.
   * `include` names belongs-to relationships whose records are locked after the rows, through their own tables'
   * handles, and nested as a read's include nests them (see withLockedIncludes).
   * @param {unknown[]} ids
   * @param {{ context?: object | null, trx: object, missing?: "throw" | "skip", fields?: string[], lockMode?: "update" | "noKeyUpdate" | "share", include?: string | string[] }} options
   */
  async function lockMany(ids, options) {
    return lockRead("lockMany", "lockByIds", { ids, ...(options.missing ? { missing: options.missing } : {}) }, options);
  }

  // lockMany for lock(): its messages name lock().
  function lockOne(id, options) {
    return lockRead("lock", "lockByIds", { ids: [id], ...(options.missing ? { missing: options.missing } : {}) }, options);
  }

  /**
   * Locks the record's row until the transaction ends and answers it as the
   * lock saw it. Needs options.trx. A missing or hidden record throws
   * json-rest-api's not-found error, or answers null with `missing: "skip"`.
   * `fields` reads only the fields the work needs, and `lockMode` picks the lock (see lockMany).
   * @param {unknown} id
   * @param {{ context?: object | null, trx: object, missing?: "throw" | "skip", fields?: string[], lockMode?: "update" | "noKeyUpdate" | "share", include?: string | string[] }} options
   */
  async function lock(id, options) {
    missingOf(name, "lock", options.missing);
    const [record] = await lockOne(id, options);
    return record ?? null;
  }

  /**
   * Locks the caller's rows the filters select until the transaction ends and answers them; it waits for
   * transactions holding them, so a row that starts to match meanwhile is locked too. At most 1,000 rows
   * (RestApiRowLimitError past that). It does not lock rows inserted later: unique numbers take a unique index, or a
   * counter row taken with lock(). On MySQL it needs an index starting with the ownership columns (no owners: with a
   * filtered column), or it refuses.
   * Without `sort` or `limit` it locks in id order, on MySQL and MariaDB in the order of that index. `sort` (stored
   * fields, "-" for descending) locks and answers the rows in that order, then by id, so every writer that locks
   * them takes them in one order; `limit` locks only the first `limit` of them (1 to 1,000), by `sort` or else by
   * id: `limit: 1` locks one row by a unique key in one statement, as lock(id) does. On MySQL and MariaDB either
   * needs an index that reads in that order: after the ownership columns and the filters' single-value equalities,
   * the sort's columns.
   * `fields` reads only the fields the work needs, and `lockMode` picks the lock (see lockMany).
   * @param {object} filters
   * @param {{ context?: object | null, trx: object, fields?: string[], lockMode?: "update" | "noKeyUpdate" | "share", include?: string | string[], sort?: string | string[], limit?: number }} options
   */
  async function lockWhere(filters, options) {
    requireDefinedFilters(name, "lockWhere", filters);
    return lockRead("lockWhere", "lockWhere", {
      filters,
      ...(options.sort === undefined ? {} : { sort: textList(options.sort) }),
      ...(options.limit === undefined ? {} : { limit: options.limit })
    }, options);
  }

  /**
   * Locks every row the filters select, as lockWhere locks them, a page at a time: `for await (const records of
   * lockPages(filters, txOptions))`. Each page is one locking read of up to `pageSize` rows (1 to 1,000, the
   * default) in id order, after the last id of the page before, locked until the transaction ends. A locking read
   * sees the latest committed rows whatever the transaction's snapshot, so this reads more rows than one lockWhere
   * locks as they stand now, also inside a transaction that has already read plainly (MySQL and MariaDB keep the
   * snapshot of a transaction's first plain read). The pages are locked one after another, and PostgreSQL keeps no
   * new row out of a page already locked: when the whole set must stay as read until commit, every writer of those
   * rows first locks one row that governs them (their parent, say), and so does this work, before it reads. On MySQL
   * and MariaDB it needs an index that reads in id order after the ownership columns and the filters' single-value
   * equalities. In a request it throws RowLimitError past the request row limit, as queryPages() does; background
   * work locks without one. `take`, as queryAll()'s, names the call's own bound instead, in a request or background
   * work: the most rows it locks, a whole number from 1, above the request row limit or below it. Past it, it throws
   * RowLimitError naming take, before it hands over the page that passed it, so a lock never answers part of the set.
   * `fields`, `lockMode` and `include` are lockWhere's; it takes no sort or limit.
   * `pageBy` names a list filter of the filters (one whose search entry says `filterOperator: "in"`, on the table's
   * own column): the pages then follow that column, then the id, so on MySQL and MariaDB an index that starts with the
   * ownership columns, the filters' other single-value equalities and that column reads only the listed values' rows
   * (see listPages). Its values are given as the column stores them.
   * @param {object} filters
   * @param {{ context?: object | null, trx: object, fields?: string[], lockMode?: "update" | "noKeyUpdate" | "share", include?: string | string[], pageSize?: number, pageBy?: string, take?: number }} options
   * @returns {AsyncGenerator<object[], void, undefined>}
   */
  async function* lockPages(filters, options) {
    requireDefinedFilters(name, "lockPages", filters);
    const { pageSize = MAX_LOCK_PAGE, sort, limit, pageBy, take, ...lockOptions } = options;
    if (sort !== undefined || limit !== undefined) {
      throw new TypeError(`${name}.lockPages() locks in id order, a page of pageSize rows at a time, so it takes no sort or limit.`);
    }
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_LOCK_PAGE) {
      throw new TypeError(`${name}.lockPages() pageSize is an integer from 1 to ${MAX_LOCK_PAGE}. Received: ${JSON.stringify(pageSize)}`);
    }
    // take: undefined is no take, as for queryAll().
    if (take !== undefined && (!Number.isSafeInteger(take) || /** @type {number} */ (take) < 1)) {
      throw new TypeError(`${name}.lockPages() take is the most rows it locks, a whole number from 1. Received: ${JSON.stringify(take)}`);
    }
    const pages = pageBy === undefined ? idPages(filters, pageSize, lockOptions) : listPages(filters, listFilterOf(pageBy, filters), pageSize, lockOptions);
    const rowLimit = take ?? (isJobContext(options.context) ? undefined : settings.requestRowLimit);
    let rows = 0;
    for await (const page of pages) {
      rows += page.length;
      if (rowLimit !== undefined && rows > rowLimit) {
        throw new RowLimitError(name, rowLimit, undefined, "lockPages", take === undefined ? "request" : "take");
      }
      if (page.length > 0) {
        yield page;
      }
    }
  }

  /**
   * lockPages' pages in id order, each after the last id of the page before.
   * @param {object} filters
   * @param {number} pageSize
   * @param {object} lockOptions
   * @param {unknown} [after] The id the pages start after.
   * @returns {AsyncGenerator<object[], void, undefined>}
   */
  async function* idPages(filters, pageSize, lockOptions, after) {
    for (;;) {
      const page = await lockRead("lockPages", "lockWhere", { filters, limit: pageSize, ...(after === undefined ? {} : { after }) }, lockOptions);
      // A page after an id never holds it. A storage that ignored `after` would answer the first page again and
      // again, and background work, which has no row limit, would page forever.
      if (after !== undefined && page.some((record) => record.id === after)) {
        throw new Error(`${name}.lockPages() read the row ${JSON.stringify(after)} again in the page after it: its storage does not page lockWhere by after, so its pages would never end.`);
      }
      yield page;
      if (page.length < pageSize) {
        return;
      }
      after = page.at(-1).id;
    }
  }

  /**
   * The list filter lockPages' `pageBy` names: its key, the stored field it compares and its distinct values.
   * @param {unknown} pageBy
   * @param {Record<string, unknown>} filters
   */
  function listFilterOf(pageBy, filters) {
    const definition = typeof pageBy === "string" ? jsonRest().vars.schemaInfo.searchSchemaStructure?.[pageBy] : undefined;
    const field = definition?.actualField || pageBy;
    if (definition?.filterOperator !== "in" || String(field).includes(".") || !Array.isArray(filters[pageBy])) {
      throw new TypeError(
        `${name}.lockPages() pageBy names a filter that matches one of a list of values of ${name}'s own column ` +
          `(filterOperator: "in"), given a list in the filters. Received: ${JSON.stringify(pageBy)}`
      );
    }
    return { key: pageBy, field, values: [...new Set(filters[pageBy].map(String))] };
  }

  /**
   * lockPages' pages by a list filter's column, then the id. Each page locks, in that order, up to pageSize rows of
   * the values no page has passed; the rows of the page's last value that follow it are then locked in id order,
   * that value alone, a page at a time. So every statement reads one value range after another, as an index that
   * holds the column after the fixed ones reads them, and examines only the listed values' rows. A value with no row
   * stays in the list, so the pages after it look for it again. One more statement per full page reads the
   * column's stored values of its rows, which this transaction holds.
   * @param {Record<string, unknown>} filters
   * @param {{ key: string, field: string, values: string[] }} list
   * @param {number} pageSize
   * @param {object} lockOptions
   * @returns {AsyncGenerator<object[], void, undefined>}
   */
  async function* listPages(filters, { key, field, values }, pageSize, lockOptions) {
    const yielded = new Set();
    for (let remaining = values; remaining.length > 0;) {
      const page = await lockRead("lockPages", "lockWhere", { filters: { ...filters, [key]: remaining }, sort: [field], limit: pageSize }, lockOptions);
      // A value given otherwise than the column stores it ("07" for 7) matches rows a page has passed, and would
      // match them again and again.
      const again = page.find((record) => yielded.has(String(record.id)));
      if (again) {
        throw new Error(`${name}.lockPages() read the row ${JSON.stringify(again.id)} again: give pageBy's values as ${field} stores them.`);
      }
      page.forEach((record) => yielded.add(String(record.id)));
      yield page;
      if (page.length < pageSize) {
        return;
      }
      const stored = await currentLinks(page.map((record) => String(record.id)), [field], lockOptions);
      const last = stored.get(String(page.at(-1).id))?.[field];
      for await (const rest of idPages({ ...filters, [key]: [last] }, pageSize, lockOptions, page.at(-1).id)) {
        rest.forEach((record) => yielded.add(String(record.id)));
        yield rest;
      }
      const passed = new Set(page.map((record) => stored.get(String(record.id))?.[field]));
      remaining = remaining.filter((value) => !passed.has(value));
    }
  }

  /**
   * Takes up to `take` (default 1) of the rows the filters select that no
   * other transaction holds, in `sort` order, locked until the transaction ends.
   * `fields` reads only the fields the work needs, and `lockMode` picks the lock (see lockMany).
   * `include` (in params or options, not both) locks and nests the records the rows name, as lockMany's does.
   * @param {{ filters: object, sort?: string | string[], take?: number, include?: string | string[] }} params
   * @param {{ context?: object | null, trx: object, fields?: string[], lockMode?: "update" | "noKeyUpdate", include?: string | string[] }} options
   */
  async function claim({ filters, sort, take, include } = {}, options, ...rest) {
    if (rest.length > 0) {
      throw new TypeError(`${name}.claim() takes ({ filters, sort, take, include }, options).`);
    }
    if (include !== undefined && options?.include !== undefined) {
      throw new TypeError(`${name}.claim() takes include once: in its params or in its options, not both.`);
    }
    requireDefinedFilters(name, "claim", filters);
    return lockRead("claim", "claim", {
      filters,
      ...(take === undefined ? {} : { limit: take }),
      ...(sort === undefined ? {} : { sort: textList(sort) })
    }, options, include ?? options.include);
  }

  return Object.freeze({
    lock,
    lockMany,
    lockWhere,
    lockPages,
    claim
  });
}

export { aggregateTransactionOf, createLockReads, lockModeOf };
