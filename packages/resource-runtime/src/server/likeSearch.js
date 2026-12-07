import { detectDialectFromClient } from "@jskit-ai/database-runtime/shared";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";

// A search filter whose `filterOperator` is "like" finds the rows that contain its value whatever their case, on every
// database. json-rest-api 3.3.5 compiles it to a plain LIKE, which compares case by case on PostgreSQL but not under
// MySQL's, MariaDB's or SQLite's default collations, so one search answered different rows on each. The host's
// searchSchema:enrich hook gives each such filter on the table's own columns an applyFilter that runs the same match
// case-insensitively: PostgreSQL's ILIKE, which a trigram index serves as it serves LIKE, and elsewhere LIKE between
// lower() of both sides (a pattern that starts with % reads no index there either way). `%`, `_` and `\` in the value
// still match only themselves, escaped as json-rest-api escapes them, and `oneOf`, `splitBy` and `matchAll` keep
// json-rest-api's meaning. A filter on another table's field, a reference (belongsTo or polymorphic) field or a query
// field keeps json-rest-api's own LIKE, which joins and checks the visibility those need.

const LIKE_ESCAPE = "\\";
const escapeLikeText = (text) => text.replace(/[\\%_]/gu, (character) => `${LIKE_ESCAPE}${character}`);

/**
 * The fields of a resource's schema that hold references: belongsTo fields and the id and type fields of its
 * polymorphic relationships.
 * @param {Record<string, any>} schema
 * @param {unknown} relationships
 */
function referenceFields(schema, relationships) {
  const references = new Set(Object.entries(schema).filter(([, field]) => field?.belongsTo).map(([name]) => name));
  for (const [name, definition] of Object.entries(isRecord(relationships) ? relationships : {})) {
    const polymorphic = definition?.belongsToPolymorphic;
    if (polymorphic) {
      references.add(polymorphic.idField || `${name}_id`);
      references.add(polymorphic.typeField || `${name}_type`);
    }
  }
  return references;
}

/**
 * One case-insensitive LIKE of `text` within a column, or IS NULL for no text, as json-rest-api matches a null.
 * @param {import("knex").Knex.QueryBuilder} builder
 * @param {{ column: string, text: unknown, postgres: boolean, or: boolean }} match
 */
function whereLike(builder, { column, text, postgres, or }) {
  if (text === null || text === undefined) {
    builder[or ? "orWhereNull" : "whereNull"](column);
    return;
  }
  const pattern = `%${escapeLikeText(String(text))}%`;
  const sql = postgres ? "cast(?? as text) ilike ? escape ?" : "lower(??) like lower(?) escape ?";
  builder[or ? "orWhereRaw" : "whereRaw"](sql, [column, pattern, LIKE_ESCAPE]);
}

/**
 * The applyFilter of a like filter on `fields`: each term (the value split by `splitBy` when the filter has `oneOf`,
 * else the whole value) matches when one of the fields contains it; with `matchAll` every term must, else any one.
 * @param {string[]} fields
 * @param {{ split: boolean, splitBy?: string, matchAll?: boolean }} options
 */
function likeFilter(fields, { split, splitBy, matchAll }) {
  return function applyCaseInsensitiveLike(query, input, { column, value }) {
    const terms = split && splitBy && typeof input === "string" ? input.split(splitBy).filter((term) => term.trim()) : [input];
    const postgres = detectDialectFromClient(query) === "postgres";
    query.where(function matchTerms() {
      terms.forEach((term, termIndex) => {
        this[matchAll || termIndex === 0 ? "where" : "orWhere"](function matchFields() {
          fields.forEach((field, fieldIndex) => {
            const translated = value(field, term);
            const text = Array.isArray(translated) ? translated[0] : translated;
            whereLike(this, { column: column(field), text, postgres, or: fieldIndex !== 0 });
          });
        });
      });
    });
  };
}

/**
 * json-rest-api's searchSchema:enrich hook that makes the like filters of a resource's own stored, non-reference
 * fields case-insensitive (see the top of this file). It reads the resource's schema from its scope, registered
 * before json-rest-api compiles it.
 * @param {{ context: { scopeName: string, fields: Record<string, any> }, scopes: Record<string, any> }} hookParams
 */
function caseInsensitiveLikeFilters({ context, scopes }) {
  const scopeOptions = scopes?.[context.scopeName]?.scopeOptions;
  const schema = isRecord(scopeOptions?.schema) ? scopeOptions.schema : {};
  const references = referenceFields(schema, scopeOptions?.relationships);
  const ownField = (field) => typeof field === "string" && Object.hasOwn(schema, field) && !references.has(field) &&
    !schema[field]?.computed && !schema[field]?.virtual;
  for (const [filter, entry] of Object.entries(context.fields || {})) {
    if (!isRecord(entry) || String(entry.filterOperator).toLowerCase() !== "like" || entry.applyFilter !== undefined ||
      entry.polymorphicField || entry.isRelationship) {
      continue;
    }
    const split = Array.isArray(entry.oneOf);
    const fields = split ? entry.oneOf : [entry.actualField || filter];
    if (fields.length < 1 || !fields.every(ownField)) {
      continue;
    }
    const { oneOf: _oneOf, ...rest } = entry;
    context.fields[filter] = { ...rest, applyFilter: likeFilter(fields, { split, splitBy: entry.splitBy, matchAll: entry.matchAll }) };
  }
}

export { caseInsensitiveLikeFilters };
