import test from "node:test";
import assert from "node:assert/strict";
import { createHooksToCollectChildren } from "../src/server/createHooksToCollectChildren.js";

test("createHooksToCollectChildren batches children and hydrates returned records", async () => {
  const calls = [];
  const hooks = createHooksToCollectChildren({
    childKey: "pets",
    childOwnerIdKey: "contactId",
    async listChildren(contactIds = [], options = {}) {
      calls.push({
        contactIds,
        options
      });
      return [
        { id: 100, contactId: 7, name: "Milo" },
        { id: 101, contactId: 7, name: "Luna" },
        { id: 200, contactId: 8, name: "Mochi" }
      ];
    }
  });

  const context = {
    callOptions: {
      trx: { id: "trx-1" },
      context: { workspace: { id: "workspace-1" } }
    },
    state: {}
  };
  const records = [{ id: 7, firstName: "Tony" }, { id: 8, firstName: "Sara" }, { id: 7, firstName: "Tony2" }];

  await hooks.afterQuery(records, context);
  const hydrated = records.map((record) => hooks.transformReturnedRecord(record, context));

  assert.deepEqual(calls, [
    {
      contactIds: [7, 8],
      options: context.callOptions
    }
  ]);
  assert.deepEqual(hydrated[0].lookups?.pets?.map((entry) => entry.name), ["Milo", "Luna"]);
  assert.deepEqual(hydrated[1].lookups?.pets?.map((entry) => entry.name), ["Mochi"]);
});

test("createHooksToCollectChildren supports childRepository + childListMethod shorthand", async () => {
  const calls = [];
  const childRepository = {
    async listByContactIds(contactIds = [], options = {}) {
      calls.push({
        contactIds,
        options
      });
      return [{ id: 1, contactId: 9 }];
    }
  };
  const hooks = createHooksToCollectChildren({
    childKey: "pets",
    childOwnerIdKey: "contactId",
    childRepository,
    childListMethod: "listByContactIds"
  });

  const context = {
    callOptions: {
      trx: { id: "trx-2" }
    },
    state: {}
  };
  await hooks.afterQuery([{ id: 9 }], context);
  const hydrated = hooks.transformReturnedRecord({ id: 9 }, context);

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].contactIds, [9]);
  assert.deepEqual(calls[0].options, {
    trx: context.callOptions.trx
  });
  assert.equal(hydrated.lookups?.pets?.length, 1);
});

test("createHooksToCollectChildren reads every child of the page in one childRepository.queryAll by default", async () => {
  const calls = [];
  const childRepository = {
    async queryAll(params = {}, options = {}) {
      calls.push({
        params,
        options
      });
      return [{ id: 11, customerId: 9, name: "Milo" }];
    }
  };
  const hooks = createHooksToCollectChildren({
    childKey: "pets",
    childRepository,
    childForeignKey: "customerId"
  });

  const context = {
    callOptions: {
      trx: { id: "trx-4" }
    },
    state: {}
  };
  await hooks.afterQuery([{ id: 9 }, { id: 10 }], context);
  const hydrated = hooks.transformReturnedRecord({ id: 9 }, context);

  assert.deepEqual(calls, [
    {
      params: { filters: { customerId: [9, 10] } },
      options: context.callOptions
    }
  ]);
  assert.equal(hydrated.lookups?.pets?.length, 1);
  assert.deepEqual(hooks.transformReturnedRecord({ id: 10 }, context).lookups?.pets, []);
});

test("createHooksToCollectChildren supports override hooks for parent id, child owner id, call options, and attach", async () => {
  const calls = [];
  const hooks = createHooksToCollectChildren({
    childKey: "pets",
    listChildren(contactIds = [], options = {}) {
      calls.push({
        contactIds,
        options
      });
      return [{ id: "p-1", ownerId: "contact-15" }];
    },
    getParentId(record = {}) {
      return `contact-${record.contactId}`;
    },
    getChildOwnerId(child = {}) {
      return child.ownerId;
    },
    buildChildCallOptions({ callOptions = {}, ownerIds = [] } = {}) {
      return {
        trx: callOptions.trx || null,
        includeArchived: ownerIds.length > 0
      };
    },
    attachChildren(record = {}, children = []) {
      return {
        ...record,
        petCount: children.length
      };
    }
  });

  const context = {
    callOptions: {
      trx: { id: "trx-3" }
    },
    state: {}
  };
  await hooks.afterQuery([{ contactId: 15 }], context);
  const hydrated = hooks.transformReturnedRecord({ contactId: 15 }, context);

  assert.deepEqual(calls, [
    {
      contactIds: ["contact-15"],
      options: {
        trx: context.callOptions.trx,
        includeArchived: true
      }
    }
  ]);
  assert.deepEqual(hydrated, {
    contactId: 15,
    petCount: 1
  });
});

test("createHooksToCollectChildren validates required configuration", async () => {
  assert.throws(
    () =>
      createHooksToCollectChildren({
        childOwnerIdKey: "contactId",
        async listChildren() {
          return [];
        }
      }),
    /requires childKey/
  );

  assert.throws(
    () =>
      createHooksToCollectChildren({
        childKey: "pets",
        async listChildren() {
          return [];
        }
      }),
    /requires childOwnerIdKey, childForeignKey, or getChildOwnerId/
  );

  assert.throws(
    () =>
      createHooksToCollectChildren({
        childKey: "pets"
      }),
    /requires listChildren\(ids, options, ctx\) or childRepository/
  );

  assert.throws(
    () =>
      createHooksToCollectChildren({
        childKey: "pets",
        childRepository: {
          async queryAll() {
            return [];
          }
        }
      }),
    /requires childForeignKey when it reads childRepository\.queryAll/
  );

  assert.throws(
    () =>
      createHooksToCollectChildren({
        childKey: "pets",
        childForeignKey: "customerId",
        childRepository: {
          async listByIds() {
            return [];
          }
        }
      }),
    /requires childRepository\.queryAll to be a function, or a childListMethod/
  );

  const hooks = createHooksToCollectChildren({
    childKey: "pets",
    childOwnerIdKey: "contactId",
    async listChildren() {
      return "not-an-array";
    }
  });
  await assert.rejects(
    () =>
      hooks.afterQuery([{ id: 7 }], {
        state: {},
        callOptions: {}
      }),
    /listChildren must return an array/
  );
});

test("createHooksToCollectChildren requires ctx.state during afterQuery", async () => {
  const hooks = createHooksToCollectChildren({
    childKey: "pets",
    childOwnerIdKey: "contactId",
    async listChildren() {
      return [];
    }
  });

  await assert.rejects(
    () => hooks.afterQuery([{ id: 1 }], {}),
    /requires ctx\.state object/
  );
});

test("createHooksToCollectChildren names the in-filter a child table must declare for its foreign key", async () => {
  const refusal = Object.assign(new Error("Value could not be cast to the required type."), {
    code: "REST_API_VALIDATION",
    details: { fields: ["queryParams.filters.customerId"] }
  });
  const hooks = createHooksToCollectChildren({
    childKey: "pets",
    childForeignKey: "customerId",
    childRepository: {
      async queryAll() {
        throw refusal;
      }
    }
  });

  const error = await hooks.afterQuery([{ id: 9 }], { state: {}, callOptions: {} }).then(
    () => assert.fail("expected the read to fail"),
    (failure) => failure
  );
  assert.match(error.message, /reads the children of a page with one customerId filter listing every owner id/u);
  assert.match(error.message, /customerId: \{ \.\.\., search: \{ type: "array", filterOperator: "in" \} \}/u);
  assert.equal(error.cause, refusal);

  // Any other failure passes through untouched.
  const other = new Error("connection lost");
  const passing = createHooksToCollectChildren({
    childKey: "pets",
    childForeignKey: "customerId",
    childRepository: {
      async queryAll() {
        throw other;
      }
    }
  });
  await assert.rejects(() => passing.afterQuery([{ id: 9 }], { state: {}, callOptions: {} }), (failure) => failure === other);
});

test("createHooksToCollectChildren passes childForeignKey to a named childListMethod and refuses listByForeignIds without it", async () => {
  const calls = [];
  const childRepository = {
    async listByForeignIds(ids, foreignKey, options, hookContext) {
      calls.push({ ids, foreignKey, options, hookContext });
      return [{ id: 31, ownerId: 4 }];
    }
  };
  const hooks = createHooksToCollectChildren({
    childKey: "pets",
    childRepository,
    childListMethod: "listByForeignIds",
    childForeignKey: "ownerId"
  });

  const context = { callOptions: { trx: { id: "trx-5" } }, state: {} };
  await hooks.afterQuery([{ id: 4 }], context);

  assert.deepEqual(calls, [{ ids: [4], foreignKey: "ownerId", options: context.callOptions, hookContext: context }]);
  assert.deepEqual(hooks.transformReturnedRecord({ id: 4 }, context).lookups, { pets: [{ id: 31, ownerId: 4 }] });

  assert.throws(
    () =>
      createHooksToCollectChildren({
        childKey: "pets",
        childOwnerIdKey: "ownerId",
        childRepository,
        childListMethod: "listByForeignIds"
      }),
    {
      name: "TypeError",
      message: "createHooksToCollectChildren requires childForeignKey when using childRepository.listByForeignIds."
    }
  );
  assert.throws(
    () =>
      createHooksToCollectChildren({
        childKey: "pets",
        childForeignKey: "ownerId",
        childRepository,
        childListMethod: "listByOwners"
      }),
    { name: "TypeError", message: "createHooksToCollectChildren requires childRepository.listByOwners to be a function." }
  );
});

test("createHooksToCollectChildren attaches children on the record itself when attachToLookupContainer is false", async () => {
  const hooks = createHooksToCollectChildren({
    childKey: "pets",
    childOwnerIdKey: "contactId",
    attachToLookupContainer: false,
    listChildren: async () => [{ id: 1, contactId: 5 }]
  });
  const context = { callOptions: {}, state: {} };
  await hooks.afterQuery([{ id: 5 }], context);

  assert.deepEqual(hooks.transformReturnedRecord({ id: 5, name: "Tony" }, context), {
    id: 5,
    name: "Tony",
    pets: [{ id: 1, contactId: 5 }]
  });
});

test("createHooksToCollectChildren reads the container key from lookupContainerKey, then runtime.lookup.containerKey", async () => {
  const listChildren = async () => [{ id: 1, contactId: 5 }];
  const child = { id: 1, contactId: 5 };

  const explicit = createHooksToCollectChildren({
    childKey: "pets",
    childOwnerIdKey: "contactId",
    lookupContainerKey: "related",
    listChildren
  });
  const explicitContext = { callOptions: {}, state: {}, runtime: { lookup: { containerKey: "fromRuntime" } } };
  await explicit.afterQuery([{ id: 5 }], explicitContext);
  assert.deepEqual(explicit.transformReturnedRecord({ id: 5, related: { owner: { id: 2 } } }, explicitContext), {
    id: 5,
    related: { owner: { id: 2 }, pets: [child] }
  });

  const fromRuntime = createHooksToCollectChildren({
    childKey: "pets",
    childOwnerIdKey: "contactId",
    listChildren
  });
  const runtimeContext = { callOptions: {}, state: {}, runtime: { lookup: { containerKey: "fromRuntime" } } };
  await fromRuntime.afterQuery([{ id: 5 }], runtimeContext);
  assert.deepEqual(fromRuntime.transformReturnedRecord({ id: 5 }, runtimeContext), {
    id: 5,
    fromRuntime: { pets: [child] }
  });
});
