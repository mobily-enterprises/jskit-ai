import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { compileScript, parse } from "@vue/compiler-sfc";

// The provider mounts RewardedGateHost into document.body with Vue's DOM renderer, which takes its document when Vue
// is first imported. This file gives it the smallest document that renderer uses, then imports Vue and the provider.
class FakeNode {
  constructor(nodeType, nodeName, text = "") {
    Object.assign(this, { nodeType, nodeName, childNodes: [], parentNode: null, attributes: {}, listeners: {}, dataset: {}, style: {}, nodeValue: text });
  }

  get nextSibling() {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  get textContent() {
    if (this.nodeType === 8) return "";
    return this.nodeType === 1 ? this.childNodes.map((child) => child.textContent).join(" ") : this.nodeValue;
  }

  set textContent(text) {
    this.childNodes = [];
    if (text) this.appendChild(new FakeNode(3, "#text", text));
  }

  insertBefore(child, anchor) {
    child.parentNode?.removeChild(child);
    const index = anchor ? this.childNodes.indexOf(anchor) : -1;
    if (index < 0) this.childNodes.push(child); else this.childNodes.splice(index, 0, child);
    child.parentNode = this;
    return child;
  }

  appendChild(child) {
    return this.insertBefore(child, null);
  }

  removeChild(child) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }

  remove() {
    this.parentNode?.removeChild(this);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  removeAttribute(name) {
    delete this.attributes[name];
  }

  addEventListener(name, listener) {
    (this.listeners[name] ||= new Set()).add(listener);
  }

  removeEventListener(name, listener) {
    this.listeners[name]?.delete(listener);
  }

  click() {
    for (const listener of this.listeners.click ?? []) listener({});
  }
}

const body = new FakeNode(1, "BODY");
globalThis.document = {
  body,
  createElement: (tag) => new FakeNode(1, tag.toUpperCase()),
  createTextNode: (text) => new FakeNode(3, "#text", text),
  createComment: (text) => new FakeNode(8, "#comment", text)
};

// Each .vue file is compiled from its source where it lies, so its imports resolve as in the package.
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".vue")) return nextLoad(url, context);
    const { descriptor } = parse(readFileSync(new URL(url), "utf8"));
    return { format: "module", shortCircuit: true, source: compileScript(descriptor, { id: "rewarded-gate-host", inlineTemplate: true }).content };
  }
});
const { createApp, defineComponent, h, nextTick, reactive } = await import("vue");
const { RewardedClientProvider } = await import("../src/client/providers/RewardedClientProvider.js");
const { REWARDED_RUNTIME_INJECTION_KEY } = await import("../src/client/runtime/rewardedRuntime.js");
hooks.deregister();

// Vuetify's components as plain elements: the dialog draws its content only while open, as v-dialog does.
const passThrough = (tag) => defineComponent({ setup: (_props, { slots }) => () => h(tag, {}, slots.default?.()) });
const STUBS = {
  VDialog: defineComponent({
    inheritAttrs: false,
    props: { modelValue: Boolean },
    setup: (props, { slots }) => () => (props.modelValue ? h("dialog", {}, slots.default?.()) : null)
  }),
  VCard: passThrough("article"),
  VCardItem: passThrough("header"),
  VCardText: passThrough("section"),
  VCardActions: passThrough("footer"),
  VSpacer: passThrough("span"),
  VBtn: defineComponent({
    inheritAttrs: false,
    setup: (_props, { attrs, slots }) => () => h("button", { onClick: attrs.onClick }, slots.default?.())
  })
};

function elements(node, nodeName) {
  return node.childNodes.flatMap((child) => [...(child.nodeName === nodeName ? [child] : []), ...elements(child, nodeName)]);
}

const words = (node) => node.textContent.replace(/\s+/gu, " ").trim();

// A runtime in a given state, recording which of its actions the buttons call.
function fakeRuntime() {
  const called = [];
  return {
    called,
    state: reactive({ open: false, phase: "idle", errorMessage: "", gateState: null, session: null, request: null }),
    requireUnlock: async () => ({ granted: false }),
    beginWatch: () => called.push("beginWatch"),
    cancelPrompt: () => called.push("cancelPrompt"),
    dismissError: () => called.push("dismissError")
  };
}

test("boot provides the runtime and mounts the gate into the page; its prompt, loading and error states call the runtime; shutdown removes it", async () => {
  const runtime = fakeRuntime();
  const vueApp = createApp({});
  for (const [name, component] of Object.entries(STUBS)) vueApp.component(name, component);

  await RewardedClientProvider.boot({ vueApp }, { outputs: { rewarded: runtime } });

  assert.equal(vueApp._context.provides[REWARDED_RUNTIME_INJECTION_KEY], runtime);
  assert.equal(body.childNodes.length, 1);
  const host = body.childNodes[0];
  assert.equal(host.dataset.jskitRewardedHost, "true");
  assert.deepEqual(elements(host, "DIALOG"), [], "a closed gate shows nothing");

  runtime.state.open = true;
  runtime.state.phase = "prompt";
  runtime.state.gateState = { rule: null };
  await nextTick();
  assert.equal(words(host), "Rewarded unlock Watch an ad to continue Watch a rewarded ad to unlock this action. Not now Watch ad");
  const [notNow, watch] = elements(host, "BUTTON");
  notNow.click();
  watch.click();
  assert.deepEqual(runtime.called, ["cancelPrompt", "beginWatch"]);

  runtime.state.gateState = { rule: { title: "Unlock exports", description: "One ad unlocks exports for an hour." } };
  await nextTick();
  assert.equal(words(host), "Rewarded unlock Unlock exports One ad unlocks exports for an hour. Not now Watch ad");

  runtime.state.phase = "loading";
  await nextTick();
  assert.equal(words(host), "Rewarded unlock Unlock exports One ad unlocks exports for an hour. Loading Rewarded ad…");
  assert.deepEqual(elements(host, "BUTTON"), [], "nothing to press while the ad loads");

  runtime.state.phase = "showing-ad";
  await nextTick();
  assert.deepEqual(elements(host, "DIALOG"), [], "the gate steps aside while the ad shows");

  runtime.state.phase = "error";
  await nextTick();
  assert.equal(words(host), "Rewarded unlock Unlock exports One ad unlocks exports for an hour. Unable to start the rewarded ad. Close");
  runtime.state.errorMessage = "No rewarded ad was available right now. Please try again later.";
  await nextTick();
  assert.equal(words(host), "Rewarded unlock Unlock exports One ad unlocks exports for an hour. No rewarded ad was available right now. Please try again later. Close");
  const [close] = elements(host, "BUTTON");
  close.click();
  assert.deepEqual(runtime.called, ["cancelPrompt", "beginWatch", "dismissError"]);

  RewardedClientProvider.shutdown({}, { outputs: { rewarded: runtime } });
  assert.deepEqual(body.childNodes, [], "shutdown removes the gate from the page");
  assert.deepEqual(host.childNodes, [], "and unmounts it");
  RewardedClientProvider.shutdown({}, { outputs: { rewarded: runtime } });
});
