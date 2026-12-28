import assert from "node:assert/strict";
import test from "node:test";
import { importComponent, mountComponent } from "./support/mountComponent.js";

const button = (view, text) => {
  const [found] = view.byText("v-btn", text);
  assert.ok(found, `a ${text} button`);
  return found;
};

test("the settings card says why it shows no form, and gives Save to the app bar when it has a form id", async () => {
  const card = await importComponent("components/AssistantSettingsFormCard.vue");
  const components = ["VCard", "VCardText", "VSkeletonLoader", "VForm", "VProgressLinear", "VBtn", "VChip"];
  const addEdit = { loadError: "", canView: true, canSave: true, submit() {}, isSaving: false, isInitialLoading: false, isRefetching: false };
  const base = { rootClass: "assistant-settings", title: "Assistant", subtitle: "Applies to this workspace.",
    noPermissionMessage: "You cannot view these settings.", saveLabel: "Save" };
  const forms = (view) => view.findAll((item) => item.type === "v-form");

  const failed = mountComponent(card, { ...base, addEdit: { ...addEdit, loadError: "The settings could not be loaded." } }, { components });
  assert.equal(failed.text(), "Applies to this workspace. The settings could not be loaded.");
  assert.equal(forms(failed).length, 0, "a failed load shows no form");

  const hidden = mountComponent(card, { ...base, addEdit: { ...addEdit, canView: false } }, { components });
  assert.equal(hidden.text(), "Applies to this workspace. You cannot view these settings.");
  assert.equal(forms(hidden).length, 0, "a person who may not view the settings gets no form");

  const own = mountComponent(card, { ...base, addEdit }, { components });
  // The settings pane around the card carries the page title: the card has no heading of its own, and the title only
  // names its section for assistive technology.
  assert.deepEqual(own.findAll((item) => ["v-card-title", "v-card-subtitle", "v-divider", "h1", "h2", "h3"].includes(item.type)), []);
  assert.deepEqual(own.findAll((item) => item.type === "section").map((section) => section.props["aria-label"]), ["Assistant"]);
  assert.equal(forms(own)[0].props.id, undefined, "without a form id the form has none");
  assert.equal(own.byText("v-btn", "Save")[0].props.type, "submit", "without a form id the card carries its own Save");

  const appBar = mountComponent(card, { ...base, addEdit, formId: "assistant-settings-form" }, { components });
  assert.equal(forms(appBar)[0].props.id, "assistant-settings-form", "the app bar's Save submits the form by its id");
  assert.equal(appBar.byText("v-btn", "Save").length, 0, "with a form id the card draws no Save of its own");
  assert.equal(appBar.byText("v-chip", "Read-only").length, 0);

  const readOnly = mountComponent(card, { ...base, addEdit: { ...addEdit, canSave: false }, formId: "assistant-settings-form" }, { components });
  assert.equal(readOnly.byText("v-btn", "Save").length, 0);
  assert.equal(readOnly.byText("v-chip", "Read-only").length, 1, "a person who may not save is told the settings are read-only");
});

test("an attachment preview that fails to load says so and offers the download, and a new preview shows the image again", async () => {
  const preview = await importComponent("conversation/AssistantAttachmentPreview.vue");
  const view = mountComponent(preview, {
    attachment: { fileName: "berth-plan.png" }, previewUrl: "/files/berth-plan.png?preview", downloadUrl: "/files/berth-plan.png"
  }, { components: ["VDialog", "VCard", "VCardText", "VCardActions", "VBtn", "VSpacer"], events: ["close"] });
  const images = () => view.findAll((item) => item.type === "img");
  const image = () => images()[0];
  const unavailable = "Preview is unavailable for this file. You can download it below.";

  assert.equal(image().props.src, "/files/berth-plan.png?preview");
  assert.equal(image().props.alt, "berth-plan.png");
  image().props.onError();
  await view.settle();
  assert.equal(images().length, 0, "an image that fails to load is replaced by the fallback");
  assert.equal(view.byText("p", unavailable).length, 1);
  assert.equal(button(view, "Download").props.href, "/files/berth-plan.png");

  view.props.previewUrl = "/files/berth-plan.png?preview=2";
  await view.settle();
  assert.equal(image().props.src, "/files/berth-plan.png?preview=2", "a new preview is tried again");
  assert.equal(view.byText("p", unavailable).length, 0);

  button(view, "Close").props.onClick();
  assert.deepEqual(view.emitted, [["close"]]);
});

test("the AI menu says when its choices are loading, could not load or are none, and Try again asks to reload them", async () => {
  const control = await importComponent("conversation/AssistantModelControl.vue");
  const components = ["VMenu", "VBtn", "VSheet", "VAvatar", "VIcon", "VSkeletonLoader", "VAutocomplete"];
  const state = (view) => view.findAll((item) => item.props.class === "assistant-model-control__state");

  const loading = mountComponent(control, { catalogLoading: true, catalogError: "The AI list could not be loaded." }, { components });
  const [skeleton] = loading.findAll((item) => item.props.class === "assistant-model-control__loading");
  assert.equal(skeleton.props["aria-label"], "Loading available AIs", "loading wins over an earlier error");
  assert.equal(state(loading).length, 0);

  const failed = mountComponent(control, { catalogError: "The AI list could not be loaded." }, { components, events: ["reload"] });
  const [alert] = failed.findAll((item) => item.props.role === "alert");
  assert.match(failed.text(), /The AI list could not be loaded\. Try again/u);
  assert.ok(alert, "the error is announced as an alert");
  button(failed, "Try again").props.onClick();
  assert.deepEqual(failed.emitted, [["reload"]]);

  const none = mountComponent(control, {}, { components });
  const [status] = none.findAll((item) => item.props.class === "assistant-model-control__state");
  assert.equal(status.props.role, "status");
  assert.match(none.text(), /No configured AIs are available for this session\./u);
  assert.equal(none.findAll((item) => item.props.class === "assistant-model-control__choices").length, 0);
});

test("a finished turn's progress expands to every update with Hide progress updates, and folds back", async () => {
  const progress = await importComponent("conversation/AssistantProgress.vue");
  const view = mountComponent(progress, { pending: false, messages: [{ id: "1", text: "Read the berth plan." }, { id: "2", text: "Checked the crew list." }] });
  const toggle = () => view.findAll((item) => item.type === "button")[0];
  const shown = () => view.findAll((item) => item.props.class === "assistant-progress__message").length;

  assert.equal(toggle().props["aria-expanded"], false);
  assert.match(view.text(), /^Show all 2 progress updates$/u, "a finished turn previews no update");
  toggle().props.onClick();
  await view.settle();
  assert.equal(toggle().props["aria-expanded"], true);
  assert.equal(view.text(), "Hide progress updates Read the berth plan. Checked the crew list.");
  assert.equal(shown(), 2);
  toggle().props.onClick();
  await view.settle();
  assert.equal(view.text(), "Show all 2 progress updates");
  assert.equal(shown(), 0);
});

test("Cancel goal closes the goal's details once the cancel succeeds, and keeps them open when it is refused", async () => {
  const control = await importComponent("conversation/AssistantGoalControl.vue");
  const components = ["VMenu", "VBtn", "VCard", "VCardText", "VCardActions", "VTextarea", "VTextField", "VIcon", "VChip", "VSpacer"];
  for (const [answer, open] of [[{ ok: true }, false], [{ ok: false }, true], [false, true]]) {
    const cancels = [];
    const view = mountComponent(control, { state: { enabled: true, goal: { objective: "Finish every check", status: "paused" },
      pause() {}, resume() {}, cancel: async () => { cancels.push("cancel"); return answer; } } }, { components });
    const menu = () => view.findAll((item) => item.type === "v-menu")[0];
    menu().props["onUpdate:modelValue"](true);
    await view.settle();
    assert.equal(menu().props.modelValue, true, "the details are open");
    await button(view, "Cancel goal").props.onClick();
    await view.settle();
    assert.deepEqual(cancels, ["cancel"]);
    assert.equal(menu().props.modelValue, open, `a cancel answered ${JSON.stringify(answer)} leaves the details ${open ? "open" : "closed"}`);
  }
});

test("the composer submits on Ctrl or Meta+Enter when asked to, moves to Send on Tab with a draft, and passes Escape on", async () => {
  const input = await importComponent("conversation/AssistantPromptInput.vue");
  // The browser's ResizeObserver, which the composer's height follows; these key presses change no width.
  globalThis.ResizeObserver ??= class { observe() {} disconnect() {} };
  const events = ["submit", "tab-to-submit", "escape"];
  const press = (view, key, modifiers = {}) => {
    const event = { key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, ...modifiers,
      prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
    view.findAll((item) => item.type === "textarea")[0].props.onKeydown(event);
    return event;
  };

  const modifier = mountComponent(input, { autoGrow: false, modelValue: "Check the totals.", submitOnModifierEnter: true }, { events });
  assert.equal(press(modifier, "Enter", { ctrlKey: true }).prevented, true);
  assert.equal(press(modifier, "Enter", { metaKey: true }).prevented, true);
  assert.equal(press(modifier, "Enter", { ctrlKey: true, shiftKey: true }).prevented, false);
  assert.equal(press(modifier, "Enter").prevented, false, "plain Enter adds a line");
  assert.deepEqual(modifier.emitted, [["submit"], ["submit"]]);
  const unsendable = mountComponent(input, { autoGrow: false, submitOnModifierEnter: true, attachmentState: { canSubmit: false, count: 1 } }, { events });
  press(unsendable, "Enter", { ctrlKey: true });
  assert.deepEqual(unsendable.emitted, [], "an upload in progress holds the message");
  const off = mountComponent(input, { autoGrow: false, modelValue: "Check the totals." }, { events });
  press(off, "Enter", { ctrlKey: true });
  assert.deepEqual(off.emitted, [], "Ctrl+Enter sends only when the composer asks for it");

  const tab = mountComponent(input, { autoGrow: false, modelValue: "Check the totals.", tabToSubmit: true }, { events });
  assert.equal(press(tab, "Tab").prevented, true, "Tab moves to Send instead of the next control");
  assert.equal(press(tab, "Tab", { shiftKey: true }).prevented, false);
  assert.deepEqual(tab.emitted, [["tab-to-submit"]]);
  tab.props.modelValue = "   ";
  await tab.settle();
  assert.equal(press(tab, "Tab").prevented, false, "Tab with an empty draft moves on as usual");
  assert.deepEqual(tab.emitted, [["tab-to-submit"]]);

  const escape = mountComponent(input, { autoGrow: false }, { events });
  const pressed = press(escape, "Escape");
  assert.deepEqual(escape.emitted, [["escape", pressed]]);
});

test("after Retry, Remove or Cancel in the file queue, focus moves to the same file's next action, a neighbour's, then the message box", async () => {
  const queue = await importComponent("conversation/AssistantAttachmentQueue.vue");
  const answers = {
    retry: (item) => ({ ...item, phase: "uploading", error: "" }),
    cancel: (item) => ({ ...item, phase: "cancelled" }),
    remove: () => null
  };
  const view = mountComponent(queue, { items: [
    { clientId: "a", fileName: "notes.txt", size: 10, phase: "failed", error: "Upload failed." },
    { clientId: "b", fileName: "account.txt", size: 10, phase: "ready", attachmentId: "stored-b" }
  ] }, {
    components: ["VIcon", "VBtn", "VProgressLinear"],
    events: ["retry", "remove", "cancel", "focus-input"],
    // The conversation answers each action at once, as useAssistantAttachments does.
    onEmit: (name, item) => {
      if (!answers[name]) return;
      view.props.items = view.props.items.map((row) => (row.clientId === item.clientId ? answers[name](row) : row)).filter(Boolean);
    }
  });
  const action = (label) => {
    const [found] = view.findAll((item) => item.type === "v-btn" && item.props["aria-label"] === label);
    assert.ok(found, `a ${label} button`);
    return found;
  };
  const press = async (label) => { await action(label).props.onClick(); await view.settle(); };
  const focused = () => view.focused()?.props["aria-label"];

  await press("Retry notes.txt");
  assert.equal(focused(), "Cancel notes.txt", "a retried file's Cancel takes focus");
  await press("Cancel notes.txt");
  assert.equal(focused(), "Retry notes.txt", "a cancelled file's Retry takes focus");
  await press("Remove notes.txt");
  assert.equal(focused(), "Remove account.txt", "a removed file hands focus to the file now in its place");
  assert.deepEqual(view.emitted.map(([name]) => name), ["retry", "cancel", "remove"]);
  await press("Remove account.txt");
  assert.equal(view.emitted.at(-1)[0], "focus-input", "the last file removed hands focus back to the message box");
  assert.deepEqual(view.props.items, []);
});
