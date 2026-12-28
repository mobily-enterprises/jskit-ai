import assert from "node:assert/strict";
import test from "node:test";
import { h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { importComponent, mountNodes, stubComponents } from "./support/componentHarness.js";

const CrudListScreen = await importComponent("CrudListScreen.vue");

// A click's target, as the browser gives it: the element the person clicked, which `closest()` matches when the
// element is itself one of the selector's alternatives (a tag, or an attribute selector such as [role='checkbox']).
class ClickTarget {
  constructor(tag, attributes = {}) {
    this.tag = tag;
    this.attributes = attributes;
  }

  closest(selector) {
    const matches = selector.split(",").map((part) => part.trim()).some((part) => {
      const attribute = /^\[([\w-]+)='([^']*)'\]$/u.exec(part);
      return attribute ? this.attributes[attribute[1]] === attribute[2] : part === this.tag;
    });
    return matches ? this : null;
  }
}

const BOOKS = Object.freeze([{ id: "1", title: "Kindred" }, { id: "2", title: "Dune" }]);

async function mountList(t, { hasViewUrl = true, hasEditUrl = true, synthetic = false } = {}) {
  const previousElement = globalThis.Element;
  globalThis.Element = ClickTarget;
  t.after(() => { globalThis.Element = previousElement; });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/books", component: { render: () => null } },
      { path: "/books/:id", component: { render: () => null } },
      { path: "/books/:id/edit", component: { render: () => null } }
    ]
  });
  await router.push("/books?sort=title");
  const pushes = [];
  const push = router.push.bind(router);
  router.push = (to) => {
    pushes.push(to);
    return push(to);
  };
  const rows = BOOKS.map((record, index) => ({ key: `record:${record.id}`, recordKey: record.id, record, index, synthetic: false }));
  if (synthetic) {
    rows.unshift({ key: "synthetic:prepend:total", recordKey: "total", record: { id: "total", title: "Total" }, index: -1, synthetic: true });
  }
  const screen = {
    records: {
      searchEnabled: false,
      showListSkeleton: false,
      loadError: "",
      isFetching: false,
      hasMore: false,
      reload() {},
      resolveViewUrl: (record) => (hasViewUrl ? `/books/${record.id}` : ""),
      resolveEditUrl: (record) => (hasEditUrl ? `/books/${record.id}/edit` : "")
    },
    bulkActions: { hasActions: false },
    rowActions: { hasActions: false, hasVisibleActionsFor: () => false },
    listFilters: {},
    filterRuntime: {},
    displayRows: rows,
    selectableRows: [],
    listPrimaryAction: "",
    hasViewUrl,
    hasEditUrl,
    resolveRecordTitle: (record) => record.title,
    formatListCardValue: (value) => value
  };
  const { all } = mountNodes(t, { render: () => h(CrudListScreen, { screen }) }, (app) => {
    app.use(router);
    stubComponents(app, { VBtn: "button", VCard: "div", VTable: "table", VIcon: "i", VTooltip: "span", VCheckboxBtn: "input" });
  });
  const tableRows = all().filter((item) => item.type === "tr" && typeof item.props.onClick === "function");
  return { pushes, tableRows };
}

test("a click on a table row opens its record's view, keeping the list's query", async (t) => {
  const { pushes, tableRows } = await mountList(t);

  tableRows[1].props.onClick({ target: new ClickTarget("td") });
  assert.deepEqual(pushes, [{ path: "/books/2", query: { sort: "title" } }]);
});

test("a click on a row's own control does what the control does, and opens nothing", async (t) => {
  const { pushes, tableRows } = await mountList(t);

  for (const target of [
    new ClickTarget("button"),
    new ClickTarget("a"),
    new ClickTarget("input"),
    new ClickTarget("div", { role: "checkbox" }),
    new ClickTarget("span", { role: "button" })
  ]) {
    tableRows[0].props.onClick({ target });
  }
  assert.deepEqual(pushes, []);
});

test("a list without a view opens a row's edit page, and a list with neither opens nothing", async (t) => {
  const editOnly = await mountList(t, { hasViewUrl: false });
  editOnly.tableRows[0].props.onClick({ target: new ClickTarget("td") });
  assert.deepEqual(editOnly.pushes, [{ path: "/books/1/edit", query: { sort: "title" } }]);

  const neither = await mountList(t, { hasViewUrl: false, hasEditUrl: false });
  neither.tableRows[0].props.onClick({ target: new ClickTarget("td") });
  assert.deepEqual(neither.pushes, []);
});

test("a synthetic row, such as a total, opens nothing", async (t) => {
  const { pushes, tableRows } = await mountList(t, { synthetic: true });

  tableRows[0].props.onClick({ target: new ClickTarget("td") });
  assert.deepEqual(pushes, []);
  tableRows[1].props.onClick({ target: new ClickTarget("td") });
  assert.deepEqual(pushes, [{ path: "/books/1", query: { sort: "title" } }]);
});
