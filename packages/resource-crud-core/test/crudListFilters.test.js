import assert from "node:assert/strict";
import test from "node:test";
import {
  defineCrudListFilters,
  CRUD_LIST_FILTER_INVALID_VALUES_REJECT,
  CRUD_LIST_FILTER_INVALID_VALUES_DISCARD,
  INVALID_CRUD_LIST_FILTER_QUERY_VALUE,
  parseCrudListRangeQueryExpression,
  formatCrudListRangeQueryExpression,
  createCrudListFilterEmptyValue,
  createCrudListFilterInitialValue,
  isCrudListFilterMultiValue,
  isCrudListFilterStructuredValue,
  normalizeCrudListFilterUiValue,
  areCrudListFilterUiValuesEqual,
  hasCrudListFilterUiValue,
  listCrudListFilterChipValues,
  formatCrudListFilterDefaultChipLabel,
  formatCrudListFilterQueryValue,
  parseCrudListFilterQueryValue,
  resolveCrudListFilterQueryKeys,
  resolveCrudListFilterOptionLabel,
  CRUD_LIST_FILTER_PRESENCE_OPTIONS
} from "../src/shared/crudListFilters.js";
import { catalogMessage, formatMessage } from "@jskit-ai/kernel/shared/i18n";
import en from "../locales/en.json" with { type: "json" };

test("defineCrudListFilters normalizes common filter shapes", () => {
  const filters = defineCrudListFilters({
    onlyStaff: {
      type: "flag",
      label: "Staff"
    },
    status: {
      type: "enumMany",
      label: "Status",
      options: [
        { value: "active", label: "Active" },
        { value: "archived", label: "Archived" }
      ]
    },
    arrivalDate: {
      type: "dateRange",
      label: "Arrival Date"
    },
    weight: {
      type: "numberRange",
      label: "Weight"
    },
    supplierContactId: {
      type: "recordIdMany",
      label: "Supplier",
      lookup: {
        namespace: "contacts"
      }
    }
  });

  assert.deepEqual(filters.onlyStaff, {
    key: "onlyStaff",
    type: "flag",
    label: "Staff",
    queryKey: "onlyStaff",
    options: [],
    lookup: null,
    chipLabel: null,
    ui: null,
    meta: null
  });
  assert.deepEqual(filters.arrivalDate, {
    key: "arrivalDate",
    type: "dateRange",
    label: "Arrival Date",
    queryKey: "arrivalDate",
    options: [],
    lookup: null,
    chipLabel: null,
    ui: null,
    meta: null
  });
  assert.deepEqual(filters.weight, {
    key: "weight",
    type: "numberRange",
    label: "Weight",
    queryKey: "weight",
    options: [],
    lookup: null,
    chipLabel: null,
    ui: null,
    meta: null
  });
  assert.deepEqual(filters.supplierContactId.lookup, {
    namespace: "contacts",
    apiSuffix: "/contacts",
    valueKey: "id"
  });
});

test("defineCrudListFilters uses fixed presence semantics with optional label overrides", () => {
  const filters = defineCrudListFilters({
    locationAssignment: {
      type: "presence",
      label: "Storage",
      options: [
        { value: "present", label: "Assigned" },
        { value: "missing", label: "Unassigned" }
      ]
    }
  });

  assert.deepEqual(filters.locationAssignment.options, [
    { value: "present", label: "Assigned" },
    { value: "missing", label: "Unassigned" }
  ]);
});

test("defineCrudListFilters refuses presence options without both present and missing", () => {
  for (const options of [[{ value: "present", label: "Assigned" }], [{ value: "missing", label: "Unassigned" }, { value: "unknown", label: "Unknown" }]]) {
    assert.throws(() => defineCrudListFilters({ locationAssignment: { type: "presence", label: "Storage", options } }), {
      name: "TypeError",
      message: 'Presence filter options must contain both "present" and "missing" values.'
    }, JSON.stringify(options));
  }
});

test("defineCrudListFilters normalizes declarative defaults without changing the empty state", () => {
  const filters = defineCrudListFilters({
    status: {
      type: "enum",
      options: [
        { value: "active", label: "Active" },
        { value: "archived", label: "Archived" }
      ],
      defaultValue: "active"
    }
  });

  assert.equal(filters.status.defaultValue, "active");
  assert.equal(createCrudListFilterInitialValue(filters.status), "active");
  assert.equal(createCrudListFilterEmptyValue(filters.status), "");
});

test("defineCrudListFilters rejects duplicate query keys", () => {
  assert.throws(
    () => defineCrudListFilters({
      arrivalDate: {
        type: "dateRange",
        label: "Arrival Date"
      },
      arrivalDateExact: {
        type: "date",
        label: "Arrival Date From",
        queryKey: "arrivalDate"
      }
    }),
    /both use query key "arrivalDate"/
  );
});

test("defineCrudListFilters rejects split range keys", () => {
  assert.throws(
    () => defineCrudListFilters({
      arrivalDate: {
        type: "dateRange",
        label: "Arrival Date",
        fromKey: "arrivalDateFrom"
      }
    }),
    /unsupported split range keys/
  );

  assert.throws(
    () => defineCrudListFilters({
      weight: {
        type: "numberRange",
        label: "Weight",
        minKey: "weightMin"
      }
    }),
    /unsupported split range keys/
  );
});

test("resolveCrudListFilter helpers expose query keys and option labels", () => {
  const filters = defineCrudListFilters({
    status: {
      type: "enum",
      label: "Status",
      options: [
        { value: "active", label: "Active" }
      ]
    },
    arrivalDate: {
      type: "dateRange",
      label: "Arrival Date"
    }
  });

  assert.deepEqual(resolveCrudListFilterQueryKeys(filters.status), ["status"]);
  assert.deepEqual(resolveCrudListFilterQueryKeys(filters.arrivalDate), ["arrivalDate"]);
  assert.equal(resolveCrudListFilterOptionLabel(filters.status, "active"), "Active");
  assert.equal(resolveCrudListFilterOptionLabel(filters.status, "missing", { fallback: "Unknown" }), "Unknown");
});

test("crud list range helpers parse and format single-key range expressions", () => {
  assert.deepEqual(parseCrudListRangeQueryExpression("2026-04-01"), {
    exact: true,
    start: "2026-04-01",
    end: "2026-04-01"
  });
  assert.deepEqual(parseCrudListRangeQueryExpression("2026-04-01..2026-04-30"), {
    exact: false,
    start: "2026-04-01",
    end: "2026-04-30"
  });
  assert.deepEqual(parseCrudListRangeQueryExpression("..2026-04-30"), {
    exact: false,
    start: "",
    end: "2026-04-30"
  });
  assert.equal(parseCrudListRangeQueryExpression(".."), null);

  assert.equal(formatCrudListRangeQueryExpression("2026-04-01", ""), "2026-04-01..");
  assert.equal(
    formatCrudListRangeQueryExpression("2026-04-01", "2026-04-01", { collapseExact: true }),
    "2026-04-01"
  );
});

test("multi-value filters accept repeated valid values in reject mode and return them once", () => {
  const filters = defineCrudListFilters({
    status: {
      type: "enumMany",
      label: "Status",
      options: [
        { value: "active", label: "Active" },
        { value: "archived", label: "Archived" }
      ]
    },
    supplierContactId: {
      type: "recordIdMany",
      label: "Supplier"
    }
  });
  const reject = { invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_REJECT };

  assert.deepEqual(parseCrudListFilterQueryValue(filters.status, ["active", "active"], reject), ["active"]);
  assert.deepEqual(parseCrudListFilterQueryValue(filters.supplierContactId, ["5", "5", 7], reject), ["5", "7"]);
  // A JSON:API route reads a filter named twice as one comma-separated value.
  assert.deepEqual(parseCrudListFilterQueryValue(filters.supplierContactId, "5,7", reject), ["5", "7"]);
  assert.deepEqual(parseCrudListFilterQueryValue(filters.status, "active,archived", reject), ["active", "archived"]);
  assert.equal(parseCrudListFilterQueryValue(filters.supplierContactId, "5,,7", reject), INVALID_CRUD_LIST_FILTER_QUERY_VALUE);
  assert.equal(
    parseCrudListFilterQueryValue(filters.status, ["active", "active", "unexpected"], reject),
    INVALID_CRUD_LIST_FILTER_QUERY_VALUE
  );
  assert.equal(
    parseCrudListFilterQueryValue(filters.supplierContactId, ["5", "", "5"], reject),
    INVALID_CRUD_LIST_FILTER_QUERY_VALUE
  );
});

// A JSON:API list route parses its query, and the list action and a service's toJsonRestQuery read the parsed
// query again, so every type's parse takes what it answered.
test("each filter type's query parse takes its own parsed value", () => {
  const filters = defineCrudListFilters({
    onlyStaff: { type: "flag", label: "Staff" },
    status: { type: "enum", label: "Status", options: [{ value: "active", label: "Active" }] },
    tags: { type: "enumMany", label: "Tags", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
    supplierId: { type: "recordId", label: "Supplier" },
    supplierIds: { type: "recordIdMany", label: "Suppliers" },
    arrivedOn: { type: "date", label: "Arrived on" },
    arrival: { type: "dateRange", label: "Arrival" },
    weight: { type: "numberRange", label: "Weight" },
    storage: { type: "presence", label: "Storage" }
  });
  const reject = { invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_REJECT };
  const discard = { invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_DISCARD };

  for (const [key, text, parsed] of [
    ["onlyStaff", "true", true],
    ["status", "active", "active"],
    ["tags", "a,b", ["a", "b"]],
    ["supplierId", "7", "7"],
    ["supplierIds", "7,4", ["7", "4"]],
    ["arrivedOn", "2026-03-15", "2026-03-15"],
    ["arrival", "2026-03-01..2026-03-31", { from: "2026-03-01", to: "2026-03-31" }],
    ["arrival", "2026-03-01..", { from: "2026-03-01" }],
    ["arrival", "2026-03-15", { from: "2026-03-15", to: "2026-03-15" }],
    ["weight", "12.5..18", { min: 12.5, max: 18 }],
    ["weight", "..0", { max: 0 }],
    ["storage", "missing", "missing"]
  ]) {
    assert.deepEqual(parseCrudListFilterQueryValue(filters[key], text, reject), parsed, `${key}: ${text}`);
    assert.deepEqual(parseCrudListFilterQueryValue(filters[key], parsed, reject), parsed, `${key}: parsed ${text}`);
  }

  // An empty bound is an open end; numeric text is a number.
  assert.deepEqual(parseCrudListFilterQueryValue(filters.arrival, { from: "", to: "2026-03-31" }, reject), { to: "2026-03-31" });
  assert.deepEqual(parseCrudListFilterQueryValue(filters.weight, { min: "12.5", max: null }, reject), { min: 12.5 });
  // A parsed range holds only its type's bounds, at least one, each valid.
  for (const [key, value] of [
    ["arrival", { from: "March" }],
    ["arrival", { from: "2026-03-01", until: "2026-03-31" }],
    ["arrival", { min: 1 }],
    ["arrival", { from: 20260301 }],
    ["arrival", {}],
    ["arrival", { from: "", to: " " }],
    ["weight", { min: "lots" }],
    ["weight", { min: true }],
    ["weight", { from: 1 }],
    ["weight", { min: Number.NaN }]
  ]) {
    assert.equal(parseCrudListFilterQueryValue(filters[key], value, reject), INVALID_CRUD_LIST_FILTER_QUERY_VALUE, JSON.stringify(value));
    assert.equal(parseCrudListFilterQueryValue(filters[key], value, discard), null, JSON.stringify(value));
  }
  // Only a range takes an object.
  assert.equal(parseCrudListFilterQueryValue(filters.arrivedOn, { from: "2026-03-01" }, reject), INVALID_CRUD_LIST_FILTER_QUERY_VALUE);
});

test("crud list filter helpers share canonical UI and query normalization", () => {
  const filters = defineCrudListFilters({
    status: {
      type: "enumMany",
      label: "Status",
      options: [
        { value: "active", label: "Active" },
        { value: "archived", label: "Archived" }
      ]
    },
    supplierContactId: {
      type: "recordIdMany",
      label: "Supplier"
    },
    arrivalDate: {
      type: "dateRange",
      label: "Arrival Date"
    }
  });

  assert.deepEqual(createCrudListFilterInitialValue(filters.status), []);
  assert.equal(isCrudListFilterMultiValue(filters.status), true);
  assert.equal(isCrudListFilterMultiValue(filters.arrivalDate), false);
  assert.equal(isCrudListFilterStructuredValue(filters.arrivalDate), true);
  assert.equal(isCrudListFilterStructuredValue(filters.status), false);
  assert.deepEqual(
    normalizeCrudListFilterUiValue(filters.status, ["active", "unexpected"]),
    ["active"]
  );
  assert.deepEqual(
    parseCrudListFilterQueryValue(filters.status, ["active", "unexpected"], {
      invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_DISCARD
    }),
    ["active"]
  );
  assert.equal(
    parseCrudListFilterQueryValue(filters.status, ["active", "unexpected"], {
      invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_REJECT
    }),
    INVALID_CRUD_LIST_FILTER_QUERY_VALUE
  );

  assert.deepEqual(
    normalizeCrudListFilterUiValue(filters.supplierContactId, ["7", "bad", 4]),
    ["7", "4"]
  );
  assert.deepEqual(
    parseCrudListFilterQueryValue(filters.supplierContactId, ["7", "bad", 4], {
      invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_DISCARD
    }),
    ["7", "4"]
  );
  assert.equal(
    parseCrudListFilterQueryValue(filters.supplierContactId, { bad: true }, {
      invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_REJECT
    }),
    INVALID_CRUD_LIST_FILTER_QUERY_VALUE
  );

  assert.deepEqual(
    normalizeCrudListFilterUiValue(filters.arrivalDate, "..2026-04-30"),
    {
      from: "",
      to: "2026-04-30"
    }
  );
  assert.equal(
    formatCrudListFilterQueryValue(filters.arrivalDate, {
      from: "2026-04-30",
      to: "2026-04-30"
    }),
    "2026-04-30"
  );
  assert.equal(
    areCrudListFilterUiValuesEqual(
      filters.arrivalDate,
      {
        from: "2026-04-30",
        to: "2026-04-30"
      },
      "2026-04-30"
    ),
    true
  );
  assert.equal(hasCrudListFilterUiValue(filters.status, ["active", "unexpected"]), true);
  assert.equal(hasCrudListFilterUiValue(filters.arrivalDate, { from: "", to: "" }), false);
  assert.deepEqual(listCrudListFilterChipValues(filters.status, ["active", "unexpected"]), ["active"]);
  assert.deepEqual(
    listCrudListFilterChipValues(filters.arrivalDate, {
      from: "2026-04-30",
      to: "2026-04-30"
    }),
    [{
      from: "2026-04-30",
      to: "2026-04-30"
    }]
  );
  assert.equal(
    formatCrudListFilterDefaultChipLabel(filters.status, "active", {
      resolveAtomicValue(value) {
        return resolveCrudListFilterOptionLabel(filters.status, value);
      }
    }),
    "Status: Active"
  );
});

test("default chip labels keep their English and render through a caller's translator", () => {
  const filters = defineCrudListFilters({
    price: { type: "numberRange", label: "Price" },
    arrival: { type: "dateRange", label: "Arrival" },
    storage: { type: "presence", label: "Storage" }
  });

  assert.equal(formatCrudListFilterDefaultChipLabel(filters.price, { min: "1", max: "5" }), "Price: 1 to 5");
  assert.equal(formatCrudListFilterDefaultChipLabel(filters.price, { min: "1", max: "" }), "Price: min 1");
  assert.equal(formatCrudListFilterDefaultChipLabel(filters.price, { min: "", max: "5" }), "Price: max 5");
  assert.equal(
    formatCrudListFilterDefaultChipLabel(filters.arrival, { from: "2026-04-01", to: "2026-04-30" }),
    "Arrival: 2026-04-01 to 2026-04-30"
  );
  assert.equal(formatCrudListFilterDefaultChipLabel(filters.arrival, { from: "2026-04-01", to: "" }), "Arrival: from 2026-04-01");
  assert.equal(formatCrudListFilterDefaultChipLabel(filters.arrival, { from: "", to: "2026-04-30" }), "Arrival: to 2026-04-30");

  // The presence options' labels are message keys whose English is unchanged.
  assert.deepEqual(
    CRUD_LIST_FILTER_PRESENCE_OPTIONS.map((option) => formatMessage(catalogMessage(en, option.label))),
    ["Present", "Missing"]
  );
  assert.equal(
    formatCrudListFilterDefaultChipLabel(filters.storage, "missing", {
      resolveAtomicValue: (value) => formatMessage(catalogMessage(en, resolveCrudListFilterOptionLabel(filters.storage, value)))
    }),
    "Storage: Missing"
  );

  const t = (key, params) => `${key.split(".").at(-1)}(${Object.values(params).join(",")})`;
  assert.equal(formatCrudListFilterDefaultChipLabel(filters.price, { min: "1", max: "5" }, { t }), "range(Price,1,5)");
});

test("a range's text form refuses a bound that is given but invalid, and keeps an empty bound open", () => {
  const filters = defineCrudListFilters({
    arrival: { type: "dateRange", label: "Arrival" },
    weight: { type: "numberRange", label: "Weight" }
  });
  const reject = { invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_REJECT };
  const discard = { invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_DISCARD };

  for (const [key, text] of [
    ["weight", "5..lots"],
    ["weight", "lots..5"],
    ["arrival", "2026-03-01..March"],
    ["arrival", "March..2026-03-31"]
  ]) {
    assert.equal(parseCrudListFilterQueryValue(filters[key], text, reject), INVALID_CRUD_LIST_FILTER_QUERY_VALUE, text);
    assert.equal(parseCrudListFilterQueryValue(filters[key], text, discard), null, text);
  }
  assert.deepEqual(parseCrudListFilterQueryValue(filters.weight, "5..", reject), { min: 5 });
  assert.deepEqual(parseCrudListFilterQueryValue(filters.arrival, "..2026-03-31", reject), { to: "2026-03-31" });
});

test("a number range's UI value keeps a bound of 0", () => {
  const filters = defineCrudListFilters({
    weight: { type: "numberRange", label: "Weight", defaultValue: { min: 0, max: 10 } }
  });

  assert.deepEqual(filters.weight.defaultValue, { min: "0", max: "10" });
  assert.equal(hasCrudListFilterUiValue(filters.weight, { min: 0 }), true);
  assert.equal(formatCrudListFilterQueryValue(filters.weight, { min: 0, max: 5 }), "0..5");
});
