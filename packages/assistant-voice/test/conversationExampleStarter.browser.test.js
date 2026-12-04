import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test as base } from "../../../tooling/testUtils/browserTest.mjs";
import { FIXTURE_SERVER_START_TIMEOUT_MS, reservePort, startViteFixture, stopProcess } from "../../../tooling/testUtils/fixtureServer.mjs";

// Mount the shipped application, not the canonical binding fixture: a copy of the example with its own Vite config,
// which proxies to the API port VOICE_EXAMPLE_API_PORT names (3042 unless set). Both servers take free ports, so the
// test runs beside any other. The copy's Vite server is a fixture server of its own (startViteFixture): it builds the app
// into its own cache directory, never the repository's node_modules/.vite, and serves the build with the config's proxy,
// so the page loads a few files, never compiling anything inside its first navigation. A worker fixture mounts it, so
// that work stays outside the test's own time limit, and stops it when the worker ends.
const test = base.extend({
  // eslint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from its parameter list: none.
  starter: [async ({}, use) => {
    const starter = await mountStarter();
    try {
      await use(starter);
    } finally {
      try { await stopProcess(starter.vite); }
      finally { await rm(starter.appDirectory, { recursive: true, force: true }); }
    }
  }, { scope: "worker", timeout: FIXTURE_SERVER_START_TIMEOUT_MS }]
});
const options = { tag: "@assistant-runtime-browser-integration" };
const diagnostic = (text) => test.info().attach("diagnostic", { body: text, contentType: "application/json" });

async function mountStarter() {
  const [apiPort, vitePort] = [await reservePort(), await reservePort()];
  const exampleRoot = fileURLToPath(new URL("../examples/conversation/", import.meta.url));
  const appDirectory = await mkdtemp(join(tmpdir(), "voice-mounted-starter-"));
  try {
    // Package discovery reads direct installed dependencies from the app root.
    // The nested source example otherwise has only Vite cache files there, even
    // though Vite itself can resolve workspace imports through ancestor folders.
    await cp(exampleRoot, appDirectory, { recursive: true,
      filter: source => source !== join(exampleRoot, "node_modules") && source !== join(exampleRoot, "dist") });
    // Mount the same shipped controls through Vue's public renderer for the
    // feedback-target proof. Mutating an already mounted child's props bypasses
    // its parent and cannot prove this supported component input.
    const mainPath = join(appDirectory, "main.js");
    await writeFile(mainPath, `${await readFile(mainPath, "utf8")}\nimport { createVNode, render } from "vue";\nglobalThis.__voiceFeedbackTestRenderer = { createVNode, render };\n`);
    const repository = fileURLToPath(new URL("../../../", import.meta.url));
    await symlink(join(repository, "node_modules"), join(appDirectory, "node_modules"), "dir");
    // The shipped config, serving the repository too, as Vite does for the example in place (its workspace root): the
    // copy's node_modules links there, and Vite refused the files it found through the link (the app's font) without it.
    // It listens on 127.0.0.1 and its own port only, where startViteFixture looks for it.
    await writeFile(join(appDirectory, "vite.mounted.config.js"), [
      "import { mergeConfig } from \"vite\";",
      "import shipped from \"./vite.config.js\";",
      `export default mergeConfig(shipped, { server: { host: "127.0.0.1", strictPort: true, fs: { allow: ${JSON.stringify([appDirectory, repository])} } } });`,
      ""
    ].join("\n"));
    const vite = await startViteFixture({ fixtureRoot: appDirectory, configFile: "vite.mounted.config.js", port: vitePort,
      env: { VOICE_EXAMPLE_API_PORT: String(apiPort) } });
    return { apiPort, vitePort, appDirectory, vite };
  } catch (error) {
    await rm(appDirectory, { recursive: true, force: true });
    throw error;
  }
}

test("the mounted voice starter shares five standard cards and retains its original text target", options, async ({ page, starter, after }) => {
  test.setTimeout(120_000);
  // The example's server module registers a resolve hook that refuses database imports, so it loads in this test's
  // worker only, never where Playwright collects every spec file.
  const { fixture } = await import("./support/conversationExample.js");
  const { apiPort, vitePort, vite } = starter;
  const origin = `http://127.0.0.1:${vitePort}`;
  // The test's end aborts the example server's waits, as node:test's t.signal did.
  const ended = new AbortController();
  after(() => ended.abort());
  const f = await fixture({ after, signal: ended.signal }, { port: apiPort, origin });
  const errors = [];
  const diagnostics = [];
  const requests = [];
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") diagnostics.push(message.text()); });
    page.on("requestfailed", request => diagnostics.push(`${request.url()}: ${request.failure()?.errorText}`));
    page.on("request", request => {
      if (new URL(request.url()).pathname.startsWith("/api/")) requests.push({ method: request.method(), url: request.url() });
    });
    page.on("response", response => {
      if (response.status() >= 400) diagnostics.push(`${response.status()} ${response.url()}`);
    });
    // The first navigation meets a server that has built the app already (the fixture's warm line): a cold dev server
    // compiled the app and optimized its dependencies inside the navigation, past its limit on a loaded machine.
    assert.match(vite.readOutput(), /jskit fixture server warm/u, "The starter's Vite server is warm before its first navigation");
    await page.goto(origin);
    const card = label => page.getByRole("region", { name: `${label} chat`, exact: true });
    const input = label => card(label).getByRole("textbox", { name: "Message AI assistant" });
    for (const label of ["Planning", "Notes", "Research", "Writing", "Review"]) {
      await expect(card(label)).toBeVisible();
      await expect(input(label)).toBeEnabled();
      await expect(card(label).getByRole("button", { name: `Voice chat with ${label}`, exact: true })).toBeEnabled();
    }
    await expect.poll(() => f.socketConnections()).toBe(1);
    await input("Notes").fill("Notes draft belongs to Notes.");
    await input("Planning").fill("Planning question from the mounted starter.");
    await input("Planning").press("Enter");
    await f.until(() => f.requests.length === 1, "the mounted Planning card's actual inference");
    assert.equal(f.requests[0].body.messages.at(-2).content, "Planning question from the mounted starter.");
    f.requests[0].text("Planning answer is streaming.");
    await expect(card("Planning").getByText("Planning answer is streaming.", { exact: true })).toBeVisible();
    await expect(input("Planning")).toHaveValue("");
    await input("Planning").fill("Planning draft survives closing its text view.");
    await card("Planning").getByRole("button", { name: "Voice chat with Planning", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Planning conversation", exact: true });
    await expect(dialog).toBeVisible();
    // Reuse the actual mounted dialog type and its Vuetify context through the
    // same public renderer as the feedback proof; no voice owner is replaced.
    await dialog.evaluate(element => {
      let component = element.__vueParentComponent;
      while (component && !Object.hasOwn(component.props, "minimizable")) component = component.parent;
      if (!component) throw new Error("ConversationDialog was not mounted.");
      const activator = document.createElement("button");
      activator.id = "native-minimize-event-activator";
      activator.style.cssText = "position:fixed;left:8px;bottom:8px;width:100px;height:40px";
      activator.textContent = "Restore proof";
      document.body.append(activator);
      const host = document.createElement("div");
      host.id = "native-minimize-event-proof";
      document.body.append(host);
      window.nativeMinimizeEvents = [];
      const { createVNode, render } = globalThis.__voiceFeedbackTestRenderer;
      const node = createVNode(component.type, { modelValue: true, minimizable: true,
        title: "Native event proof", activator,
        onMinimize(event) {
          window.nativeMinimizeEvents.push(event ? { sameEvent: event === window.nativeMinimizeClick,
            isTrusted: event.isTrusted, type: event.type, label: event.currentTarget?.getAttribute("aria-label") } : null);
        } });
      node.appContext = component.appContext;
      render(node, host);
    });
    const eventDialog = page.getByRole("dialog", { name: "Native event proof conversation", exact: true });
    try {
      await expect(eventDialog).toBeVisible();
      const minimize = eventDialog.getByRole("button", { name: "Minimize conversation", exact: true });
      await minimize.evaluate(element => element.addEventListener("click", event => {
        window.nativeMinimizeClick = event;
      }, { capture: true, once: true }));
      await minimize.click();
      assert.deepEqual(await page.evaluate(() => window.nativeMinimizeEvents), [{ sameEvent: true,
        isTrusted: true, type: "click", label: "Minimize conversation" }]);
      const bounds = await page.locator("#native-minimize-event-activator").boundingBox();
      await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await expect.poll(() => page.evaluate(() => window.nativeMinimizeEvents.length)).toBe(2);
      assert.equal(await page.evaluate(() => window.nativeMinimizeEvents[1]), null,
        "Activator/outside dismissal retains the original unqualified minimize emit");
    } finally {
      await page.evaluate(() => {
        const host = document.getElementById("native-minimize-event-proof");
        globalThis.__voiceFeedbackTestRenderer.render(null, host);
        host.remove();
        document.getElementById("native-minimize-event-activator").remove();
      });
    }
    await expect(dialog.getByRole("tab", { name: "Talk", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("tab", { name: "Text", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("region", { name: "Conversation history", exact: true }))
      .toContainText("Planning question from the mounted starter.");
    await expect(dialog.getByRole("region", { name: "Conversation history", exact: true }))
      .toContainText("Planning answer is streaming.");
    await dialog.getByRole("button", { name: "Minimize conversation", exact: true }).click();
    await card("Planning").getByRole("button", { name: "Close Planning text view", exact: true }).click();
    await expect(card("Planning")).toHaveCount(0);
    await input("Notes").fill("Notes remains a different target.");
    f.requests[0].text(" Complete while its text view is closed.");
    f.requests[0].finish();
    await page.getByRole("button", { name: "Planning · Voice chat", exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("region", { name: "Conversation history", exact: true }))
      .toContainText("Planning answer is streaming. Complete while its text view is closed.");
    await expect(dialog).not.toContainText("Notes remains a different target.");
    await dialog.getByRole("button", { name: "Minimize conversation", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await page.getByRole("navigation", { name: "Open a text conversation", exact: true })
      .getByRole("button", { name: "Planning", exact: true }).click();
    await expect(input("Planning")).toBeFocused();
    await expect(input("Planning")).toHaveValue("Planning draft survives closing its text view.");
    await expect(input("Notes")).toHaveValue("Notes remains a different target.");
    await expect(card("Planning").getByText("Planning answer is streaming. Complete while its text view is closed.", { exact: true }))
      .toBeVisible();
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await input("Planning").scrollIntoViewIfNeeded();
      await expect(input("Planning")).toBeVisible();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `The actual starter must fit the ${width}px viewport`);
    }
    await page.getByRole("button", { name: "Planning · Voice chat", exact: true }).click();
    await dialog.getByRole("button", { name: "Close voice chat", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(input("Planning")).toHaveValue("Planning draft survives closing its text view.");
    assert.equal(f.socketConnections(), 1, "Five cards, voice retention and text remount share the original realtime connection");
    assert.equal(f.requests.length, 1, "Changing views never submits another inference");
    assert.deepEqual(errors, []);
    assert.deepEqual(diagnostics.filter(line => /^\d{3} /u.test(line)), [], "Every file the shipped app asks for loads");

    // Exercise the actual retained core presentation after the original starter
    // assertions. Capture/review operations themselves retain voiceReview's tests.
    await card("Planning").getByRole("button", { name: "Voice chat with Planning", exact: true }).click();
    await expect(dialog).toBeVisible();
    const panel = dialog.locator(".voice-host__body");
    const canonical = dialog.locator(".assistant-voice-conversation");
    // Project caption presentation through the same host/session, then restore
    // its exact binding descriptors even if an assertion fails. No audio owner changes.
    const captionHost = await panel.elementHandle();
    const captionFallback = (enabled, showAvatar) => captionHost.evaluate((element, { enabled, showAvatar }) => {
      let component = element.__vueParentComponent;
      while (component && !component.props.controller) component = component.parent;
      const { controller } = component.props;
      const { binding, session } = controller.state;
      if (enabled) {
        element.__voiceFallbackSnapshot ||= {
          controller, binding, session,
          id: binding.id, conversationId: binding.conversationId,
          descriptor: Object.getOwnPropertyDescriptor(binding, "adapter"),
          avatarDescriptor: Object.getOwnPropertyDescriptor(binding, "showAvatar")
        };
        Object.defineProperty(binding, "adapter", { configurable: true, get: () => null });
        if (showAvatar !== undefined) {
          Object.defineProperty(binding, "showAvatar", { configurable: true, writable: true, value: showAvatar });
        }
      } else {
        const original = element.__voiceFallbackSnapshot;
        Object.defineProperty(original.binding, "adapter", original.descriptor);
        if (original.avatarDescriptor) {
          Object.defineProperty(original.binding, "showAvatar", original.avatarDescriptor);
        } else {
          delete original.binding.showAvatar;
        }
      }
      const original = element.__voiceFallbackSnapshot;
      if (controller !== original.controller || binding !== original.binding || session !== original.session ||
          binding.id !== original.id || binding.conversationId !== original.conversationId) {
        throw new Error("Caption presentation must retain the original host, binding and session.");
      }
      if (!enabled) delete element.__voiceFallbackSnapshot;
      component.proxy.$forceUpdate();
    }, { enabled, showAvatar });
    try {
      await captionFallback(true);
      await expect(canonical).toHaveCount(0);
      const captions = dialog.locator(".assistant-voice__captions");
      await expect(captions).toBeVisible();
      await expect(captions).toContainText("Planning question from the mounted starter.");
      await expect(captions).toContainText("Planning answer is streaming. Complete while its text view is closed.");
      await expect(captions).not.toContainText("Notes remains a different target.");
      await expect(dialog.locator(".assistant-voice__call-portrait")).toBeVisible();
      await expect(dialog.locator(".voice-avatar")).toBeVisible();
      await captionFallback(true, false);
      for (const width of [390, 800, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(dialog.locator(".assistant-voice__call-body")).toHaveCount(0);
        await expect(dialog.locator(".assistant-voice__call-portrait")).toHaveCount(0);
        await expect(dialog.locator(".voice-avatar")).toHaveCount(0);
        await expect(captions).toBeInViewport({ ratio: 1 });
        assert.ok((await captions.boundingBox()).height >= 144, "Omitting the portrait keeps readable captions");
        await expect(dialog.locator(".assistant-voice__talk")).toBeInViewport({ ratio: 1 });
        assert.equal(await dialog.locator(".assistant-voice__call").evaluate(element =>
          getComputedStyle(element).gridTemplateRows.split(/\s+/u).length), 2, "Captions and controls have no empty portrait row");
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          `Avatar-free captions must fit the ${width}px viewport`);
      }
      await expect(captions).toContainText("Planning question from the mounted starter.");
      await expect(captions).toContainText("Planning answer is streaming. Complete while its text view is closed.");
      await expect(input("Planning")).toHaveValue("Planning draft survives closing its text view.");
      await expect(input("Notes")).toHaveValue("Notes remains a different target.");
      assert.equal(f.socketConnections(), 1, "Omitting the portrait retains the original conversation subscription");
      assert.equal(f.requests.length, 1, "Omitting the portrait never submits another inference");
      await expect(dialog.getByRole("tab", { name: "Talk", exact: true })).toBeVisible();
      await expect(dialog.getByRole("tab", { name: "Text", exact: true })).toBeVisible();
      await dialog.getByRole("tab", { name: "Text", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(input("Planning")).toBeFocused();
      await expect(input("Planning")).toHaveValue("Planning draft survives closing its text view.");
      await expect(input("Notes")).toHaveValue("Notes remains a different target.");
      assert.equal(f.socketConnections(), 1, "Caption navigation retains the same conversation subscription");
      assert.equal(f.requests.length, 1, "Caption navigation never submits another inference");
    } finally {
      try { await captionFallback(false); }
      finally { await captionHost.dispose(); }
    }
    await page.getByRole("button", { name: "Planning · Voice chat", exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(canonical).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "Talk", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("tab", { name: "Text", exact: true })).toHaveCount(0);
    const typed = canonical.getByRole("textbox", { name: "Message AI assistant" });
    const history = canonical.locator(".assistant-transcript__body");
    const projectSpeech = state => panel.evaluate((element, value) => {
      let component = element.__vueParentComponent;
      while (component && !component.props.controller) component = component.parent;
      const controllerState = component.props.controller.state;
      const { session, binding } = controllerState;
      if (value.busy !== undefined) controllerState.busy = value.busy;
      if (value.starting !== undefined) session.starting.value = value.starting;
      if (value.holding !== undefined) session.pushHolding.value = value.holding;
      if (value.delivery !== undefined) {
        session.sending.value = value.delivery;
        session.pendingTranscript.value = value.delivery ? { messageId: "awaiting-delivery", text: "Keep this earlier request",
          focus: binding.captureContext(), reviewBeforeSend: false } : null;
      }
      if (value.speech !== undefined) session.voice.activeSpeechTurnId.value = value.speech ? "geometry-speech" : null;
      session.voice.captureState.value = value.partial ? "listening" : "idle";
      session.voice.partialTranscript.value = value.partial || "";
      if (value.microphone !== undefined) {
        session.live.value = value.microphone;
        session.callMode.value = "hands-free";
        session.voice.captureState.value = value.microphone ? "listening" : "idle";
        session.voice.microphoneMuted.value = false;
      }
      if (value.review) {
        session.pendingTranscript.value = { messageId: "review-message", text: value.review,
          focus: binding.captureContext(), reviewBeforeSend: true };
        session.heldReview.value = true;
        session.error.value = "Delivery was not confirmed. Retry or discard.";
      }
      return session.pendingTranscript.value?.messageId;
    }, state);
    const typedSend = canonical.getByRole("button", { name: "Send message", exact: true });
    const speakerControl = canonical.getByRole("button", { name: /read-aloud off|answers aloud/u });
    const microphoneControl = canonical.locator(".assistant-voice__talk");
    for (const microphone of [false, true]) {
      for (const speaker of [false, true]) {
        await projectSpeech({ microphone });
        if (await speakerControl.getAttribute("aria-pressed") !== String(speaker)) await speakerControl.click();
        await expect(speakerControl).toHaveAttribute("aria-pressed", String(speaker));
        await expect(microphoneControl).toHaveAttribute("aria-pressed", String(microphone));
        await expect(typed).toBeEnabled();
        await expect(typedSend).toBeEnabled();
        await expect(typed).toHaveValue("Planning draft survives closing its text view.");
      }
    }
    await projectSpeech({ microphone: false });
    await speakerControl.click();
    assert.equal(f.requests.length, 1, "mic and speaker presentation states do not submit messages");
    await projectSpeech({ microphone: true, speech: true });
    const collapsedComposerBounds = [await typed.boundingBox(), await typedSend.boundingBox()];
    await canonical.getByRole("button", { name: "Minimise avatar", exact: true }).click();
    await expect(microphoneControl).toBeHidden();
    await expect(canonical.getByRole("img", { name: "Listening", exact: true })).toBeVisible();
    // The original fixture projects a queued output ID, not audible playback.
    await expect(canonical.getByRole("img", { name: "Speaking", exact: true })).toHaveCount(0);
    await expect(canonical.getByRole("button", { name: "Pause microphone", exact: true })).toHaveCount(0);
    await expect(canonical.locator(".assistant-voice-controls__status").filter({ hasText: /^Listening…$/u })).toHaveCount(0);
    const readVoiceState = () => panel.evaluate(element => {
      let host = element.__vueParentComponent;
      while (host && !host.props.controller) host = host.parent;
      const { session } = host.props.controller.state;
      return { capture: session.voice.captureState.value, muted: session.microphoneMuted.value,
        output: session.voice.activeSpeechTurnId.value, readAloud: session.readAloud.value };
    });
    assert.deepEqual(await readVoiceState(), { capture: "listening", muted: false, output: "geometry-speech", readAloud: false },
      "Hiding preserves capture, the active output and speaker preference");
    assert.deepEqual([await typed.boundingBox(), await typedSend.boundingBox()], collapsedComposerBounds,
      "Hiding does not change the original typed composer rectangles");
    await canonical.getByRole("button", { name: "Show avatar", exact: true }).click();
    await expect(microphoneControl).toBeVisible();
    assert.deepEqual([await typed.boundingBox(), await typedSend.boundingBox()], collapsedComposerBounds,
      "Showing changes no original composer rectangle");
    await microphoneControl.click();
    assert.equal((await readVoiceState()).muted, true, "The expanded control uses the original microphone pause action");
    assert.equal((await readVoiceState()).output, "geometry-speech", "Pausing the microphone preserves the active speech direction");
    await canonical.getByRole("button", { name: "Minimise avatar", exact: true }).click();
    await expect(canonical.getByRole("img", { name: "Listening", exact: true })).toHaveCount(0);
    // The original fixture projects a queued output ID, not audible playback.
    await expect(canonical.getByRole("img", { name: "Speaking", exact: true })).toHaveCount(0);
    await canonical.getByRole("button", { name: "Show avatar", exact: true }).click();
    for (const width of [390, 800, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await panel.evaluate(element => {
        Object.assign(element.style, { width: "320px", height: "420px", flex: "0 0 auto" });
      });
      await expect(typed).toHaveValue("Planning draft survives closing its text view.");
      await expect(canonical.locator(".assistant-transcript__message-row--user")).toHaveCount(1);
      await expect(canonical.locator('[data-message-role="assistant"]')).toHaveCount(1);
      await projectSpeech({ microphone: false, starting: false, holding: false, speech: false });
      await expect(microphoneControl).toHaveAccessibleName("Talk");
      const talkBounds = await microphoneControl.boundingBox();
      const stopSpeaking = canonical.getByRole("button", { name: "Stop Planning speaking", exact: true });
      await expect(stopSpeaking).toHaveCount(0);
      assert.equal(talkBounds.width, 40);
      assert.ok(talkBounds.height >= 44);
      await expect(speakerControl).toBeVisible();
      const speakerBounds = await speakerControl.boundingBox();
      assert.equal(speakerBounds.width, 40);
      assert.ok(speakerBounds.height >= 44);
      for (const button of [microphoneControl, speakerControl]) {
        const circle = await button.locator(".assistant-voice-controls__icon-disc").boundingBox();
        assert.equal(circle.width, 32);
        assert.equal(circle.height, 32);
        await expect(button).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      }
      for (const state of [
        { microphone: false, starting: true, label: "Connecting…" },
        { microphone: true, starting: false, label: "Pause" },
        { microphone: true, holding: true, label: "Release to send" },
        { microphone: true, holding: false, speech: true, label: "Pause" }
      ]) {
        await projectSpeech(state);
        await expect(microphoneControl).toHaveAccessibleName(state.label);
        await expect(microphoneControl).toHaveAttribute("title", "click or long press to talk");
        const labelBounds = await microphoneControl.evaluate(element => ({
          button: element.getBoundingClientRect().toJSON(),
          children: [...element.querySelectorAll(".v-btn__prepend, .v-btn__content")]
            .map(child => child.getBoundingClientRect().toJSON())
        }));
        assert.ok(labelBounds.children.every(box =>
          box.x >= labelBounds.button.x && box.x + box.width <= labelBounds.button.x + labelBounds.button.width &&
          box.y >= labelBounds.button.y && box.y + box.height <= labelBounds.button.y + labelBounds.button.height),
          `The accessible ${state.label} icon fits inside its stable target: ${JSON.stringify(labelBounds)}`);
        if (state.speech) {
          await expect(stopSpeaking).toBeVisible();
          const stopBounds = await stopSpeaking.boundingBox();
          assert.ok(stopBounds.width >= 48 && stopBounds.height >= 48);
          const panelBounds = await panel.boundingBox();
          assert.ok(stopBounds.x >= panelBounds.x && stopBounds.x + stopBounds.width <= panelBounds.x + panelBounds.width,
            "The adjacent Stop-speaking target fits inside the narrow chat");
          assert.ok(stopBounds.y + stopBounds.height <= (await typed.boundingBox()).y,
            "The adjacent Stop-speaking target stays above the composer");
        }
        assert.deepEqual(await microphoneControl.boundingBox(), talkBounds,
          "Compact Talk retains its full rectangle during startup, capture and speech");
      }
      await projectSpeech({ microphone: false, starting: false, holding: false, speech: false, delivery: true });
      await expect(microphoneControl).toHaveAccessibleName("Talk");
      await expect(microphoneControl).toBeEnabled();
      await projectSpeech({ microphone: true });
      await expect(microphoneControl).toHaveAccessibleName("Pause");
      await expect(microphoneControl).toBeEnabled();
      await projectSpeech({ microphone: false, delivery: false });
      await expect(stopSpeaking).toHaveCount(0);
      assert.deepEqual(await microphoneControl.boundingBox(), talkBounds);
      await projectSpeech({ partial: "These captured words are not sent." });
      await expect(canonical.getByRole("status", { name: "Recognized words", exact: true }))
        .toHaveText("Not sent · These captured words are not sent.");
      await expect(canonical.locator(".assistant-transcript__message-row--user")).toHaveCount(1);
      await expect(typedSend).toBeDisabled();
      await typed.press("Enter");
      await expect(typed).toHaveValue("Planning draft survives closing its text view.\n");
      await typed.fill("Planning draft survives closing its text view.");
      assert.equal(f.requests.length, 1, "typed Send cannot race provisional capture");
      await projectSpeech({ review: "Review this recording independently." });
      const review = canonical.getByRole("region", { name: "Review voice message", exact: true });
      const recorded = review.getByRole("textbox", { name: "Review your message", exact: true });
      await panel.evaluate(element => {
        const controlsElement = element.querySelector(".assistant-voice-controls");
        let controls = controlsElement.__vueParentComponent;
        while (controls && !Object.hasOwn(controls.props, "feedbackTarget")) controls = controls.parent;
        if (!controls) throw new Error("VoiceConversationControls was not mounted.");
        const target = document.createElement("div");
        target.id = "teleported-voice-feedback-proof";
        document.body.append(target);
        const host = document.createElement("div");
        host.id = "voice-feedback-controls-proof";
        document.body.append(host);
        const { createVNode, render } = globalThis.__voiceFeedbackTestRenderer;
        const node = createVNode(controls.type, { ...controls.props, disabled: true, feedbackTarget: target, toolsTarget: null });
        node.appContext = controls.appContext;
        render(node, host);
      });
      const movedFeedback = page.locator("#teleported-voice-feedback-proof");
      await expect(movedFeedback.getByRole("textbox", { name: "Review your message", exact: true })).toBeDisabled();
      await expect(movedFeedback.getByRole("button", { name: "Discard", exact: true })).toBeDisabled();
      await expect(movedFeedback.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
      await page.evaluate(() => {
        const host = document.getElementById("voice-feedback-controls-proof");
        globalThis.__voiceFeedbackTestRenderer.render(null, host);
        host.remove();
      });
      await expect(recorded).toBeEnabled();
      await page.locator("#teleported-voice-feedback-proof").evaluate(element => element.remove());
      await recorded.fill("Edited speech stays separate.");
      assert.equal(await projectSpeech({}), "review-message", "Review edits retain the recording UUID");
      await expect(typed).toHaveValue("Planning draft survives closing its text view.");
      await expect(recorded).toHaveValue("Edited speech stays separate.");
      assert.ok((await recorded.boundingBox()).width >= 120, "Compact review keeps a readable editing width");
      assert.ok(await recorded.evaluate(element => element.scrollWidth <= element.clientWidth + 1),
        "Reviewed words wrap within the compact editor rather than clipping horizontally");
      await expect(canonical.getByRole("alert").filter({ hasText: "Delivery was not confirmed. Retry or discard." }))
        .toHaveText("Delivery was not confirmed. Retry or discard.");
      await expect(typedSend).toBeDisabled();
      await typed.press("Enter");
      await expect(typed).toHaveValue("Planning draft survives closing its text view.\n");
      await typed.fill("Planning draft survives closing its text view.");
      assert.equal(f.requests.length, 1, "typed Send cannot compete with a pending voice review");
      await expect(canonical.getByText("Send or discard speech to send text.", { exact: true })).toBeVisible();
      await canonical.getByRole("button", { name: "Minimise avatar", exact: true }).click();
      await expect(microphoneControl).toBeHidden();
      await expect(recorded).toBeVisible();
      await expect(review.getByRole("button", { name: "Discard", exact: true })).toBeVisible();
      await expect(review.getByRole("button", { name: "Send", exact: true })).toBeVisible();
      await canonical.getByRole("button", { name: "Show avatar", exact: true }).click();
      await projectSpeech({ busy: true });
      await expect(typed).toBeDisabled();
      await expect(recorded).toBeDisabled();
      await projectSpeech({ busy: false });
      await expect(typed).toBeEnabled();
      await expect(recorded).toBeEnabled();
      await expect(review.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
      await expect.poll(async () => (await history.boundingBox()).height).toBeGreaterThanOrEqual(100);
      const bounds = await panel.boundingBox();
      for (const control of [typed, recorded, review.getByRole("button", { name: "Discard", exact: true }), review.getByRole("button", { name: "Send", exact: true })]) {
        const box = await control.boundingBox();
        assert.ok(box.y >= bounds.y && box.y + box.height <= bounds.y + bounds.height + 1,
          "Typed input and recording recovery remain inside the short supplied container");
      }
      if (process.env.JSKIT_ASSISTANT_VOICE_BROWSER_ARTIFACTS) {
        await panel.screenshot({ path: join(process.env.JSKIT_ASSISTANT_VOICE_BROWSER_ARTIFACTS, `review-${width}.png`) });
      }
      await review.getByRole("button", { name: "Discard", exact: true }).click();
      await expect(review).toHaveCount(0);
      await expect(typedSend).toBeEnabled();
      await expect(typed).toHaveValue("Planning draft survives closing its text view.");
      await expect(canonical.locator(".assistant-transcript__message-row--user")).toHaveCount(1);
      assert.equal(f.requests.length, 1, "Provisional capture, review edits and discard never submit a canonical message");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await typed.fill("Render the full answer in this same conversation.");
    await typed.press("Enter");
    await f.until(() => f.requests.length === 2, "canonical voice view's existing text submission");
    f.requests[1].text("A **formatted** answer with [help](https://example.com/help).");
    await projectSpeech({ microphone: true, speech: true });
    await expect(microphoneControl).toHaveAccessibleName("Pause");
    const streamingTalkBounds = await microphoneControl.boundingBox();
    f.requests[1].text(" More streamed reply text.".repeat(80));
    await expect(history).toContainText("More streamed reply text.");
    assert.deepEqual(await microphoneControl.boundingBox(), streamingTalkBounds,
      "Growing the canonical reply keeps the active compact Talk rectangle fixed");
    await projectSpeech({ microphone: false, speech: false });
    assert.deepEqual(await microphoneControl.boundingBox(), streamingTalkBounds);
    f.requests[1].finish();
    await expect(history.locator("strong").getByText("formatted", { exact: true })).toBeVisible();
    await expect(history.getByRole("link", { name: "help", exact: true })).toHaveAttribute("href", "https://example.com/help");
    await expect(canonical.locator(".assistant-transcript__message-row--user")).toHaveCount(2);
    await expect(canonical.locator('[data-message-role="assistant"]')).toHaveCount(2);
    assert.equal(f.socketConnections(), 1, "The canonical view retains the existing runtime and realtime connection");
    await projectSpeech({ microphone: true, speech: true, review: "Resolve this speech after changing presentation." });
    await typed.fill("The original typed draft survives inline presentation.");
    const presentationHost = page.locator(".voice-host__body");
    const changePresentation = mode => presentationHost.evaluate((element, value) => {
      let host = element.__vueParentComponent;
      while (host && !host.props.controller) host = host.parent;
      const { controller } = host.props;
      window.inlineVoiceSnapshot ||= {
        controller, session: controller.state.session, binding: controller.state.binding,
        conversationId: controller.state.binding.conversationId
      };
      let application = host.parent;
      while (application && !("voicePresentation" in application.setupState)) application = application.parent;
      application.setupState.voicePresentation = value;
      const original = window.inlineVoiceSnapshot;
      return controller === original.controller && controller.state.session === original.session &&
        controller.state.binding === original.binding && controller.state.binding.conversationId === original.conversationId &&
        controller.state.session.pendingTranscript.value?.messageId === "review-message" &&
        controller.state.session.voice.captureState.value === "listening" &&
        controller.state.session.voice.activeSpeechTurnId.value === "geometry-speech";
    }, mode);
    try {
      for (const mode of ["inline", "dialog", "inline"]) {
        if (mode === "dialog") await page.evaluate(() => window.inlineVoiceSnapshot.controller.reveal());
        assert.equal(await changePresentation(mode), true, "Presentation preserves the original controller, target, capture, active output and recording UUID");
        const surface = mode === "inline"
          ? page.getByRole("region", { name: "Planning conversation", exact: true }) : dialog;
        await expect(surface).toBeVisible();
        await expect(surface.getByRole("button", { name: "Voice settings", exact: true })).toBeVisible();
        if (mode === "inline") {
          await expect(surface.locator(".conversation-dialog__title")).toHaveCount(0);
          await expect(surface.locator(".assistant-conversation__avatar").getByRole("button", { name: "Voice settings", exact: true })).toBeVisible();
        }
        await expect(surface.getByRole("textbox", { name: "Message AI assistant", exact: true }))
          .toHaveValue("The original typed draft survives inline presentation.");
        await expect(surface.getByRole("textbox", { name: "Review your message", exact: true }))
          .toHaveValue("Resolve this speech after changing presentation.");
        await expect(surface.getByRole("button", { name: "Discard", exact: true })).toBeEnabled();
        await expect(surface.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
        if (mode === "inline") {
          await expect(dialog).toHaveCount(0);
          await expect(page.getByRole("button", { name: "Planning · Voice chat", exact: true })).toHaveCount(0);
          await presentationHost.evaluate(element => {
            let host = element.__vueParentComponent;
            while (host && !host.props.controller) host = host.parent;
            host.props.controller.minimize();
          });
          await expect(surface).toBeVisible();
        }
        assert.equal(f.socketConnections(), 1, "Presentation changes retain the original shared realtime connection");
        assert.equal(f.requests.length, 2, "Presentation changes admit no extra messages");
      }
    } finally {
      if (await presentationHost.count()) await changePresentation("dialog");
    }
    assert.deepEqual(errors, []);

  } catch (error) {
    const mounted = page && !page.isClosed() ? await page.evaluate(() => {
      const value = input => input?.__v_isRef ? input.value : input;
      return {
        surfaceConfig: globalThis.__JSKIT_CLIENT_APP_CONFIG__?.assistantSurfaces,
        voiceLayout: [...(document.querySelector(".assistant-voice-conversation")?.querySelectorAll(
          ".assistant-conversation > *, .assistant-prompt-input__field, .assistant-prompt-input__footer, .assistant-composer-actions > *, .assistant-voice-controls > *, .assistant-voice-controls__tools"
        ) || [])].map(element => ({ class: element.className, height: element.getBoundingClientRect().height,
          width: element.getBoundingClientRect().width, scrollHeight: element.scrollHeight })),
        cards: [...document.querySelectorAll(".example__card")].map(card => {
          const input = card.querySelector("textarea");
          let component = card.querySelector(".assistant-client-conversation")?.__vueParentComponent;
          while (component && !component.exposed?.runtime) component = component.parent;
          const runtime = value(component?.exposed?.runtime);
          return { label: card.getAttribute("aria-label"), disabled: input?.disabled,
            visibleText: card.innerText.slice(0, 500),
            props: component ? { conversationId: component.props.conversationId, actorKey: component.props.actorKey,
              surfaceId: component.props.surfaceId, hostSurfaceId: component.props.hostSurfaceId,
              active: component.props.active, hasApi: Boolean(component.props.api) } : null,
            runtime: runtime ? { identity: runtime.identity, available: value(runtime.available),
              current: value(runtime.current), active: value(runtime.active), loading: value(runtime.loading),
              status: value(runtime.snapshot)?.status, error: value(runtime.error) } : null };
        })
      };
    }).catch(error => ({ diagnosticError: error.message })) : null;
    await diagnostic(JSON.stringify({ errors, diagnostics, requests: requests.slice(-20), mounted,
      socketConnections: f.socketConnections(), vite: vite?.readOutput() }));
    throw error;
  }
});
