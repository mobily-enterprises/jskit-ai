import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import {
  resolveLookupItemLabel,
  resolveLookupFieldDisplayValue,
  resolveRecordTitle
} from "../src/client/composables/crud/crudLookupFieldLabelSupport.js";

// The lookup list is the first page of services, which does not contain the selected service 53.
const useListUrl = new URL("../src/client/composables/records/useList.js", import.meta.url).href;
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url !== useListUrl) return nextLoad(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: "export const useList = (options) => { (globalThis.lookupUseListCalls ||= []).push(options); " +
        "return globalThis.lookupUseListFactory ? globalThis.lookupUseListFactory(options) " +
        ": { items: [{ id: 7, name: 'Bath' }] }; };"
    };
  }
});
const { createCrudLookupFieldRuntime } = await import("../src/client/composables/crud/crudLookupFieldRuntime.js");
hooks.deregister();

const serviceFormFields = [{
  key: "serviceId",
  relation: { kind: "lookup", namespace: "services", valueKey: "id", labelKey: "name" }
}];

test("resolveLookupItemLabel composes name + surname", () => {
  assert.equal(
    resolveLookupItemLabel(
      {
        name: "South",
        surname: "Clinic"
      },
      "name"
    ),
    "South Clinic"
  );
});

test("resolveLookupItemLabel composes firstName + surname", () => {
  assert.equal(
    resolveLookupItemLabel(
      {
        firstName: "Ana",
        surname: "Marin"
      },
      "name"
    ),
    "Ana Marin"
  );
});

test("resolveLookupItemLabel composes firstName + lastName", () => {
  assert.equal(
    resolveLookupItemLabel(
      {
        firstName: "Ana",
        lastName: "Marin"
      },
      "name"
    ),
    "Ana Marin"
  );
});

test("resolveLookupItemLabel falls back to explicit labelKey", () => {
  assert.equal(
    resolveLookupItemLabel(
      {
        clinicName: "Harbor Vet"
      },
      "clinicName"
    ),
    "Harbor Vet"
  );
});

test("resolveLookupItemLabel resolves name when surname is missing", () => {
  assert.equal(
    resolveLookupItemLabel(
      {
        name: "Harbor Vet"
      },
      ""
    ),
    "Harbor Vet"
  );
});

test("resolveLookupItemLabel returns empty when no label fields match", () => {
  assert.equal(resolveLookupItemLabel({ id: 42 }, "name"), "");
});

test("resolveRecordTitle composes name-like fields before fallback key", () => {
  assert.equal(
    resolveRecordTitle(
      {
        firstName: "Ana",
        lastName: "Marin",
        title: "Ignored"
      },
      {
        fallbackKey: "title",
        defaultValue: "Record"
      }
    ),
    "Ana Marin"
  );
});

test("resolveRecordTitle falls back to provided field key", () => {
  assert.equal(
    resolveRecordTitle(
      {
        title: "Harbor Visit"
      },
      {
        fallbackKey: "title",
        defaultValue: "Record"
      }
    ),
    "Harbor Visit"
  );
});

test('resolveRecordTitle falls back to "-" when no title data exists', () => {
  assert.equal(resolveRecordTitle({}, { fallbackKey: "title", defaultValue: "" }), "-");
});

test("resolveLookupFieldDisplayValue returns hydrated label for lookup fields", () => {
  assert.equal(
    resolveLookupFieldDisplayValue(
      {
        vetId: 17,
        lookups: {
          vetId: {
            id: 17,
            name: "Harbor Vet"
          }
        }
      },
      {
        key: "vetId",
        relation: {
          kind: "lookup",
          valueKey: "id",
          labelKey: "name"
        }
      }
    ),
    "Harbor Vet"
  );
});

test("resolveLookupFieldDisplayValue falls back to hydrated valueKey", () => {
  assert.equal(
    resolveLookupFieldDisplayValue(
      {
        vetId: 17,
        lookups: {
          vetId: {
            id: 99
          }
        }
      },
      {
        key: "vetId",
        relation: {
          kind: "lookup",
          valueKey: "id",
          labelKey: "name"
        }
      }
    ),
    99
  );
});

test("resolveLookupFieldDisplayValue falls back to raw id when lookup is not hydrated", () => {
  assert.equal(
    resolveLookupFieldDisplayValue(
      {
        vetId: 17
      },
      {
        key: "vetId",
        relation: {
          kind: "lookup",
          valueKey: "id",
          labelKey: "name"
        }
      }
    ),
    17
  );
});

test("resolveLookupFieldDisplayValue supports custom lookup container key", () => {
  assert.equal(
    resolveLookupFieldDisplayValue(
      {
        vetId: 17,
        lookupData: {
          vetId: {
            id: 17,
            name: "Harbor Vet"
          }
        }
      },
      {
        key: "vetId",
        relation: {
          kind: "lookup",
          containerKey: "lookupData",
          valueKey: "id",
          labelKey: "name"
        }
      }
    ),
    "Harbor Vet"
  );
});

test("resolveLookupFieldDisplayValue falls back to alias-keyed lookups for relationship-backed fields", () => {
  assert.equal(
    resolveLookupFieldDisplayValue(
      {
        vetId: "17",
        lookups: {
          vet: {
            id: "17",
            name: "Harbor Vet"
          }
        }
      },
      {
        key: "vetId",
        relation: {
          kind: "lookup",
          valueKey: "id",
          labelKey: "name"
        }
      }
    ),
    "Harbor Vet"
  );
});

test("resolveLookupFieldDisplayValue returns raw value for non-lookup fields", () => {
  assert.equal(
    resolveLookupFieldDisplayValue(
      {
        firstName: "Ana"
      },
      {
        key: "firstName"
      }
    ),
    "Ana"
  );
});

test("resolveLookupFieldDisplayValue supports scalar lookup descriptor arguments", () => {
  assert.equal(
    resolveLookupFieldDisplayValue(
      {
        vetId: 17,
        lookups: {
          vetId: {
            id: 17,
            name: "Harbor Vet"
          }
        }
      },
      "vetId",
      "lookup",
      "id",
      "name"
    ),
    "Harbor Vet"
  );
});

test("lookup items never title the selected value with its raw id", () => {
  const { resolveLookupItems } = createCrudLookupFieldRuntime({ formFields: serviceFormFields });
  const listed = [{ value: "7", label: "Bath", record: { id: 7, name: "Bath" } }];

  assert.deepEqual(resolveLookupItems("serviceId", { selectedValue: 53, selectedRecord: { serviceId: 53 } }), listed);
  assert.deepEqual(
    resolveLookupItems("serviceId", {
      selectedValue: 53,
      selectedRecord: { serviceId: 53, lookups: { serviceId: { id: 53 } } }
    }),
    listed
  );
  assert.deepEqual(
    resolveLookupItems("serviceId", {
      selectedValue: 53,
      selectedRecord: { serviceId: 53, lookups: { serviceId: { id: 53, name: "Daycare - One Day" } } }
    }),
    [{ value: "53", label: "Daycare - One Day", record: { id: 53, name: "Daycare - One Day" } }, ...listed]
  );
});

// A lookup field shows no load error of its own, so its options keep the shell's request recovery banner, which
// useList leaves out for a screen that shows its own.
test("a lookup field's options read asks for the shell's request recovery", () => {
  globalThis.lookupUseListCalls = [];
  createCrudLookupFieldRuntime({ formFields: serviceFormFields });

  // Two reads: the options page and the by-id read of a selected value past it.
  assert.deepEqual(
    globalThis.lookupUseListCalls.map((call) => [call.placementSource, call.requestRecovery]),
    [["lookup.serviceId", true], ["lookup.serviceId.selected", true]]
  );
});

test("a lookup relation without valueKey reads its options by id, as every other lookup reader does", () => {
  const { resolveLookupItems } = createCrudLookupFieldRuntime({
    formFields: [{ key: "roomId", relation: { kind: "lookup", namespace: "rooms", labelKey: "name" } }]
  });

  assert.deepEqual(resolveLookupItems("roomId"), [
    { value: "7", label: "Bath", record: { id: 7, name: "Bath" } }
  ]);
});

// The options are one page: a selected record past it, with no hydrated label, is read by id before the field gives up
// on it, and only an id the server does not return stays unlisted (the field's "Unavailable option").
test("a selected lookup value past the first options page is read by id for its label", async () => {
  const { nextTick } = await import("vue");
  const serverRecords = [{ id: 53, name: "Daycare - One Day" }];
  globalThis.lookupUseListFactory = (options) => {
    if (!String(options.placementSource || "").endsWith(".selected")) {
      return { items: [{ id: 7, name: "Bath" }] };
    }
    return {
      get items() {
        if (!options.readEnabled.value) {
          return [];
        }
        const ids = options.requestQueryParams({}).id.map(String);
        return serverRecords.filter((record) => ids.includes(String(record.id)));
      }
    };
  };
  try {
    const { resolveLookupItems } = createCrudLookupFieldRuntime({ formFields: serviceFormFields });
    const listed = { value: "7", label: "Bath", record: { id: 7, name: "Bath" } };
    const read = () => resolveLookupItems("serviceId", { selectedValue: 53, selectedRecord: { serviceId: 53 } });

    read();
    await nextTick();
    assert.deepEqual(read(), [
      { value: "53", label: "Daycare - One Day", record: { id: 53, name: "Daycare - One Day" } },
      listed
    ]);

    const missing = () => resolveLookupItems("serviceId", { selectedValue: 99, selectedRecord: { serviceId: 99 } });
    missing();
    await nextTick();
    assert.deepEqual(missing(), [listed]);
  } finally {
    delete globalThis.lookupUseListFactory;
  }
});

// While the by-id read of a selected value runs, the field is loading, so it does not call a valid record
// "Unavailable option" before that read answers.
test("a lookup field is loading while its selected value is read by id", () => {
  let reading = true;
  globalThis.lookupUseListFactory = (options) => {
    if (!String(options.placementSource || "").endsWith(".selected")) {
      return { items: [{ id: 7, name: "Bath" }], isInitialLoading: false, isFetching: false };
    }
    return {
      get items() {
        return reading ? [] : [{ id: 53, name: "Daycare - One Day" }];
      },
      isInitialLoading: false,
      get isFetching() {
        return options.readEnabled.value && reading;
      }
    };
  };
  try {
    const { resolveLookupItems, resolveLookupLoading } = createCrudLookupFieldRuntime({ formFields: serviceFormFields });
    const read = () => resolveLookupItems("serviceId", { selectedValue: 53, selectedRecord: { serviceId: 53 } });

    assert.equal(resolveLookupLoading("serviceId"), false);
    read();
    assert.equal(resolveLookupLoading("serviceId"), true);

    reading = false;
    assert.equal(resolveLookupLoading("serviceId"), false);
    assert.equal(read()[0].label, "Daycare - One Day");
  } finally {
    delete globalThis.lookupUseListFactory;
  }
});
