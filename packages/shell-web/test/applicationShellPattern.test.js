import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRenderer, h } from "vue";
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
