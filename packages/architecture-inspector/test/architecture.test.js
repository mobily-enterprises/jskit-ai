import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { inspectVueArchitecture } from "../src/inspectVueArchitecture.js";
import { hashText, project } from "./support/inspection.js";

test('source import evidence resolves configured aliases and project-root paths without treating every target export as imported', async t => {
  const { root, input } = await project(t, {
    'src/tools.js': 'export function run() {} export function internal() {}',
    'src/use.vue': '<template>Use</template>\n<script setup>import { run as invoke } from "@/tools.js"; import * as tools from "/src/tools.js"; invoke();</script>',
    'outside.js': 'import { run } from "@/tools.js";',
  }, { discovery: { id: 'unused', adapter: 'native', surface: 'app', mode: 'registered', registrations: [], pageRoots: [] } });
  const result = await inspectVueArchitecture({ projectRoot: root, input, aliases: { '@': 'src' } });
  assert.equal(result.imports.length, 3);
  assert.ok(result.imports.every(use => use.targetFile === 'src/tools.js' && use.resolution === 'resolved'));
  assert.deepEqual(result.imports.map(use => use.names).sort(), [['*'], ['run'], ['run']].sort());
  assert.equal(result.imports.some(use => use.names.includes('internal')), false);
  for (const use of result.imports) {
    const range = use.evidence[0];
    const line = (await readFile(path.join(root, range.path), 'utf8')).split('\n')[range.start.line - 1];
    assert.match(line.slice(range.start.column - 1, range.end.column - 1), /^import /);
  }
  assert.equal(result.inputs.some(file => file.path.startsWith('node_modules/')), false);
});

test('imports through a package subpath pattern resolve to the file the pattern serves', async t => {
  const { root, input } = await project(t, {
    'package.json': '{}',
    'packages/runtime/src/server/store.js': 'export function readStore() {}',
    'src/use.js': 'import { readStore } from "@local/runtime/server/store"; import { missing } from "@local/runtime/server/absent"; readStore();',
  }, { discovery: { id: 'unused', adapter: 'native', surface: 'app', mode: 'registered', registrations: [], pageRoots: [] } });
  input.packages = [{ id: 'package:runtime', name: '@local/runtime', root: 'packages/runtime', manifest: 'package.json', opaque: false,
    entryPoints: [{ importPath: './server/*', file: 'packages/runtime/src/server/*.js' }] }];
  const result = await inspectVueArchitecture({ projectRoot: root, input, aliases: { '@': 'src' } });
  const uses = result.imports.filter(use => use.evidence[0].path === 'src/use.js');
  // The pattern serves only files that exist; an absent subpath stays unresolved.
  assert.deepEqual(uses.map(use => [use.resolution, use.targetFile, use.names]), [['resolved', 'packages/runtime/src/server/store.js', ['readStore']]]);
});

test('binary asset imports do not prevent route and cross-file import inspection', async t => {
  const { root, input } = await project(t, {
    'routes.js': 'import { createRouter } from "vue-router"; import Screen from "./Screen.vue"; createRouter({ routes: [{ path: "/", component: Screen }] });',
    'Screen.vue': '<script setup>import image from "@/image.png";</script><template><img :src="image" /></template>',
    'src/image.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]),
  }, { discovery: { id: 'app', adapter: 'vue-registered-router', surface: 'app', mode: 'registered', registrations: ['routes.js'], pageRoots: [] } });
  const result = await inspectVueArchitecture({ projectRoot: root, input, aliases: { '@': 'src' } });
  assert.equal(result.pages.length, 1);
  assert.equal(result.pages[0].file, 'Screen.vue');
  assert.ok(result.imports.some(use => use.targetFile === 'src/image.png' && use.names.includes('default')));
  assert.ok(result.inputs.some(file => file.path === 'src/image.png' && file.hash === input.files.find(file => file.path === 'src/image.png').hash));
  assert.deepEqual(result.diagnostics, []);
});

test("explicit registered routes discover real pages and referenced shared elements", async t => {
  const source = {
    "routes.ts": 'import { createRouter } from "vue-router";\nimport Checkout from "./views/Checkout.vue";\nconst routes = [{ path: "/shop", component: Checkout, children: [{ path: "detail", component: () => import("./views/Detail.vue") }] }];\ncreateRouter({ routes });\n',
    "views/Checkout.vue": '<template><SharedForm /></template>\n<script setup>import SharedForm from "../packages/payments/SharedForm.vue"; import Unused from "../Unused.vue";</script>\n',
    "views/Detail.vue": '<template>Detail</template>\n',
    "packages/payments/SharedForm.vue": '<template><button @click="save">Save</button></template>\n<script setup>async function save() { await fetch("/api/save", { method: "POST" }); } function unused() { fetch("/api/unused"); }</script>\n',
    "Unused.vue": '<template>Unused</template>\n',
    "engine/Feature.js": 'import { defineFeature } from "@jskit-ai/kernel/server/features";\nexport const feature = defineFeature({ setup({ http }) { http.router.register("POST", "/save", {}, async () => ({ ok: true })); } });\n',
  };
  const { root, input } = await project(t, source, { discovery: { id: "shop", adapter: "vue-registered-router", surface: "app", mode: "registered", registrations: ["routes.ts"], pageRoots: [], componentRoots: [] } });
  const result = await inspectVueArchitecture({ projectRoot: root, input, httpScope: "shop", apiBasePath: "/api" });
  assert.equal(result.pages.length, 2);
  assert.equal(result.registrations[1].identity, "/shop/detail");
  assert.equal(result.pages.find(page => page.file === "views/Detail.vue").parentId, result.pages.find(page => page.file === "views/Checkout.vue").id);
  assert.deepEqual(result.components.map(component => component.file), ["packages/payments/SharedForm.vue"]);
  assert.equal(result.operationUses.length, 1);
  assert.equal(result.operationUses[0].key.operation, "/api/save");
  assert.deepEqual(result.entryOperations[0].key, result.operationUses[0].key);
  assert.equal(result.entryOperations[0].controllerFile, "engine/Feature.js");
  const use = result.componentUses[0];
  const range = use.evidence[0];
  assert.equal(source[range.path].split("\n")[range.start.line - 1].slice(range.start.column - 1, range.end.column - 1), "<SharedForm />");
});

test("filesystem routing reuses the Vue Router scanner without generated files or watchers", async t => {
  const { root, input } = await project(t, {
    "vite.config.mjs": 'import VueRouter from "vue-router/vite";\nVueRouter({ routesFolder: "pages", dts: "generated-router.d.ts", nestedChildren: false });\n',
    "pages/shop.vue": '<template><router-view /></template>\n',
    "pages/shop/index.vue": '<template>Shop index</template>\n',
    "pages/shop/[id].vue": '<template>Shop detail</template>\n',
    "pages/shop/helper.ts": 'export const helper = true;\n',
  }, { discovery: { id: "shop", adapter: "jskit", surface: "app", mode: "filesystem", registrations: ["vite.config.mjs"], pageRoots: ["pages"], componentRoots: [] } });
  const result = await inspectVueArchitecture({ projectRoot: root, input });
  assert.equal(result.pages.length, 3);
  assert.equal(result.pages.find(page => page.file === "pages/shop/index.vue").title, "shop");
  assert.deepEqual(result.registrations.map(({ identity, pageId }) => [identity, pageId]), [
    ["/shop", "page:app:pages/shop.vue"],
    ["/shop", "page:app:pages/shop/index.vue"],
    ["/shop/:id", "page:app:pages/shop/[id].vue"],
  ]);
  assert.equal(result.pages.some(page => page.file.endsWith("helper.ts")), false);
  await assert.rejects(readFile(path.join(root, "generated-router.d.ts")), { code: "ENOENT" });
  assert.deepEqual((await readdir(root)).sort(), ["pages", "vite.config.mjs"]);
});

test("filesystem registrations follow route paths rather than scan order", async t => {
  const { root, input } = await project(t, {
    "vite.config.mjs": 'import VueRouter from "vue-router/vite";\nVueRouter({ routesFolder: "pages" });\n',
    "pages/zeta.vue": '<template>Zeta</template>\n',
    "pages/mid.vue": '<template>Mid</template>\n',
    "pages/alpha/[id].vue": '<template>Alpha detail</template>\n',
    "pages/alpha.vue": '<template><router-view /></template>\n',
  }, { discovery: { id: "app", adapter: "jskit", surface: "app", mode: "filesystem", registrations: ["vite.config.mjs"], pageRoots: ["pages"], componentRoots: [] } });
  const result = await inspectVueArchitecture({ projectRoot: root, input });
  assert.deepEqual(result.registrations.map(({ id, identity }) => [id, identity]), [
    ["registration:app:0", "/alpha"],
    ["registration:app:1", "/alpha/:id"],
    ["registration:app:2", "/mid"],
    ["registration:app:3", "/zeta"],
  ]);
});

test("dynamic registration and unsupported routing adapters do not invent pages", async t => {
  const { root, input } = await project(t, { "routes.js": 'import { createRouter } from "vue-router"; createRouter({ routes: makeRoutes() });\n' }, { discovery: { id: "dynamic", adapter: "vue-registered-router", surface: "app", mode: "registered", registrations: ["routes.js"], pageRoots: [] } });
  const result = await inspectVueArchitecture({ projectRoot: root, input });
  assert.equal(result.pages.length, 0);
  assert.equal(result.capabilities.pages, "unsupported");
  assert.deepEqual(result.diagnostics, [{ code: "ROUTES_DYNAMIC", message: "Registered routes need a literal route array or its local binding.", path: "routes.js" }]);
  input.uiDiscovery.discoveries[0].adapter = "native-scenes";
  const other = await inspectVueArchitecture({ projectRoot: root, input });
  assert.equal(other.pages.length, 0);
  assert.equal(other.capabilities.pages, "unsupported");
  assert.deepEqual(other.diagnostics, [{ code: "UI_ADAPTER_UNAVAILABLE", message: "No Vue inspector is available for native-scenes." }]);
});

test('actual library component uses reference the declared package boundary without opening its internals', async t => {
  const { root, input } = await project(t, {
    'routes.js': 'import { createRouter } from "vue-router"; import Screen from "./Screen.vue"; createRouter({ routes: [{ path: "/", component: Screen }] });',
    'Screen.vue': '<template><LibraryButton /></template>\n<script setup>import { Button as LibraryButton, Unused } from "widgets";</script>',
  }, { discovery: { id: 'library', adapter: 'vue-registered-router', surface: 'app', mode: 'registered', registrations: ['routes.js'], pageRoots: [] } });
  input.packages = [{ id: 'package:widgets', name: 'widgets', root: 'node_modules/widgets', manifest: 'package.json', opaque: true, entryPoints: [{ importPath: '.', file: 'node_modules/widgets/index.js' }] }];
  input.packageIdentity = 'inspected-package-identity';
  const result = await inspectVueArchitecture({ projectRoot: root, input });
  assert.equal(result.packageIdentity, input.packageIdentity);
  assert.equal(result.components.length, 1);
  assert.equal(result.components[0].file, null);
  assert.deepEqual(result.components[0].origin, { kind: 'package', packageId: 'package:widgets', importPath: '.', symbol: 'Button' });
  assert.equal(result.componentUses[0].componentId, result.components[0].id);
  assert.equal(result.inputs.some(entry => entry.path.startsWith('node_modules/')), false);
});


test('used CRUD screens resolve resources through workspace barrels to exported controller declarations', async t => {
  const source = {
    'package.json': '{}',
    'routes.js': 'import { createRouter } from "vue-router"; import Screen from "./Screen.vue"; createRouter({ routes: [{ path: "/new", component: Screen }] });',
    'Screen.vue': '<template><CrudAddEditScreen :screen="screen" /></template>\n<script setup>import CrudAddEditScreen from "@jskit-ai/http-web/client/components/CrudAddEditScreen"; import { useCrudAddEditScreen } from "@jskit-ai/http-web/client/composables/useCrudAddEditScreen"; import { resource } from "@local/resource/shared"; const screen = useCrudAddEditScreen({ resource, operationName: "create", addEditOptions: { apiSuffix: "/names" } }); const unused = useCrudAddEditScreen({ resource, operationName: "view" });</script>',
    'packages/resource/shared.js': 'export { resource } from "./resource.js";',
    'packages/resource/resource.js': 'import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource"; import { defineCrudContract } from "@jskit-ai/resource-crud-core/shared/crudContract"; const nameResource = defineTableResource({ name: "names", tableName: "names", ownership: "public", schema: { name: { type: "string" } } }); export const resource = defineCrudContract(nameResource, { namespace: "names", operations: ["list", "create"] });',
    'packages/resource/Feature.js': 'import { defineCrudFeature } from "@jskit-ai/crud-core/server/defineCrudFeature"; import { resource } from "./resource.js"; export const NamesFeature = defineCrudFeature({ crud: resource, surface: "home", relativePath: "/names" });',
    'packages/resource/Disabled.js': 'import { defineCrudFeature } from "@jskit-ai/crud-core/server/defineCrudFeature"; import { resource } from "./resource.js"; export const Disabled = defineCrudFeature({ crud: resource, surface: "home", routes: false });',
  };
  const { root, input } = await project(t, source, { discovery: { id: 'crud', adapter: 'vue-registered-router', surface: 'home', mode: 'registered', registrations: ['routes.js'] } });
  input.packages = [{ id: 'package:local', name: '@local/resource', root: 'packages/resource', manifest: 'package.json', opaque: false, entryPoints: [{ importPath: './shared', file: 'packages/resource/shared.js' }] }];
  const options = { projectRoot: root, input, httpScope: 'app' };
  const result = await inspectVueArchitecture(options);
  assert.equal(result.operationUses.length, 1);
  assert.equal(result.entryOperations.length, 2);
  const receiving = result.entryOperations.find(entry => entry.key.operation === 'names:create');
  assert.deepEqual(receiving.key, result.operationUses[0].key);
  assert.equal(receiving.controllerFile, 'packages/resource/Feature.js');
  assert.ok(result.operationUses[0].evidence.some(entry => entry.path === 'packages/resource/resource.js'));
  assert.ok(!result.entryOperations.some(entry => entry.controllerFile.endsWith('Disabled.js')));
  await writeFile(path.join(root, 'Screen.vue'), source['Screen.vue'].replace('apiSuffix: "/names"', 'apiSuffix: "/other"'));
  input.files.find(entry => entry.path === 'Screen.vue').hash = hashText(await readFile(path.join(root, 'Screen.vue')));
  const otherPath = await inspectVueArchitecture(options);
  assert.notDeepEqual(receiving.key, otherPath.operationUses[0].key);
  await writeFile(path.join(root, 'Screen.vue'), source['Screen.vue'].replace('resource, operationName: "create"', 'resource, operationName: "create", client: alternateClient'));
  input.files.find(entry => entry.path === 'Screen.vue').hash = hashText(await readFile(path.join(root, 'Screen.vue')));
  const dynamic = await inspectVueArchitecture(options);
  assert.equal(dynamic.operationUses[0].resolution, 'unresolved');
  assert.equal(dynamic.operationUses[0].key, undefined);
  assert.deepEqual(dynamic.diagnostics, [{ code: 'CRUD_SCREEN_UNRESOLVED', message: 'A used CRUD screen has dynamic resource, operation or transport configuration.', path: 'Screen.vue' }]);
});

test("registered routes that cannot become pages are each reported, and the pages that can are kept", async t => {
  const { root, input } = await project(t, {
    "routes.js": [
      'import { createRouter } from "vue-router";',
      'import Home from "./Home.vue";',
      'import Shared from "./Shared.vue";',
      'import Missing from "./Missing.vue";',
      'import Markup from "./page.html";',
      "const dynamicPath = makePath();",
      "createRouter({ routes: [",
      '  { path: "/", component: Home, children: [{ path: "shared", component: Shared }] },',
      '  { path: "/missing", component: Missing },',
      "  { path: dynamicPath, component: Home },",
      '  { path: "/markup", component: Markup },',
      '  { path: "/shared", component: Shared },',
      "] });",
      "",
    ].join("\n"),
    "Home.vue": '<template><Logo /></template>\n<script setup>import Logo from "./logo.svg";</script>\n',
    "Shared.vue": "<template>Shared</template>\n",
    "page.html": "<p>Markup</p>\n",
    "logo.svg": "<svg></svg>\n",
  }, { discovery: { id: "app", adapter: "vue-registered-router", surface: "app", mode: "registered", registrations: ["routes.js", "absent.js"], pageRoots: [] } });
  const result = await inspectVueArchitecture({ projectRoot: root, input });
  assert.deepEqual(result.registrations.map(({ identity, pageId }) => [identity, pageId]), [
    ["/", "page:app:Home.vue"],
    ["/shared", "page:app:Shared.vue"],
    ["/shared", "page:app:Shared.vue"],
  ]);
  // Registered under Home and at the root, the shared page keeps no parent.
  assert.deepEqual(result.pages.map(({ file, parentId }) => [file, parentId]), [["Home.vue", null], ["Shared.vue", null]]);
  assert.deepEqual(result.diagnostics.map(({ code, path: file }) => [code, file]), [
    ["PAGE_COMPONENT_UNRESOLVED", "routes.js"],
    ["ROUTE_DYNAMIC", "routes.js"],
    ["PAGE_SOURCE_UNAVAILABLE", "page.html"],
    ["PAGE_MULTIPLE_PARENTS", "Shared.vue"],
    ["REGISTRATION_UNAVAILABLE", "absent.js"],
    ["COMPONENT_SOURCE_UNSUPPORTED", "logo.svg"],
  ]);
  assert.equal(result.capabilities.pages, "partial");
});

test("filesystem router options that are not literal and supported, or roots outside the project, are reported", async t => {
  const { root, input } = await project(t, {
    "vite.config.mjs": [
      'import VueRouter from "vue-router/vite";',
      'VueRouter({ routesFolder: "pages", extendRoute: true });',
      'VueRouter({ routesFolder: "../outside" });',
      "",
    ].join("\n"),
    "pages/index.vue": "<template>Home</template>\n",
  }, { discovery: { id: "app", adapter: "jskit", surface: "app", mode: "filesystem", registrations: ["vite.config.mjs"], pageRoots: ["pages"], componentRoots: [] } });
  const result = await inspectVueArchitecture({ projectRoot: root, input });
  assert.deepEqual(result.pages, []);
  assert.equal(result.capabilities.pages, "unsupported");
  assert.deepEqual(result.diagnostics.map(({ code, path: file }) => [code, file]), [
    ["ROUTER_ROOT_INVALID", "vite.config.mjs"],
    ["ROUTER_OPTIONS_UNSUPPORTED", "vite.config.mjs"],
  ]);
});

test("a dynamic CRUD controller declaration, or one without a literal surface, records no entry operation", async t => {
  const resource = 'import { defineTableResource } from "@jskit-ai/resource-core/shared/tableResource"; import { defineCrudContract } from "@jskit-ai/resource-crud-core/shared/crudContract"; const nameResource = defineTableResource({ name: "names", tableName: "names", ownership: "public", schema: { name: { type: "string" } } }); export const resource = defineCrudContract(nameResource, { namespace: "names", operations: ["list", "create"] });';
  const feature = (name, config) => `import { defineCrudFeature } from "@jskit-ai/crud-core/server/defineCrudFeature"; import { resource } from "./resource.js"; export const ${name} = defineCrudFeature(${config});`;
  const { root, input } = await project(t, {
    "server/resource.js": resource,
    "server/Dynamic.js": feature("Dynamic", "makeConfig({ crud: resource })"),
    "server/NoSurface.js": feature("NoSurface", '{ crud: resource, relativePath: "/names" }'),
  });
  const result = await inspectVueArchitecture({ projectRoot: root, input, httpScope: "app" });
  assert.deepEqual(result.entryOperations, []);
  // The default discovery names no Vue adapter; only the controller diagnostics matter here.
  assert.deepEqual(result.diagnostics.filter(({ code }) => code !== "UI_ADAPTER_UNAVAILABLE"), [
    { code: "CRUD_CONTROLLER_UNRESOLVED", message: "A CRUD controller declaration is dynamic.", path: "server/Dynamic.js" },
    { code: "CRUD_CONTROLLER_UNRESOLVED", message: "A CRUD controller needs literal resource, surface and enabled operations.", path: "server/NoSurface.js" },
  ]);
});
