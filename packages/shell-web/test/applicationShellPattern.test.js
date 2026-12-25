import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import { createRenderer, createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { createMemoryHistory, createRouter } from "vue-router";
import { importSfcs } from "./support/importSfc.js";

const patternRoot = new URL("../patterns/application-shell/", import.meta.url);
const sourceRoot = new URL("../src/", import.meta.url);

async function sourceText(directory) {
  const texts = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && /\.(js|vue|css)$/u.test(entry.name)) {
      texts.push(await readFile(path.join(entry.parentPath || entry.path, entry.name), "utf8"));
    }
  }
  return texts.join("\n");
}

test("the application-shell pattern names only shell custom properties the shell reads", async () => {
  const pattern = await readFile(new URL("PATTERN.md", patternRoot), "utf8");
  const source = await sourceText(fileURLToPath(sourceRoot));
  // A whole property name; a family such as `--shell-chrome-*` names none.
  const named = [...new Set(pattern.match(/--shell-[a-z0-9-]*[a-z0-9](?![a-z0-9*-])/gu) || [])];
  const unread = named.filter((property) => !source.includes(property));
  assert.deepEqual(unread, [], "PATTERN.md sends apps to custom properties shell-web/src never reads");
});

// The pattern's link wrappers, each mounted with the shell component it wraps as a stub taking the shell's own label
// types, so a narrower prop type in a wrapper shows as Vue's prop warning.
const wrapperNames = ["MenuLinkItem", "SurfaceAwareMenuLinkItem", "TabLinkItem", "SectionTabLinkItem"];
const wrapperUrls = wrapperNames.map((name) =>
  new URL(`example/src/components/menus/${name}.vue`, patternRoot).href);
const shellLinkStubUrl = `data:text/javascript,${encodeURIComponent(
  "import { h } from \"vue\";" +
  "export default { props: { label: [String, Object], shortLabel: [String, Object] }, setup: () => () => h(\"link\") };"
)}`;
const wrapperComponents = await importSfcs(wrapperUrls, (specifier) =>
  specifier.startsWith("@jskit-ai/shell-web/client/components/") ? shellLinkStubUrl : null);
const wrappers = new Map(wrapperUrls.map((url, index) => [url, wrapperComponents[index]]));

function mountWarnings(component, props) {
  const node = (type) => ({ type, props: {}, children: [], parent: null });
  const renderer = createRenderer({
    createElement: node, createText: () => node("text"), createComment: () => node("comment"),
    setText() {}, setElementText() {}, patchProp() {},
    parentNode: (item) => item.parent, nextSibling: () => null,
    insert(item, parent) { item.parent = parent; parent.children.push(item); },
    remove(item) { item.parent?.children.splice(item.parent.children.indexOf(item), 1); }
  });
  const warnings = [];
  const app = renderer.createApp({ render: () => h(component, props) });
  app.config.warnHandler = (message) => warnings.push(message);
  app.mount(node("root"));
  app.unmount();
  return warnings;
}

test("the application-shell pattern's link wrappers take a message-key label as the shell's links do", () => {
  for (const [url, component] of wrappers) {
    assert.ok(
      mountWarnings(component, { to: 5 }).some((message) => /Invalid prop/u.test(message)),
      `${url}: Vue reports prop type warnings in this run`
    );
    const label = { key: "app.nav.reports", fallback: "Reports" };
    const props = url.endsWith("/TabLinkItem.vue") ? { label, shortLabel: label } : { label };
    assert.deepEqual(mountWarnings(component, props), [], url);
  }
});

// The home page a new app first shows, rendered at /home with a router and with Vuetify built as the foundations'
// main.js builds it. It reads nothing itself: a read goes through http-web's composables, whose failures the app's
// screens show with Retry, so its first screen is the product's empty state with the way to Settings.
test("the application-shell home page shows the product's empty state and Settings and reads nothing itself", async () => {
  const pageUrl = new URL("example/src/pages/home/index.vue", patternRoot);
  const source = await readFile(pageUrl, "utf8");
  assert.doesNotMatch(source, /\bappFetch\b|\bfetch\s*\(|useQuery/u, "the home page reads by itself");

  const pathsStub = `data:text/javascript,${encodeURIComponent(
    "export const usePaths = () => ({ page: (relativePath) => \"/home\" + relativePath });"
  )}`;
  const [page] = await importSfcs([pageUrl.href], (specifier) =>
    specifier === "@jskit-ai/shell-web/client/navigation/usePaths" ? pathsStub : null);
  // Vuetify's components import their stylesheets, which Node does not load: each is an empty module here.
  const cssHooks = registerHooks({
    load: (url, context, nextLoad) => (url.endsWith(".css")
      ? { format: "module", source: "", shortCircuit: true }
      : nextLoad(url, context))
  });
  let vuetify;
  try {
    const [{ createVuetify }, components, directives, { createMaterialVuetifyOptions }] = await Promise.all([
      import("vuetify"), import("vuetify/components"), import("vuetify/directives"), import("@jskit-ai/material-web/client")
    ]);
    vuetify = createVuetify({ ...createMaterialVuetifyOptions(), components, directives });
  } finally {
    cssHooks.deregister();
  }
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/:path(.*)*", component: { render: () => null } }] });
  await router.push("/home");
  const app = createSSRApp({ render: () => h(page) });
  app.use(router).use(vuetify);
  const html = await renderToString(app);

  assert.match(html, /will appear here once this app has data\./u);
  assert.match(html, /class="v-icon /u, "Vuetify draws the empty state's icon");
  assert.match(html, /<a[^>]*href="\/home\/settings"[^>]*>[\s\S]*Settings/u, "the home page leads to Settings");
});
