import test from "node:test";
import assert from "node:assert/strict";
import { createSchema } from "json-rest-schema";
import { compileRouteValidator } from "@jskit-ai/kernel/_testable";
import { defineCrudListFilters } from "@jskit-ai/resource-crud-core/shared/crudListFilters";
import {
  composeSchemaDefinitions,
  cursorPaginationQueryValidator
} from "@jskit-ai/kernel/shared/validators";
import { listSearchQueryValidator } from "../src/server/listQueryValidators.js";
import {
  CRUD_LIST_FILTER_INVALID_VALUES_REJECT,
  CRUD_LIST_FILTER_INVALID_VALUES_DISCARD,
  buildCrudListFilterQueryField,
  createCrudListFilterQuerySchema,
  createCrudListFilterJsonRestSearchSchema,
  createCrudListFilters,
  createCrudListFilterContract
} from "../src/server/listFilters.js";

function composeSchemaDefinition(...definitions) {
  return composeSchemaDefinitions(definitions, {
    mode: "patch",
    context: "crudCore.listFilters.compose"
  });
}

test("crud-core exposes createCrudListFilters through the public package export", async () => {
  const module = await import("@jskit-ai/crud-core/server/listFilters");
  assert.equal(typeof module.createCrudListFilters, "function");
  assert.equal(typeof module.buildCrudListFilterQueryField, "function");
  assert.equal(typeof module.createCrudListFilterQuerySchema, "function");
  assert.equal(typeof module.createCrudListFilterJsonRestSearchSchema, "function");
  assert.equal(typeof module.createCrudListFilterContract, "function");
  assert.equal(module.CRUD_LIST_FILTER_INVALID_VALUES_REJECT, CRUD_LIST_FILTER_INVALID_VALUES_REJECT);
  assert.equal(module.CRUD_LIST_FILTER_INVALID_VALUES_DISCARD, CRUD_LIST_FILTER_INVALID_VALUES_DISCARD);
});

test("importing crud-core list filters does not register a global json-rest-schema type", () => {
  const schema = createSchema({
    status: {
      type: "crudListFilterQuery"
    }
  });

  assert.throws(() => {
    schema.patch({
      status: "active"
    });
  }, /No casting function for type: crudListFilterQuery/);
});

function createQueryDouble() {
  const calls = [];
  const nestedQuery = {
    where(...args) {
      calls.push(["innerWhere", ...args]);
      return nestedQuery;
    },
    orWhere(...args) {
      calls.push(["innerOrWhere", ...args]);
      return nestedQuery;
    },
    whereNull(...args) {
      calls.push(["innerWhereNull", ...args]);
      return nestedQuery;
    },
    whereNotNull(...args) {
      calls.push(["innerWhereNotNull", ...args]);
      return nestedQuery;
    }
  };

  const query = {
    where(...args) {
      if (args.length === 1 && typeof args[0] === "function") {
        calls.push(["whereGroup"]);
        args[0](nestedQuery);
        return query;
      }

      calls.push(["where", ...args]);
      return query;
    },
    whereIn(...args) {
      calls.push(["whereIn", ...args]);
      return query;
    },
    whereNull(...args) {
      calls.push(["whereNull", ...args]);
      return query;
    },
    whereNotNull(...args) {
      calls.push(["whereNotNull", ...args]);
      return query;
    }
  };

  return {
    query,
    calls
  };
}

test("createCrudListFilters parses filters into semantic values", () => {
  const runtime = createCrudListFilters({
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
    supplierContactId: {
      type: "recordIdMany",
      label: "Supplier"
    },
    weight: {
      type: "numberRange",
      label: "Weight"
    }
  });

  const validator = runtime.createQueryValidator({
    invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_DISCARD
  });

  const result = validator.schema.patch({
    onlyStaff: "",
    status: ["active", "ignored", "archived"],
    arrivalDate: "2026-04-01..2026-04-30",
    supplierContactId: ["7", "bad", "4"],
    weight: "12.5..18"
  });

  assert.deepEqual(result, {
    validatedObject: {
      onlyStaff: true,
      status: ["active", "archived"],
      arrivalDate: {
        from: "2026-04-01",
        to: "2026-04-30"
      },
      supplierContactId: ["7", "4"],
      weight: {
        min: 12.5,
        max: 18
      }
    },
    errors: {}
  });
});

test("createCrudListFilters applies default column filters by type", () => {
  const runtime = createCrudListFilters(
    {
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
      supplierContactId: {
        type: "recordId",
        label: "Supplier"
      },
      arrivalDate: {
        type: "dateRange",
        label: "Arrival Date"
      },
      weight: {
        type: "numberRange",
        label: "Weight"
      },
      locationAssignment: {
        type: "presence",
        label: "Storage"
      }
    },
    {
      columns: {
        onlyStaff: "is_staff",
        status: "status",
        supplierContactId: "supplier_contact_id",
        arrivalDate: "arrival_datetime",
        weight: "weight_received",
        locationAssignment: "location_id"
      }
    }
  );
  const { query, calls } = createQueryDouble();

  runtime.applyQuery(query, {
    onlyStaff: "",
    status: ["active", "archived"],
    supplierContactId: "7",
    arrivalDate: "2026-04-01..2026-04-30",
    weight: "12.5..18",
    locationAssignment: "missing"
  });

  assert.deepEqual(calls, [
    ["where", "is_staff", true],
    ["whereIn", "status", ["active", "archived"]],
    ["where", "supplier_contact_id", "7"],
    ["where", "arrival_datetime", ">=", "2026-04-01 00:00:00"],
    ["where", "arrival_datetime", "<", "2026-05-01 00:00:00"],
    ["where", "weight_received", ">=", 12.5],
    ["where", "weight_received", "<=", 18],
    ["whereNull", "location_id"]
  ]);
});

test("createCrudListFilters supports custom apply overrides for complex filters", () => {
  const runtime = createCrudListFilters(
    {
      ccp1Status: {
        type: "enumMany",
        label: "CCP1",
        options: [
          { value: "pending", label: "Pending" },
          { value: "passed", label: "Passed" },
          { value: "failed", label: "Failed" }
        ]
      }
    },
    {
      apply: {
        ccp1Status(queryBuilder, values) {
          queryBuilder.where((statusQuery) => {
            if (values.includes("pending")) {
              statusQuery.whereNull("ccp1_passed");
            }
            if (values.includes("failed")) {
              statusQuery.orWhere("ccp1_passed", false);
            }
          });
        }
      }
    }
  );
  const { query, calls } = createQueryDouble();

  runtime.applyQuery(query, {
    ccp1Status: ["pending", "failed"]
  });

  assert.deepEqual(calls, [
    ["whereGroup"],
    ["innerWhereNull", "ccp1_passed"],
    ["innerOrWhere", "ccp1_passed", false]
  ]);
});

test("createCrudListFilters query validator stays mergeable with search and cursor validators", () => {
  const runtime = createCrudListFilters({
    status: {
      type: "enum",
      label: "Status",
      options: [
        { value: "active", label: "Active" },
        { value: "archived", label: "Archived" }
      ]
    },
    arrivalDate: {
      type: "dateRange",
      label: "Arrival Date"
    }
  });

  const compiled = compileRouteValidator({
    query: composeSchemaDefinition(
      cursorPaginationQueryValidator,
      listSearchQueryValidator,
      runtime.createQueryValidator({
        invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_REJECT
      })
    )
  });

  assert.deepEqual(compiled.schema.querystring.required || [], []);
});

test("buildCrudListFilterQueryField keeps route query params explicit while reusing filter semantics", () => {
  const filters = defineCrudListFilters({
    status: {
      type: "enum",
      label: "Status",
      options: [
        { value: "active", label: "Active" },
        { value: "archived", label: "Archived" }
      ]
    },
    arrivalDate: {
      type: "dateRange",
      label: "Arrival Date"
    }
  });

  const explicitFilterQueryValidator = Object.freeze({
    schema: createCrudListFilterQuerySchema({
      status: buildCrudListFilterQueryField(filters.status, {
        invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_REJECT
      }),
      arrivalDate: buildCrudListFilterQueryField(filters.arrivalDate, {
        invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_REJECT
      })
    }),
    mode: "patch"
  });

  const compiled = compileRouteValidator({
    query: composeSchemaDefinition(
      cursorPaginationQueryValidator,
      listSearchQueryValidator,
      explicitFilterQueryValidator
    )
  });
  const transportSchema = explicitFilterQueryValidator.schema.toJsonSchema({
    mode: explicitFilterQueryValidator.mode
  });

  assert.deepEqual(compiled.schema.querystring.required || [], []);
  assert.equal(transportSchema.type, "object");
  assert.equal(transportSchema.properties.status.enum[0], "active");
  assert.equal(
    transportSchema.properties.arrivalDate.pattern,
    "^(?:\\d{4}-\\d{2}-\\d{2}(?:\\.\\.(?:\\d{4}-\\d{2}-\\d{2})?)?|\\.\\.\\d{4}-\\d{2}-\\d{2})$"
  );
  assert.deepEqual(explicitFilterQueryValidator.schema.patch({
    status: "active",
    arrivalDate: "2026-04-01..2026-04-30"
  }), {
    validatedObject: {
      status: "active",
      arrivalDate: {
        from: "2026-04-01",
        to: "2026-04-30"
      }
    },
    errors: {}
  });
});

test("buildCrudListFilterQueryField requires normalized filter definitions", () => {
  assert.throws(
    () => buildCrudListFilterQueryField({
      type: "enum",
      label: "Status"
    }),
    /normalized filter definition/
  );
});

test("createCrudListFilters requires explicit invalid-value mode for new query validators", () => {
  const runtime = createCrudListFilters({});

  assert.throws(
    () => runtime.createQueryValidator(),
    /invalidValues mode/
  );
});

test("createCrudListFilters reject validator keeps strict filter schemas", () => {
  const runtime = createCrudListFilters({
    arrivalDate: {
      type: "dateRange",
      label: "Arrival Date"
    },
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
    weight: {
      type: "numberRange",
      label: "Weight"
    }
  });

  const validator = runtime.createQueryValidator({
    invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_REJECT
  });
  const transportSchema = validator.schema.toJsonSchema({
    mode: validator.mode
  });

  assert.equal(transportSchema.type, "object");
  assert.equal(transportSchema.additionalProperties, false);
  assert.equal(
    transportSchema.properties.arrivalDate.pattern,
    "^(?:\\d{4}-\\d{2}-\\d{2}(?:\\.\\.(?:\\d{4}-\\d{2}-\\d{2})?)?|\\.\\.\\d{4}-\\d{2}-\\d{2})$"
  );
  assert.deepEqual(transportSchema.properties.status.anyOf[1].items.enum, ["active", "archived"]);
  assert.equal(transportSchema.properties.supplierContactId.anyOf[1].items.anyOf[0].pattern, "^[1-9][0-9]*$");
  // Or one comma-separated value, the form JSON:API gives a list, of valid values only.
  const commaList = (property) => new RegExp(transportSchema.properties[property].anyOf[2].pattern, "u");
  assert.equal(commaList("status").test("active,archived"), true);
  assert.equal(commaList("status").test("active,unexpected"), false);
  assert.equal(commaList("supplierContactId").test("7,4"), true);
  assert.equal(commaList("supplierContactId").test("7,,4"), false);
  assert.equal(
    transportSchema.properties.weight.anyOf[0].pattern,
    "^(?:[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?(?:\\.\\.(?:[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)?)?|\\.\\.[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)$"
  );
  assert.deepEqual(validator.schema.patch({
    arrivalDate: "2026-04-01..2026-04-30",
    status: ["active", "archived"],
    supplierContactId: ["7", "4"],
    weight: "12.5..18"
  }), {
    validatedObject: {
      arrivalDate: {
        from: "2026-04-01",
        to: "2026-04-30"
      },
      status: ["active", "archived"],
      supplierContactId: ["7", "4"],
      weight: {
        min: 12.5,
        max: 18
      }
    },
    errors: {}
  });
});

test("createCrudListFilters discard validator returns canonical partial values directly", () => {
  const runtime = createCrudListFilters({
    arrivalDate: {
      type: "dateRange",
      label: "Arrival Date"
    },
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
    weight: {
      type: "numberRange",
      label: "Weight"
    }
  });

  const validator = runtime.createQueryValidator({
    invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_DISCARD
  });
  const transportSchema = validator.schema.toJsonSchema({
    mode: validator.mode
  });

  assert.equal(transportSchema.type, "object");
  assert.equal(transportSchema.properties.arrivalDate.minLength, 0);
  assert.equal(transportSchema.properties.status.anyOf[0].minLength, 0);
  assert.equal(transportSchema.properties.supplierContactId.anyOf[0].anyOf[0].minLength, 0);
  assert.deepEqual(validator.schema.patch({
    arrivalDate: "..2026-04-30",
    status: ["active", "unexpected"],
    supplierContactId: ["7", "bad"],
    weight: "..18"
  }), {
    validatedObject: {
      arrivalDate: {
        to: "2026-04-30"
      },
      status: ["active"],
      supplierContactId: ["7"],
      weight: {
        max: 18
      }
    },
    errors: {}
  });
  // Only an empty bound is an open end: a range with a given but invalid bound is dropped whole.
  assert.deepEqual(validator.schema.patch({
    arrivalDate: "bad-date..2026-04-30",
    weight: "bad..18"
  }), {
    validatedObject: {
      arrivalDate: null,
      weight: null
    },
    errors: {}
  });
});

test("createCrudListFilters treats exact range filter values as exact bounds", () => {
  const runtime = createCrudListFilters({
    arrivalDate: {
      type: "dateRange",
      label: "Arrival Date"
    },
    weight: {
      type: "numberRange",
      label: "Weight"
    }
  });

  const validator = runtime.createQueryValidator({
    invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_DISCARD
  });

  assert.deepEqual(validator.schema.patch({
    arrivalDate: "2026-04-18",
    weight: 12.5
  }), {
    validatedObject: {
      arrivalDate: {
        from: "2026-04-18",
        to: "2026-04-18"
      },
      weight: {
        min: 12.5,
        max: 12.5
      }
    },
    errors: {}
  });
});

test("createCrudListFilterContract builds route validators and JSON REST search schema from one definition", () => {
  const contract = createCrudListFilterContract(
    {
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
      },
      weight: {
        type: "numberRange",
        label: "Weight"
      },
      locationAssignment: {
        type: "presence",
        label: "Storage"
      }
    },
    {
      columns: {
        status: "status",
        supplierContactId: "supplier_contact_id",
        arrivalDate: "arrival_datetime",
        weight: "weight_received",
        locationAssignment: "location_id"
      },
      invalidValues: CRUD_LIST_FILTER_INVALID_VALUES_REJECT
    }
  );

  assert.deepEqual(contract.queryValidator.schema.patch({
    status: ["active", "archived"],
    supplierContactId: ["7", "4"],
    arrivalDate: "2026-04-01..2026-04-30",
    weight: "12.5..18",
    locationAssignment: "missing"
  }), {
    validatedObject: {
      status: ["active", "archived"],
      supplierContactId: ["7", "4"],
      arrivalDate: {
        from: "2026-04-01",
        to: "2026-04-30"
      },
      weight: {
        min: 12.5,
        max: 18
      },
      locationAssignment: "missing"
    },
    errors: {}
  });

  assert.equal(contract.jsonRestSearchSchema.status.filterOperator, "in");
  assert.equal(contract.jsonRestSearchSchema.status.actualField, "status");
  assert.equal(contract.jsonRestSearchSchema.supplierContactId.filterOperator, "in");
  // json-rest-api validates a search value with json-rest-schema, which takes an item's field definition, not JSON Schema.
  assert.deepEqual(contract.jsonRestSearchSchema.supplierContactId.items, { type: "id" });
  assert.deepEqual(createSchema({ supplierContactId: contract.jsonRestSearchSchema.supplierContactId })
    .patch({ supplierContactId: ["7", "4"] }), { validatedObject: { supplierContactId: [7, 4] }, errors: {} });
  assert.equal(contract.jsonRestSearchSchema.__jskit_arrivalDate_from.filterOperator, ">=");
  assert.equal(contract.jsonRestSearchSchema.__jskit_arrivalDate_toExclusive.filterOperator, "<");
  assert.equal(contract.jsonRestSearchSchema.__jskit_weight_min.filterOperator, ">=");
  assert.equal(contract.jsonRestSearchSchema.__jskit_weight_max.filterOperator, "<=");
  assert.equal(typeof contract.jsonRestSearchSchema.locationAssignment.applyFilter, "function");

  assert.deepEqual(contract.toJsonRestQuery({
    q: "Merc",
    status: ["active", "archived"],
    supplierContactId: ["7", "4"],
    arrivalDate: "2026-04-01..2026-04-30",
    weight: "12.5..",
    locationAssignment: "missing"
  }), {
    q: "Merc",
    status: ["active", "archived"],
    supplierContactId: ["7", "4"],
    locationAssignment: "missing",
    __jskit_arrivalDate_from: "2026-04-01T00:00:00.000Z",
    __jskit_arrivalDate_toExclusive: "2026-05-01T00:00:00.000Z",
    __jskit_weight_min: 12.5
  });
  // Over HTTP the service's list receives the query the route and the list action already parsed: it maps the same.
  const { validatedObject: parsedQuery } = contract.queryValidator.schema.patch({ arrivalDate: "2026-04-01..2026-04-30", weight: "12.5.." });
  assert.deepEqual(contract.toJsonRestQuery(contract.queryValidator.schema.patch(parsedQuery).validatedObject), {
    __jskit_arrivalDate_from: "2026-04-01T00:00:00.000Z",
    __jskit_arrivalDate_toExclusive: "2026-05-01T00:00:00.000Z",
    __jskit_weight_min: 12.5
  });

  const { query, calls } = createQueryDouble();
  contract.jsonRestSearchSchema.locationAssignment.applyFilter(query, "missing");
  assert.deepEqual(calls, [["whereNull", "location_id"]]);
});

test("createCrudListFilterContract's toJsonRestQuery sends exactly the keys its search schema declares, with or without a custom apply", () => {
  // One filter of every type, each with a value that sets all its bounds.
  const filters = {
    open: [{ type: "flag", label: "Open" }, "true"],
    status: [{ type: "enum", label: "Status", options: [{ value: "active", label: "Active" }] }, "active"],
    tags: [{ type: "enumMany", label: "Tags", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }, "a,b"],
    owner: [{ type: "recordId", label: "Owner" }, "7"],
    suppliers: [{ type: "recordIdMany", label: "Suppliers" }, ["7", "4"]],
    arrivedOn: [{ type: "date", label: "Arrived on" }, "2026-04-01"],
    arrival: [{ type: "dateRange", label: "Arrival" }, "2026-04-01..2026-04-30"],
    weight: [{ type: "numberRange", label: "Weight" }, "12.5..18"],
    storage: [{ type: "presence", label: "Storage" }, "missing"]
  };
  const definitions = Object.fromEntries(Object.entries(filters).map(([key, [definition]]) => [key, definition]));
  const query = Object.fromEntries(Object.entries(filters).map(([key, [, value]]) => [key, value]));
  const everyApply = Object.fromEntries(Object.keys(filters).map((key) => [key, () => {}]));

  for (const apply of [{}, everyApply]) {
    const contract = createCrudListFilterContract(definitions, { apply });
    const sent = contract.toJsonRestQuery(query);
    // Before, a date, dateRange or numberRange filter with a custom apply declared only its own key but sent
    // __jskit_<key>_from/_toExclusive (or _min/_max), which json-rest-api refused as "Field not allowed".
    assert.deepEqual(Object.keys(sent).sort(), Object.keys(contract.jsonRestSearchSchema).sort());
    assert.deepEqual(createSchema(contract.jsonRestSearchSchema).patch(sent).errors, {});
  }

  // A filter with a custom apply sends its own key with its parsed value, the value applyQuery hands that apply.
  const custom = createCrudListFilterContract(definitions, { apply: everyApply });
  assert.deepEqual(custom.toJsonRestQuery(query), { ...custom.parseQuery(query) });
  assert.deepEqual(custom.toJsonRestQuery(query).arrival, { from: "2026-04-01", to: "2026-04-30" });
  assert.deepEqual(custom.toJsonRestQuery(query).weight, { min: 12.5, max: 18 });
  assert.equal(custom.toJsonRestQuery(query).arrivedOn, "2026-04-01");
});

test("createCrudListFilterContract defaults route validation to reject invalid values", () => {
  const contract = createCrudListFilterContract({
    status: {
      type: "enum",
      label: "Status",
      options: [
        { value: "active", label: "Active" }
      ]
    }
  });

  assert.deepEqual(contract.queryValidator.schema.patch({
    status: "unexpected"
  }), {
    validatedObject: {
      status: "unexpected"
    },
    errors: {
      status: {
        field: "status",
        code: "TYPE_CAST_FAILED",
        message: "Value could not be cast to the required type.",
        params: {}
      }
    }
  });
});

test("createCrudListFilterJsonRestSearchSchema accepts normalized filter definitions directly", () => {
  const filters = defineCrudListFilters({
    status: {
      type: "enum",
      label: "Status",
      options: [
        { value: "active", label: "Active" }
      ],
      meta: {
        jsonRest: {
          actualField: "status_sid"
        }
      }
    }
  });

  assert.deepEqual(createCrudListFilterJsonRestSearchSchema(filters), {
    status: {
      type: "string",
      actualField: "status_sid",
      filterOperator: "=",
      enum: ["active"]
    }
  });
});

test("createCrudListFilters exposes no default query validator alias", () => {
  const runtime = createCrudListFilters({
    arrivalDate: {
      type: "dateRange",
      label: "Arrival Date"
    }
  });

  assert.equal(Object.hasOwn(runtime, "query"), false);
  assert.equal(runtime.query, undefined);
  assert.equal(Object.hasOwn(runtime, "normalize"), false);
  assert.equal(runtime.normalize, undefined);
});

test("a custom filter apply sees only its own value, through applyQuery and through json-rest-api alike", () => {
  const seen = [];
  const runtime = createCrudListFilters(
    {
      status: { type: "enum", label: "Status", options: [{ value: "open", label: "Open" }] },
      owner: { type: "recordId", label: "Owner" }
    },
    {
      apply: {
        status(queryBuilder, value, { filter, filters }) {
          seen.push([filter.key, value, { ...filters }]);
          assert.throws(() => filters.owner, /apply "status" receives only its own filter value.*"owner"/u);
          queryBuilder.where("status", value);
        }
      }
    }
  );

  runtime.applyQuery(createQueryDouble().query, { status: "open", owner: "4" });
  runtime.jsonRestSearchSchema.status.applyFilter(createQueryDouble().query, "open", {});

  assert.deepEqual(seen, [
    ["status", "open", { status: "open" }],
    ["status", "open", { status: "open" }]
  ]);
});

test("a custom filter apply can serialize or await its own filters", () => {
  const seen = [];
  const runtime = createCrudListFilters(
    { status: { type: "enum", label: "Status", options: [{ value: "open", label: "Open" }] } },
    {
      apply: {
        status(queryBuilder, value, { filters }) {
          seen.push(JSON.stringify(filters), filters.then);
          queryBuilder.where("status", value);
        }
      }
    }
  );

  runtime.applyQuery(createQueryDouble().query, { status: "open" });

  assert.deepEqual(seen, ['{"status":"open"}', undefined]);
});

test("createCrudListFilters.applyQuery refuses a missing query builder", () => {
  const filters = createCrudListFilters({ status: { type: "enum", label: "Status", options: [{ value: "open", label: "Open" }] } });
  for (const queryBuilder of [null, {}]) {
    assert.throws(() => filters.applyQuery(queryBuilder, { status: "open" }), {
      name: "TypeError",
      message: "createCrudListFilters.applyQuery requires query builder."
    });
  }
});
