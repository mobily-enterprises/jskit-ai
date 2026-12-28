import assert from "node:assert/strict";
import test from "node:test";
import { reactive } from "vue";
import {
  normalizeCrudFormFields,
  createCrudFormModel,
  buildCrudFormPayload,
  applyCrudPayloadToForm,
  resolveCrudRouteBoundFieldValues,
  applyCrudRouteBoundFieldValues,
  describeCrudFieldValue,
  resolveCrudFieldErrors
} from "../src/client/composables/crud/crudSchemaFormHelpers.js";

test("normalizeCrudFormFields trims keys, removes invalid entries, and deduplicates", () => {
  const fields = normalizeCrudFormFields([
    { key: " name ", type: "string" },
    { key: "name", type: "string" },
    { key: "", type: "string" },
    null,
    { key: "active", type: "boolean" }
  ]);

  assert.deepEqual(fields.map((field) => field.key), ["name", "active"]);
});

test("createCrudFormModel resolves defaults and supports explicit initial values", () => {
  const model = createCrudFormModel([
    { key: "name", type: "string" },
    { key: "active", type: "boolean" },
    { key: "reviewed", type: "boolean", nullable: true },
    { key: "role", type: "string", initialValue: "member" }
  ]);

  assert.deepEqual(model, {
    name: "",
    active: false,
    reviewed: null,
    role: "member"
  });
});

test("createCrudFormModel preserves explicit boolean defaults for nullable fields", () => {
  const model = createCrudFormModel([
    { key: "reviewed", type: "boolean", nullable: true, initialValue: false },
    { key: "approved", type: "boolean", nullable: true, defaultValue: true }
  ]);

  assert.deepEqual(model, {
    reviewed: false,
    approved: true
  });
});

test("createCrudFormModel initializes nullable lookup fields as null", () => {
  const model = createCrudFormModel([
    {
      key: "serviceId",
      type: "string",
      nullable: true,
      component: "lookup",
      relation: { kind: "lookup", namespace: "services" }
    }
  ]);

  assert.deepEqual(model, {
    serviceId: null
  });
});

test("buildCrudFormPayload normalizes booleans and numbers while skipping empty numeric values", () => {
  const payload = buildCrudFormPayload(
    [
      { key: "name", type: "string" },
      { key: "active", type: "boolean" },
      { key: "age", type: "integer" },
      { key: "score", type: "number" }
    ],
    {
      name: "Ada",
      active: 1,
      age: "42",
      score: ""
    }
  );

  assert.deepEqual(payload, {
    name: "Ada",
    active: true,
    age: 42
  });
});

test("buildCrudFormPayload sends a fractional integer unchanged so the input schema refuses it", () => {
  const payload = buildCrudFormPayload(
    [{ key: "qty", type: "integer" }],
    { qty: "2.9" }
  );

  assert.deepEqual(payload, { qty: 2.9 });
});

test("buildCrudFormPayload and applyCrudPayloadToForm round-trip date-time fields", () => {
  const fields = [
    { key: "scheduledAt", type: "string", format: "date-time" }
  ];
  const payload = buildCrudFormPayload(fields, {
    scheduledAt: "2024-01-02T03:04"
  });

  assert.match(payload.scheduledAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);

  const form = reactive({
    scheduledAt: ""
  });
  applyCrudPayloadToForm(fields, form, payload);

  assert.equal(form.scheduledAt, "2024-01-02T03:04");
});

test("date-time form values honor strict temporal precision without losing fractional tails", () => {
  const noFraction = buildCrudFormPayload(
    [{ key: "scheduledAt", type: "string", format: "date-time", temporalPrecision: 0 }],
    { scheduledAt: "2024-01-02T03:04" }
  );
  assert.match(noFraction.scheduledAt, /T\d{2}:\d{2}:00Z$/u);
  assert.doesNotMatch(noFraction.scheduledAt, /\.000Z$/u);

  const microseconds = buildCrudFormPayload(
    [{ key: "scheduledAt", type: "string", format: "date-time", temporalPrecision: 6 }],
    { scheduledAt: "2024-01-02T03:04:05.123456" }
  );
  assert.match(microseconds.scheduledAt, /T\d{2}:\d{2}:05\.123456Z$/u);

  const form = reactive({ scheduledAt: "" });
  applyCrudPayloadToForm(
    [{ key: "scheduledAt", type: "string", format: "date-time", temporalPrecision: 6 }],
    form,
    { scheduledAt: "2024-01-02T03:04:05.123456Z" }
  );
  assert.match(form.scheduledAt, /T\d{2}:\d{2}:05\.123456$/u);
});

test("applyCrudPayloadToForm normalizes date values for HTML date inputs", () => {
  const fields = [
    { key: "publishedOn", type: "string", format: "date" },
    { key: "reviewedOn", type: "string", format: "date" },
    { key: "archivedOn", type: "string", format: "date" },
    { key: "invalidOn", type: "string", format: "date" }
  ];
  const form = reactive({
    publishedOn: "",
    reviewedOn: "",
    archivedOn: "",
    invalidOn: ""
  });

  applyCrudPayloadToForm(fields, form, {
    publishedOn: "2026-08-10",
    reviewedOn: "2026-08-11T00:00:00.000Z",
    archivedOn: new Date("2026-08-12T00:00:00.000Z"),
    invalidOn: "not-a-date"
  });

  assert.deepEqual(form, {
    publishedOn: "2026-08-10",
    reviewedOn: "2026-08-11",
    archivedOn: "2026-08-12",
    invalidOn: "not-a-date"
  });
});

test("buildCrudFormPayload preserves strict time precision", () => {
  const fields = [
    { key: "fromTime", type: "string", format: "time" },
    { key: "toTime", type: "string", format: "time" }
  ];

  const payload = buildCrudFormPayload(fields, {
    fromTime: "06:13 PM",
    toTime: "18:45:00"
  });

  assert.deepEqual(payload, {
    fromTime: "18:13",
    toTime: "18:45:00"
  });
});

test("buildCrudFormPayload serializes cleared nullable typed fields as null", () => {
  const payload = buildCrudFormPayload(
    [
      { key: "reviewed", type: "boolean", nullable: true },
      { key: "serviceId", type: "integer", nullable: true },
      {
        key: "selectedServiceId",
        type: "string",
        nullable: true,
        component: "lookup",
        relation: { kind: "lookup", namespace: "services" }
      },
      { key: "fromDate", type: "string", format: "date", nullable: true },
      { key: "scheduledAt", type: "string", format: "date-time", nullable: true },
      { key: "fromTime", type: "string", format: "time", nullable: true }
    ],
    {
      reviewed: null,
      serviceId: null,
      selectedServiceId: "",
      fromDate: "",
      scheduledAt: "",
      fromTime: ""
    }
  );

  assert.deepEqual(payload, {
    reviewed: null,
    serviceId: null,
    selectedServiceId: null,
    fromDate: null,
    scheduledAt: null,
    fromTime: null
  });
});

test("buildCrudFormPayload preserves explicit null for nullable string fields", () => {
  const payload = buildCrudFormPayload(
    [
      { key: "sex", type: "string", nullable: true, component: "select" },
      { key: "nickname", type: "string", nullable: true },
      { key: "requiredName", type: "string", nullable: false }
    ],
    {
      sex: null,
      nickname: null,
      requiredName: null
    }
  );

  assert.deepEqual(payload, {
    sex: null,
    nickname: null
  });
});

test("buildCrudFormPayload preserves nullable booleans while keeping non-nullable booleans binary", () => {
  const fields = [
    { key: "active", type: "boolean" },
    { key: "reviewed", type: "boolean", nullable: true },
    { key: "approved", type: "boolean", nullable: true }
  ];

  assert.deepEqual(
    buildCrudFormPayload(fields, {
      active: null,
      reviewed: null,
      approved: true
    }),
    {
      active: false,
      reviewed: null,
      approved: true
    }
  );

  assert.deepEqual(
    buildCrudFormPayload(fields, {
      active: 1,
      reviewed: 0,
      approved: false
    }),
    {
      active: true,
      reviewed: false,
      approved: false
    }
  );
});

test("applyCrudPayloadToForm preserves strict time values for form inputs", () => {
  const fields = [
    { key: "fromTime", type: "string", format: "time" },
    { key: "toTime", type: "string", format: "time" }
  ];
  const form = reactive({
    fromTime: "",
    toTime: ""
  });

  applyCrudPayloadToForm(fields, form, {
    fromTime: "18:13:00",
    toTime: "06:45 PM"
  });

  assert.deepEqual(form, {
    fromTime: "18:13:00",
    toTime: "18:45"
  });
});

test("strict temporal form values round-trip seconds and fractions", () => {
  const fields = [
    { key: "fromTime", type: "string", format: "time", temporalPrecision: 6 },
    { key: "scheduledAt", type: "string", format: "date-time", temporalPrecision: 3 }
  ];
  const form = reactive({
    fromTime: "",
    scheduledAt: ""
  });

  applyCrudPayloadToForm(fields, form, {
    fromTime: "18:13:14.123456",
    scheduledAt: "2026-08-13T07:08:09.123Z"
  });

  assert.equal(form.fromTime, "18:13:14.123456");
  assert.match(form.scheduledAt, /^2026-08-13T\d{2}:\d{2}:09\.123$/u);
  assert.deepEqual(buildCrudFormPayload(fields, form), {
    fromTime: "18:13:14.123456",
    scheduledAt: "2026-08-13T07:08:09.123Z"
  });
});

test("applyCrudPayloadToForm maps payload values into reactive form model", () => {
  const form = reactive({
    name: "",
    active: false,
    reviewed: null,
    age: ""
  });
  applyCrudPayloadToForm(
    [
      { key: "name", type: "string" },
      { key: "active", type: "boolean" },
      { key: "reviewed", type: "boolean", nullable: true },
      { key: "age", type: "integer" }
    ],
    form,
    {
      name: "Grace",
      active: 1,
      reviewed: null,
      age: 33
    }
  );

  assert.deepEqual(form, {
    name: "Grace",
    active: true,
    reviewed: null,
    age: "33"
  });
});

test("applyCrudPayloadToForm preserves nullable boolean payload values", () => {
  const fields = [
    { key: "active", type: "boolean" },
    { key: "reviewed", type: "boolean", nullable: true },
    { key: "approved", type: "boolean", nullable: true }
  ];
  const form = reactive({
    active: false,
    reviewed: null,
    approved: null
  });

  applyCrudPayloadToForm(fields, form, {
    active: null,
    reviewed: null,
    approved: true
  });

  assert.deepEqual(form, {
    active: false,
    reviewed: null,
    approved: true
  });
});

test("applyCrudPayloadToForm preserves null lookup payload values", () => {
  const fields = [
    {
      key: "serviceId",
      type: "string",
      nullable: true,
      component: "lookup",
      relation: { kind: "lookup", namespace: "services" }
    }
  ];
  const form = reactive({
    serviceId: "existing"
  });

  applyCrudPayloadToForm(fields, form, {
    serviceId: null
  });
  assert.equal(form.serviceId, null);

  applyCrudPayloadToForm(fields, form, {
    serviceId: 42
  });
  assert.equal(form.serviceId, "42");
});

test("editing a record with a null id link saves it as null, and every nullable field keeps its null", () => {
  const fields = [
    { key: "title", type: "string" },
    { key: "ownerId", type: "id", nullable: true },
    { key: "shelfId", type: "id" },
    { key: "nickname", type: "string", nullable: true },
    { key: "status", type: "string", nullable: true, component: "select" },
    { key: "rank", type: "integer", nullable: true },
    { key: "dueOn", type: "string", format: "date", nullable: true }
  ];
  const form = reactive(createCrudFormModel(fields));
  applyCrudPayloadToForm(fields, form, {
    title: "Kindred",
    ownerId: null,
    shelfId: 7,
    nickname: null,
    status: null,
    rank: null,
    dueOn: null
  });
  assert.equal(form.ownerId, null);
  assert.equal(form.shelfId, "7");

  // Saved unchanged, the record's nulls go back as nulls.
  assert.deepEqual(buildCrudFormPayload(fields, form), {
    title: "Kindred",
    ownerId: null,
    shelfId: "7",
    nickname: null,
    status: null,
    rank: null,
    dueOn: null
  });

  // A link typed and cleared again is null; one typed is its id. A required link left empty is not sent, so the
  // server names it as missing instead of refusing "" as an id.
  form.ownerId = " 12 ";
  assert.equal(buildCrudFormPayload(fields, form).ownerId, "12");
  form.ownerId = "";
  assert.equal(buildCrudFormPayload(fields, form).ownerId, null);
  form.shelfId = "";
  assert.equal(Object.hasOwn(buildCrudFormPayload(fields, form), "shelfId"), false);
});

test("resolveCrudRouteBoundFieldValues maps route params for route-bound form fields", () => {
  const values = resolveCrudRouteBoundFieldValues(
    [
      { key: "contactId", routeParamKey: "contactId" },
      { key: "name" }
    ],
    {
      contactId: " 2971 "
    }
  );

  assert.deepEqual(values, {
    contactId: "2971"
  });
});

test("applyCrudRouteBoundFieldValues enforces route-bound field values onto target payload", () => {
  const payload = {
    name: "Address one",
    contactId: "123"
  };
  applyCrudRouteBoundFieldValues(
    [
      { key: "contactId", routeParamKey: "contactId" }
    ],
    payload,
    {
      contactId: "2971"
    }
  );

  assert.deepEqual(payload, {
    name: "Address one",
    contactId: "2971"
  });
});

test("resolveCrudFieldErrors returns Vuetify-compatible error arrays", () => {
  assert.deepEqual(resolveCrudFieldErrors({ name: "Name is required." }, "name"), ["Name is required."]);
  assert.deepEqual(resolveCrudFieldErrors({ name: "Name is required." }, "email"), []);
});

test("describeCrudFieldValue gives the server's value as the conflict notice shows it", () => {
  const lookupLabels = { 7: "Bright Hives" };
  const words = { yes: "Yes", no: "No", lookupLabel: (_field, value) => lookupLabels[value] || "" };
  const lookup = { key: "supplierId", component: "lookup" };
  const relationLookup = { key: "ownerId", relation: { kind: "lookup" } };
  const flag = { key: "featured", type: "boolean" };

  // Empty, whatever the field: the notice says the field was cleared.
  for (const empty of [null, undefined, ""]) {
    assert.equal(describeCrudFieldValue(flag, empty, words), "");
    assert.equal(describeCrudFieldValue(lookup, empty, words), "");
  }
  assert.equal(describeCrudFieldValue(flag, true, words), "Yes");
  assert.equal(describeCrudFieldValue(flag, false, words), "No");
  assert.equal(describeCrudFieldValue({ key: "active", type: " Boolean " }, 0, words), "No");
  // A lookup's id, by its option's label, or null while no loaded option holds it.
  assert.equal(describeCrudFieldValue(lookup, 7, words), "Bright Hives");
  assert.equal(describeCrudFieldValue(relationLookup, "9", words), null);
  assert.equal(describeCrudFieldValue({ key: "tags", type: "string" }, ["rare", 2], words), "rare, 2");
  assert.equal(describeCrudFieldValue({ key: "pages", type: "integer" }, 320, words), "320");
});
