import assert from "node:assert/strict";
import test from "node:test";
import * as vue from "vue";
import { configureHttpWebClient, getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { useVoiceTransport } from "../src/client/voiceTransport.js";
import { useVoiceConversation } from "../src/client/voiceConversation.js";
import { projectConversationVoiceState } from "../src/client/conversationVoiceState.js";
import { speechTextFromAssistant, splitSpeechText } from "../src/shared/protocol.js";

function mountSetup(setup, router) {
  let value;
  let mounted = true;
  const renderer = vue.createRenderer({
    createComment: () => ({}), createElement: () => ({}), createText: () => ({}),
    insert() {}, remove() {}, patchProp() {}, setElementText() {}, setText() {},
    parentNode: () => null, nextSibling: () => null
  });
  const app = renderer.createApp({
    setup() { value = setup(); return () => null; }
  });
  if (router) app.use(router);
  app.mount({});
  return {
    value,
    unmount() {
      if (!mounted) return;
      mounted = false;
      app.unmount();
    }
  };
}

function mountVoice(t, { autoReady = true, colleague = false, callMode = "hands-free", speechEnabled = false, voiceOptions = {}, defaults = {} } = {}) {
  const media = [];
  const contexts = [];
  const worklets = [];
  const sockets = [];
  const starts = [];
  const notices = [];
  const emitted = [];
  const buffers = [];
  const sources = [];
  const animationFrames = new Map();
  let nextAnimationFrame = 0;
  const connectedNode = () => ({ connect() {}, disconnect() {} });
  class ControlledAudioContext {
    constructor(options) {
      this.sampleRate = options.sampleRate || 48_000;
      this.currentTime = 0;
      this.resumeCalls = 0;
      this.state = "suspended";
      this.destination = {};
      this.audioWorklet = { async addModule() {} };
      contexts.push(this);
    }
    async resume() {
      this.resumeCalls += 1;
      const pending = this.nextResume;
      this.nextResume = null;
      if (pending) await pending;
      if (this.state !== "closed") this.state = "running";
    }
    async close() { this.state = "closed"; }
    createGain() { return { ...connectedNode(), gain: { value: 1 } }; }
    createAnalyser() {
      return {
        ...connectedNode(), fftSize: 1024,
        getFloatTimeDomainData(samples) { samples.fill(0); },
        getByteFrequencyData(samples) { samples.fill(0); }
      };
    }
    createMediaStreamSource(stream) { this.stream = stream; return connectedNode(); }
    createBuffer(channels, length, sampleRate) {
      assert.equal(channels, 1);
      const buffer = {
        duration: length / sampleRate,
        samples: new Float32Array(length),
        copyToChannel(samples, channel) { assert.equal(channel, 0); this.samples.set(samples); }
      };
      buffers.push(buffer);
      return buffer;
    }
    createBufferSource() {
      const context = this;
      const source = {
        stopped: false,
        disconnected: false,
        onended: null,
        connect() {},
        disconnect() { this.disconnected = true; },
        start(at) { this.startedAt = at; },
        stop() { this.stopped = true; },
        finish() {
          if (!this.stopped) context.currentTime = Math.max(context.currentTime, this.startedAt + this.buffer.duration);
          this.onended?.();
        }
      };
      sources.push(source);
      return source;
    }
  }
  class ControlledWorklet {
    constructor(context) {
      this.context = context;
      this.holdFlush = false;
      this.flushRequested = false;
      this.port = {
        onmessage: null,
        postMessage: (message) => {
          if (message.type === "mute") { this.muted = message.muted; return; }
          assert.deepEqual(message, { type: "flush" });
          this.flushRequested = true;
          if (!this.holdFlush) queueMicrotask(() => this.finishFlush());
        }
      };
      worklets.push(this);
    }
    connect() {}
    disconnect() {}
    emit(data) { this.port.onmessage?.({ data }); }
    finishFlush(samples) {
      if (samples) this.emit(samples);
      this.emit({ type: "flushed" });
    }
  }
  class ControlledSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => {
        if (autoReady && this.readyState === 0) this.ready();
      });
    }
    ready() {
      this.readyState = 1;
      this.receive({ type: "voice.ready" });
    }
    receive(message) {
      this.dispatchEvent(new MessageEvent("message", {
        data: message instanceof ArrayBuffer ? message : JSON.stringify(message)
      }));
    }
    send(payload) {
      assert.equal(this.readyState, 1, "the controlled transport only accepts sends while open");
      this.sent.push(payload);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    }
  }
  // Each voice socket asks the page's HTTP client for its connection ticket; signed out, the server gives none.
  const tickets = [];
  const pageClient = getHttpWebClient();
  configureHttpWebClient({
    request: async (path, options) => {
      tickets.push([path, options.body.purpose]);
      return { ticket: "" };
    }
  });
  const restoreGlobals = installGlobals({
    location: { href: "http://voice.test/" },
    window: Object.assign(new EventTarget(), { AudioContext: ControlledAudioContext }),
    requestAnimationFrame(callback) { const id = ++nextAnimationFrame; animationFrames.set(id, callback); return id; },
    cancelAnimationFrame(id) { animationFrames.delete(id); },
    AudioWorkletNode: ControlledWorklet,
    WebSocket: ControlledSocket,
    navigator: {
      mediaDevices: {
        getUserMedia(constraints) {
          const pending = Promise.withResolvers();
          const request = {
            constraints,
            stops: 0,
            settled: false,
            track: { enabled: true, stop: () => { request.stops += 1; } },
            stream: { getTracks: () => [request.track] },
            resolve() { this.settled = true; pending.resolve(this.stream); },
            reject(error) { this.settled = true; pending.reject(error); }
          };
          media.push(request);
          return pending.promise;
        }
      }
    }
  });
  let view;
  t.after(async () => {
    try {
      for (const worklet of worklets) {
        worklet.holdFlush = false;
        if (worklet.flushRequested) worklet.finishFlush();
      }
      view?.unmount();
      for (const request of media) if (!request.settled) request.resolve();
      await Promise.all(starts);
      await flushVue();
    } finally {
      restoreGlobals();
      configureHttpWebClient(pageClient);
    }
  });
  const sessionId = vue.ref("session-a");
  const voiceModule = { useHostVoice: useVoiceTransport };
  let voice;
  const colleagueProps = vue.reactive({ defaults, conversation: { conversationId: "colleague", messages: [], status: "ready" },
    focus: { projectSlug: "example", sessionId: "session-a" }, submit: async () => {} });
  view = mountSetup(() => {
    if (colleague) {
      const state = useVoiceConversation({ id: "conversation", label: "Assistant", state: colleagueProps.conversation,
        get defaults() { return colleagueProps.defaults; },
        get narration() { return colleagueProps.narration; },
        get readAloudChangePending() { return colleagueProps.readAloudChangePending; },
        captureContext: () => ({ ...colleagueProps.focus }),
        submitText: (text, { messageId, context }) => colleagueProps.submit(text, { messageId, focus: context }),
        onError: message => notices.push({ message, intent: "action-feedback" }),
        conversationId: "logical-conversation",
        onPlayback: value => { emitted.push(["playback", value]); return colleagueProps.onPlayback?.(value); },
        onReadAloudChange: value => { emitted.push(["readAloud", value]); return colleagueProps.onReadAloudChange?.(value); },
        onTranscript: (value, metadata) => emitted.push(["transcript", value, metadata]), onVisual: value => emitted.push(["visual", value])
      }, { socketUrl: "/voice" });
      if (callMode) state.callMode.value = callMode;
      voice = state.voice;
      return state;
    }
    voice = useVoiceTransport({ socketUrl: voiceOptions.socketPath || (() => `/voice/${sessionId.value}`),
      interruptSpeechOnListen: true, speechEnabled, ...voiceOptions });
    return voice;
  });
  return {
    media, contexts, worklets, sockets, buffers, sources, sessionId, voice, notices, emitted, tickets,
    advancePlayback(time) {
      contexts[0].currentTime = time;
      for (const [id, callback] of [...animationFrames]) { animationFrames.delete(id); callback(); }
    },
    colleague: colleague ? view.value : null, colleagueProps, unmount: view.unmount,
    anotherVoice() {
      const another = mountSetup(() => voiceModule.useHostVoice({ socketUrl: "/voice/other" }));
      t.after(another.unmount);
      return another.value;
    },
    speak(text, turnId) {
      const starting = voice.speak(text, turnId).then((value) => ({ value }), (error) => ({ error }));
      starts.push(starting);
      return starting;
    },
    start() {
      // Capture rejected starts immediately so failing baseline assertions can
      // still tear down every deferred permission request without unhandled rejections.
      const starting = voice.startListening().then((value) => ({ value }), (error) => ({ error }));
      starts.push(starting);
      return starting;
    }
  };
}

function controls(socket) {
  return socket.sent.filter((item) => typeof item === "string").map((item) => JSON.parse(item));
}

function installGlobals(values) {
  const originals = Object.keys(values).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  return () => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

/** Polls `check` until it holds, failing with `message` after two seconds. */
async function until(check, message) {
  for (const deadline = Date.now() + 2_000; !check();) {
    assert.ok(Date.now() < deadline, message);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

async function flushVue() {
  await vue.nextTick();
  await new Promise(setImmediate);
  await vue.nextTick();
}


test("Colleague can listen during speech and retain its connection across project/session selection", async (t) => {
  const view = mountVoice(t, { speechEnabled: true, voiceOptions: {
    socketPath: "/api/assistant/voice/ws", interruptSpeechOnListen: false
  } });
  await view.speak("We can discuss this while I speak.", "speech-1");
  const socket = view.sockets[0];
  socket.receive({ type: "speech.start", turnId: "speech-1", sampleRate: 22050 });
  socket.receive(new Int16Array([1, 2, 3]).buffer);
  await flushVue();
  const starting = view.start();
  await flushVue();
  view.media[0].resolve();
  assert.deepEqual(await starting, { value: true });
  assert.equal(view.voice.listening.value, true);
  assert.equal(view.voice.speaking.value, true);
  assert.equal(view.voice.activeSpeechTurnId.value, "speech-1");
  assert.equal(view.sources[0].stopped, false);
  assert.equal(controls(socket).some(({ type }) => type === "cancel"), false);
  view.sessionId.value = "another-session";
  await flushVue();
  assert.equal(socket.readyState, 1);
  assert.equal(view.sockets.length, 1);
  assert.equal(view.media[0].stops, 0);
  view.voice.stopSpeaking();
  assert.equal(view.voice.listening.value, true, "Stop speaking must leave capture running");
  assert.equal(view.voice.activeSpeechTurnId.value, "");
  assert.equal(view.sources[0].stopped, true);
  assert.deepEqual(controls(socket).filter(({ type }) => type === "cancel"), [{ type: "cancel", turnId: "speech-1" }]);
  const listenId = view.voice.activeListenTurnId.value;
  await view.voice.stopListening();
  socket.receive({ type: "transcript.final", turnId: listenId, text: "Please change the next step." });
  assert.equal(view.voice.transcript.value, "Please change the next step.");
  assert.equal(view.voice.state.value, "idle");
});

test("finishing either Colleague audio direction does not retire the other", async (t) => {
  const view = mountVoice(t, { speechEnabled: true, voiceOptions: {
    socketPath: "/api/assistant/voice/ws", interruptSpeechOnListen: false
  } });
  const starting = view.start();
  await flushVue();
  view.media[0].resolve();
  await starting;
  const socket = view.sockets[0];
  await view.speak("First answer", "speech-1");
  socket.receive({ type: "speech.start", turnId: "speech-1" });
  socket.receive({ type: "speech.end", turnId: "speech-1" });
  assert.equal(view.voice.listening.value, true);
  assert.equal(view.voice.state.value, "listening");
  await view.speak("Second answer", "speech-2");
  socket.receive({ type: "speech.start", turnId: "speech-2" });
  assert.equal(view.voice.speaking.value, false, "accepting synthesis is not audible speech");
  socket.receive(new Int16Array([1, 2]).buffer);
  await flushVue();
  const turnId = view.voice.activeListenTurnId.value;
  await view.voice.stopListening();
  socket.receive({ type: "transcript.final", turnId, text: "Keep talking" });
  assert.equal(view.voice.speaking.value, true);
  assert.equal(view.voice.activeSpeechTurnId.value, "speech-2");
  assert.equal(view.voice.state.value, "speaking");
});

test("Colleague queues spoken answers independently of steering and drains actual playback", async (t) => {
  const view = mountVoice(t, { colleague: true });
  const colleague = view.colleague;
  view.colleagueProps.conversation.messages = [{ id: "old", role: "assistant", text: "Old reply." }];
  await flushVue();
  await colleague.toggleReadAloud();
  assert.equal(view.sockets.length, 0, "enabling speech does not replay old replies");
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages,
    { id: "one", role: "assistant", text: "First reply." }, { id: "two", role: "assistant", text: "Second reply." }];
  await flushVue();
  const socket = view.sockets[0];
  const first = controls(socket).find(({ type }) => type === "speak.start");
  socket.receive({ type: "speech.start", turnId: first.turnId });
  socket.receive(new Int16Array([1, 2, 3]).buffer);
  socket.receive({ type: "speech.end", turnId: first.turnId });
  view.colleagueProps.conversation.status = "working";
  view.colleagueProps.focus = { projectSlug: "another-project" };
  await flushVue();
  assert.equal(view.voice.activeSpeechTurnId.value, first.turnId);
  assert.equal(controls(socket).filter(({ type }) => type === "speak.start").length, 1);
  view.sources[0].finish();
  await flushVue();
  assert.deepEqual(controls(socket).filter(({ type }) => type === "speak.start").map(({ text }) => text), ["First reply.", "Second reply."]);
  colleague.stopSpeech();
  await flushVue();
  assert.equal(view.voice.activeSpeechTurnId.value, "");
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages];
  await flushVue();
  assert.equal(controls(socket).filter(({ type }) => type === "speak.start").length, 2, "stopped/repolled replies stay retired");
});

test("stopped Colleague speech ignores delayed user history until a new local request is admitted", async (t) => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  view.colleagueProps.conversation.messages = [{ id: "answer-a", role: "assistant", text: "First reply." }];
  await flushVue();
  const socket = view.sockets[0];
  view.colleague.stopSpeech();
  const lateHistory = [
    { id: "user-a", role: "user", text: "An earlier question" },
    ...view.colleagueProps.conversation.messages,
    { id: "notice-a", role: "assistant", text: "A delayed update." }
  ];
  view.colleagueProps.conversation.messages = lateHistory;
  await flushVue();
  assert.equal(controls(socket).filter(({ type }) => type === "speak.start").length, 1);
  view.colleague.inviteSpeech("user-b");
  view.colleagueProps.conversation.messages = [...lateHistory,
    { id: "notice-b", role: "assistant", text: "Another old update." }];
  await flushVue();
  assert.equal(controls(socket).filter(({ type }) => type === "speak.start").length, 1, "sending alone cannot replay previous answers");
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages,
    { id: "user-b", role: "user", text: "Please answer again" },
    { id: "answer-b", role: "assistant", text: "New invited answer." }];
  await flushVue();
  assert.deepEqual(controls(socket).filter(({ type }) => type === "speak.start").map(({ text }) => text), ["First reply.", "New invited answer."]);
});

test("Stop during submission survives admission, retry and reopening the microphone", async (t) => {
  const view = mountVoice(t, { colleague: true });
  const delivered = [];
  view.colleagueProps.submit = async (text, options) => delivered.push({ text, ...options });
  await view.colleague.toggleReadAloud();
  view.colleague.inviteSpeech("pending-user");
  view.colleague.stopSpeech();
  const starting = view.colleague.talk();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  view.colleague.inviteSpeech("pending-user");
  view.colleagueProps.conversation.messages = [
    { id: "pending-user", role: "user", text: "The delayed request" },
    { id: "pending-answer", role: "assistant", text: "Its delayed answer." }
  ];
  await flushVue();
  assert.equal(view.voice.listening.value, true);
  assert.equal(controls(socket).some(({ type }) => type === "speak.start"), false);
  socket.receive({ type: "transcript.partial", turnId: view.voice.activeListenTurnId.value, text: "Now tell me" });
  await view.colleague.talk();
  socket.receive({ type: "transcript.final", turnId: view.voice.activeListenTurnId.value, text: "Now tell me" });
  await flushVue();
  assert.equal(controls(socket).some(({ type }) => type === "speak.start"), false, "transcript delivery does not revive an old answer");
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages,
    { id: delivered[0].messageId, role: "user", text: delivered[0].text },
    { id: "fresh-answer", role: "assistant", text: "A newly invited answer." }];
  await flushVue();
  assert.deepEqual(controls(socket).filter(({ type }) => type === "speak.start").map(({ text }) => text), ["A newly invited answer."]);
});

test("late playback preparation cannot undo a newer Stop speaking", async (t) => {
  const view = mountVoice(t, { colleague: true });
  await view.voice.preparePlayback();
  const resume = Promise.withResolvers();
  t.after(() => resume.resolve());
  view.contexts[0].state = "suspended";
  view.contexts[0].nextResume = resume.promise;
  const enabling = view.colleague.toggleReadAloud();
  view.colleague.stopSpeech();
  resume.resolve();
  await enabling;
  view.colleagueProps.conversation.messages = [{ id: "late-answer", role: "assistant", text: "Stay quiet." }];
  await flushVue();
  assert.equal(view.sockets.length, 0);
});

test("Colleague delivers a final transcript once with its recording target and retains retry identity", async (t) => {
  const view = mountVoice(t, { colleague: true });
  const deliveries = [];
  view.colleagueProps.submit = async (text, options) => {
    deliveries.push({ text, ...options });
    if (deliveries.length === 1) throw new Error("Delivery could not be confirmed.");
  };
  const talking = view.colleague.talk();
  await flushVue();
  view.media[0].resolve();
  await talking;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  view.colleagueProps.focus = { projectSlug: "other", sessionId: "other-session" };
  socket.receive({ type: "transcript.partial", turnId, text: "Partial" });
  await flushVue();
  assert.equal(deliveries.length, 0);
  await view.colleague.talk();
  socket.receive({ type: "transcript.final", turnId, text: "Steer this session." });
  await flushVue();
  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0].focus, { projectSlug: "example", sessionId: "session-a" });
  assert.equal(view.colleague.pendingTranscript.value.text, "Steer this session.");
  assert.equal(view.notices.length, 1);
  assert.equal(view.notices[0].intent, "action-feedback");
  await view.colleague.deliverTranscript();
  assert.deepEqual(deliveries[1], deliveries[0]);
  assert.equal(view.colleague.pendingTranscript.value, null);
  socket.receive({ type: "transcript.final", turnId, text: "Steer this session." });
  await flushVue();
  assert.equal(deliveries.length, 2);
});

test("Colleague clears an admitted voice retry on readback and dismisses an unsent utterance without resending", async (t) => {
  const view = mountVoice(t, { colleague: true });
  let submissions = 0;
  view.colleagueProps.submit = async () => { submissions += 1; throw new Error("Network request failed."); };
  const pending = { text: "Open my project", messageId: "voice-retry", focus: { projectSlug: "example" } };
  view.colleague.pendingTranscript.value = pending;
  await view.colleague.deliverTranscript();
  await flushVue();
  assert.equal(view.colleague.error.value, "Network request failed.");
  assert.equal(view.notices.length, 1);
  view.colleagueProps.conversation.messages = [{ id: "another", role: "user", text: pending.text }];
  await flushVue();
  assert.ok(view.colleague.pendingTranscript.value, "equal text is not an admission receipt");
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages,
    { id: pending.messageId, role: "user", text: pending.text }];
  await flushVue();
  assert.equal(view.colleague.pendingTranscript.value, null);
  assert.equal(view.colleague.error.value, "");
  assert.equal(submissions, 1, "readback must not replay the utterance");
  view.colleague.pendingTranscript.value = { ...pending, messageId: "unsent" };
  await view.colleague.deliverTranscript();
  await flushVue();
  view.colleague.dismissTranscript();
  assert.equal(view.colleague.pendingTranscript.value, null);
  assert.equal(view.colleague.error.value, "");
  assert.equal(submissions, 2, "Dismiss never submits");
});

test("discarding Colleague recording preserves speech and prevents late transcript delivery", async (t) => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  const deliveries = [];
  view.colleagueProps.submit = async (...args) => deliveries.push(args);
  const talking = view.colleague.talk();
  await flushVue();
  view.media[0].resolve();
  await talking;
  await view.speak("Continuing to speak.", "reply");
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "speech.start", turnId: "reply" });
  socket.receive(new Int16Array([1, 2]).buffer);
  await view.colleague.cancelRecording();
  socket.receive({ type: "transcript.final", turnId, text: "Discarded." });
  await flushVue();
  assert.deepEqual(deliveries, []);
  assert.equal(view.voice.speaking.value, true);
  assert.deepEqual(controls(socket).filter(({ type }) => type === "cancel"), [{ type: "cancel", turnId }]);
});

test("session and Colleague microphone acquisition cannot overlap", async (t) => {
  const view = mountVoice(t, { colleague: true });
  const sessionVoice = view.anotherVoice();
  const talking = view.colleague.talk();
  await flushVue();
  assert.equal(await sessionVoice.startListening(), false);
  assert.match(sessionVoice.error.value, /other conversation/);
  assert.equal(view.media.length, 1);
  view.media[0].resolve();
  await talking;
  await view.colleague.cancelRecording();
  const startingSession = sessionVoice.startListening();
  await flushVue();
  view.media[1].resolve();
  assert.equal(await startingSession, true);
  await sessionVoice.cancel();
});

test("session and Colleague speech wait for each other without replacing a playing answer", async (t) => {
  const view = mountVoice(t, { speechEnabled: true });
  const other = view.anotherVoice();
  await view.speak("Session answer.", "session-reply");
  const socket = view.sockets[0];
  socket.receive({ type: "speech.start", turnId: "session-reply" });
  const waiting = other.speak("Colleague answer.", "colleague-reply");
  await flushVue();
  assert.deepEqual(controls(view.sockets[1]), []);
  assert.equal(view.voice.activeSpeechTurnId.value, "session-reply");
  socket.receive({ type: "speech.end", turnId: "session-reply" });
  assert.equal(await waiting, true);
  assert.equal(controls(view.sockets[1])[0].turnId, "colleague-reply");
  const cancelled = view.speak("Queued then cancelled.", "cancelled");
  await flushVue();
  view.voice.stopSpeaking();
  assert.deepEqual(await cancelled, { value: false });
  other.stopSpeaking();
  await flushVue();
  assert.equal(controls(socket).filter(({ type }) => type === "speak.start").length, 1);
});

test("voice overlapping Talk requests own only one pending microphone acquisition", async (t) => {
  const view = mountVoice(t);
  const first = view.start();
  await flushVue();
  assert.equal(view.media.length, 1);

  const second = view.start();
  await flushVue();
  assert.equal(view.media.length, 1, "another Talk press cannot acquire a second unowned stream");
  view.media[0].resolve();
  assert.deepEqual(await first, { value: true });
  await second;
  assert.equal(controls(view.sockets[0]).filter((message) => message.type === "listen.start").length, 1);
  await view.voice.cancel();
  assert.equal(view.media[0].stops, 1);
});

test("voice microphone startup does not wait for speaker playback to resume", async (t) => {
  const view = mountVoice(t);
  await view.voice.preparePlayback();
  const resume = Promise.withResolvers();
  view.contexts[0].nextResume = resume.promise;
  const starting = view.start();
  try {
    await flushVue();
    assert.equal(view.media.length, 1, "speaker startup must not block microphone permission");
    view.media[0].resolve();
    assert.deepEqual(await starting, { value: true });
  } finally {
    resume.resolve();
  }
});

test("voice preserves a service rejection during connection and allows the next Talk request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = mountVoice(t, { autoReady: false });
  const starting = view.start();
  await flushVue();
  view.sockets[0].receive({ type: "error", code: "voice_busy", message: "Voice is busy. Try again shortly." });
  await flushVue();
  t.mock.timers.tick(8_000);
  assert.deepEqual(await starting, { value: false });
  assert.equal(view.voice.error.value, "Voice is busy. Try again shortly.");
  assert.equal(view.media.length, 0);
  const retry = view.start();
  await flushVue();
  view.sockets[1].ready();
  await flushVue();
  view.media[0].resolve();
  assert.deepEqual(await retry, { value: true });
  assert.equal(view.voice.error.value, "");
});

test("voice cancel disposes a microphone granted after the pending Talk request was cancelled", async (t) => {
  const view = mountVoice(t);
  const starting = view.start();
  await flushVue();
  assert.equal(view.media.length, 1);

  await view.voice.cancel();
  assert.equal(view.voice.state.value, "idle");
  view.media[0].resolve();
  const result = await starting;

  assert.deepEqual(controls(view.sockets[0]), [], "cancelled acquisition must not announce a late listen.start");
  assert.deepEqual(result, { value: false });
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.contexts.find((context) => context.stream === view.media[0].stream).state, "closed");
  assert.equal(view.voice.state.value, "idle");
  assert.equal(view.voice.error.value, "");
});

test("voice changing sessions keeps the new microphone owner when an old permission request resolves", async (t) => {
  const view = mountVoice(t);
  const oldStart = view.start();
  await flushVue();
  assert.equal(view.media.length, 1);

  view.sessionId.value = "session-b";
  await flushVue();
  const currentStart = view.start();
  await flushVue();
  assert.equal(view.media.length, 2);
  assert.equal(view.sockets[0].url, "ws://voice.test/voice/session-a");
  assert.equal(view.sockets[1].url, "ws://voice.test/voice/session-b");
  assert.deepEqual(view.tickets, [["/api/session/ticket", "socket"], ["/api/session/ticket", "socket"]]);
  assert.equal(view.sockets[0].readyState, 3);
  view.media[1].resolve();
  assert.deepEqual(await currentStart, { value: true });
  const currentTurn = controls(view.sockets[1])[0].turnId;
  view.worklets[0].emit(new Float32Array([0.05]));
  const currentLevel = view.voice.inputLevel.value;
  assert.ok(currentLevel > 0);

  view.media[0].resolve();
  const oldResult = await oldStart;
  assert.deepEqual(controls(view.sockets[1]), [{ type: "listen.start", turnId: currentTurn, sampleRate: 16_000 }],
    "the old session must not start another recording on the new session's socket");
  assert.deepEqual(oldResult, { value: false });
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.media[1].stops, 0);
  assert.equal(view.voice.listening.value, true);
  assert.equal(view.voice.inputLevel.value, currentLevel, "old capture cleanup must not reset B's input meter");
  await view.voice.cancel();
  assert.equal(view.media[1].stops, 1, "cancel must still own B's live capture");
});

test("voice unmount silently disposes a microphone granted after component teardown", async (t) => {
  const view = mountVoice(t);
  const starting = view.start();
  await flushVue();
  assert.equal(view.media.length, 1);

  view.unmount();
  view.media[0].resolve();
  const result = await starting;
  assert.deepEqual(result, { value: false }, "teardown cancels pending Talk instead of reporting a late connection failure");
  assert.equal(view.media[0].stops, 1);
  assert.deepEqual(controls(view.sockets[0]), []);
  assert.ok(view.contexts.every((context) => context.state === "closed"));
  assert.equal(view.voice.error.value, "");
});

test("voice normal Stop flushes native 16 kHz final PCM before listen.stop and releases capture", async (t) => {
  const view = mountVoice(t);
  const starting = view.start();
  await flushVue();
  view.media[0].resolve();
  assert.deepEqual(await starting, { value: true });
  assert.equal(view.media[0].constraints.audio.sampleRate.ideal, 16_000);
  const capture = view.worklets[0];
  const socket = view.sockets[0];
  const turnId = controls(socket)[0].turnId;
  capture.emit(new Float32Array([0.5]));
  assert.ok(view.voice.inputLevel.value > 0);

  capture.holdFlush = true;
  const stopping = view.voice.stopListening();
  assert.equal(capture.flushRequested, true);
  assert.equal(view.media[0].stops, 0);
  assert.deepEqual(controls(socket).map((message) => message.type), ["listen.start"]);
  capture.finishFlush(new Float32Array([-1, 1]));
  await stopping;

  assert.deepEqual(socket.sent.map((item) => typeof item === "string" ? JSON.parse(item).type : "pcm"),
    ["listen.start", "pcm", "pcm", "listen.stop"]);
  assert.deepEqual([...new Int16Array(socket.sent[2])], [-32_768, 32_767]);
  assert.deepEqual(controls(socket)[1], { turnId, type: "listen.stop" });
  assert.equal(view.media[0].stops, 1);
  assert.equal(capture.context.state, "closed");
  assert.equal(view.voice.inputLevel.value, 0);
  assert.equal(view.voice.state.value, "transcribing");

  socket.receive({ type: "transcript.final", turnId, text: "Current session message" });
  assert.equal(view.voice.transcript.value, "Current session message");
  assert.equal(view.voice.state.value, "idle");
});

test("voice repeated Stop sends one control after the owned capture's final PCM flush", async (t) => {
  const view = mountVoice(t);
  const starting = view.start();
  await flushVue();
  view.media[0].resolve();
  assert.deepEqual(await starting, { value: true });
  const capture = view.worklets[0];
  const socket = view.sockets[0];
  const turnId = controls(socket)[0].turnId;

  capture.holdFlush = true;
  const firstStop = view.voice.stopListening();
  const secondStop = view.voice.stopListening();
  await flushVue();
  assert.equal(capture.flushRequested, true);
  assert.deepEqual(controls(socket).map((message) => message.type), ["listen.start"],
    "a repeated Stop cannot send control before the first Stop flushes its capture");
  assert.equal(view.media[0].stops, 0);
  assert.notEqual(capture.context.state, "closed");

  capture.finishFlush(new Float32Array([-1, 1]));
  await Promise.all([firstStop, secondStop]);
  assert.deepEqual(socket.sent.map((item) => typeof item === "string" ? JSON.parse(item).type : "pcm"),
    ["listen.start", "pcm", "listen.stop"]);
  assert.deepEqual([...new Int16Array(socket.sent[1])], [-32_768, 32_767]);
  assert.deepEqual(controls(socket)[1], { turnId, type: "listen.stop" });
  assert.equal(view.media[0].stops, 1);
  assert.equal(capture.context.state, "closed");
  assert.equal(view.voice.state.value, "transcribing");

  await view.voice.stopListening();
  assert.deepEqual(controls(socket).map((message) => message.type), ["listen.start", "listen.stop"],
    "awaiting the transcript must not permit another Stop for the same capture");
  assert.equal(view.media[0].stops, 1);
});

test("voice current microphone denial remains visible and a later Talk request can recover", async (t) => {
  const view = mountVoice(t);
  const denied = view.start();
  await flushVue();
  view.media[0].reject(Object.assign(new Error("Controlled permission denial"), { name: "NotAllowedError" }));
  assert.deepEqual(await denied, { value: false });
  assert.match(view.voice.error.value, /Microphone access was denied/u);
  assert.equal(view.voice.state.value, "error");

  const retry = view.start();
  await flushVue();
  assert.equal(view.media.length, 2);
  view.media[1].resolve();
  assert.deepEqual(await retry, { value: true });
  assert.equal(view.voice.error.value, "");
  assert.equal(view.voice.listening.value, true);
  await view.voice.cancel();
  assert.equal(view.media[1].stops, 1);
});

for (const failure of ["active socket loss", "terminal server error"]) {
  test(`voice Talk retries after ${failure} by disposing the old capture and acquiring a new one`, async (t) => {
    const view = mountVoice(t);
    const first = view.start();
    await flushVue();
    view.media[0].resolve();
    assert.deepEqual(await first, { value: true });
    const oldSocket = view.sockets[0];
    const oldCapture = view.worklets[0];
    const oldTurn = controls(oldSocket)[0].turnId;

    if (failure === "active socket loss") oldSocket.close();
    else oldSocket.receive({ type: "error", message: "Voice recordings are limited to 60 seconds." });
    await flushVue();
    assert.equal(view.voice.state.value, "error");
    assert.match(view.voice.error.value, failure === "active socket loss"
      ? /Voice connection was interrupted/u
      : /Voice recordings are limited to 60 seconds/u);

    const retry = view.start();
    await flushVue();
    assert.equal(view.media.length, 2, "the failed active turn must not permanently block another Talk request");
    assert.equal(view.media[0].stops, 1, "retry must release the failed turn's microphone");
    assert.equal(oldCapture.context.state, "closed");
    view.media[1].resolve();
    assert.deepEqual(await retry, { value: true });
    const currentSocket = view.sockets.at(-1);
    const currentTurn = controls(currentSocket).filter((message) => message.type === "listen.start").at(-1).turnId;
    assert.notEqual(currentTurn, oldTurn);
    assert.equal(view.voice.error.value, "");
    assert.equal(view.voice.listening.value, true);
    assert.equal(view.media[1].stops, 0);
    await view.voice.cancel();
    assert.equal(view.media[1].stops, 1);
  });
}

test("voice stale socket errors and late failed-capture cleanup cannot retire a newer session", async (t) => {
  const view = mountVoice(t);
  const first = view.start();
  await flushVue();
  view.media[0].resolve();
  assert.deepEqual(await first, { value: true });
  const oldSocket = view.sockets[0];
  const oldCapture = view.worklets[0];
  oldCapture.holdFlush = true;
  oldSocket.receive({ type: "error", message: "Current recording failed." });
  assert.equal(view.voice.state.value, "error");
  assert.equal(oldCapture.flushRequested, true);

  view.sessionId.value = "session-b";
  const next = view.start();
  await flushVue();
  view.media[1].resolve();
  assert.deepEqual(await next, { value: true });
  view.worklets[1].emit(new Float32Array([0.05]));
  const currentLevel = view.voice.inputLevel.value;
  const currentControls = controls(view.sockets[1]);

  oldSocket.receive({ type: "error", message: "Stale previous connection failure." });
  oldCapture.finishFlush(new Float32Array([-1, 1]));
  await flushVue();
  assert.equal(view.voice.state.value, "listening");
  assert.equal(view.voice.error.value, "");
  assert.equal(view.voice.inputLevel.value, currentLevel);
  assert.deepEqual(controls(view.sockets[1]), currentControls);
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.media[1].stops, 0);
});

test("voice socket loss during permission acquisition retires pending Talk and allows retry", async (t) => {
  const view = mountVoice(t);
  const first = view.start();
  await flushVue();
  assert.equal(view.media.length, 1);
  view.sockets[0].close();
  await flushVue();
  assert.equal(view.voice.state.value, "error");
  assert.match(view.voice.error.value, /Voice connection was interrupted/u);

  const retry = view.start();
  await flushVue();
  assert.equal(view.media.length, 2);
  view.media[1].resolve();
  assert.deepEqual(await retry, { value: true });
  view.media[0].resolve();
  assert.deepEqual(await first, { value: false });
  assert.equal(view.voice.state.value, "listening");
  assert.equal(view.voice.error.value, "");
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.media[1].stops, 0);
});

test("voice stale playback rejection cannot release a newer session's microphone", async (t) => {
  const resume = Promise.withResolvers();
  resume.promise.catch(() => null);
  t.after(() => resume.reject(new Error("Controlled resume cleanup")));
  const view = mountVoice(t, { speechEnabled: true });
  assert.equal(await view.voice.speak("Previous session answer", "speech-a"), true);
  view.sockets[0].receive({ type: "speech.start", turnId: "speech-a", sampleRate: 22_050 });
  view.contexts[0].nextResume = resume.promise;
  view.sockets[0].receive({ type: "speech.segment", turnId: "speech-a", sampleCount: 1 });
  view.sockets[0].receive(new ArrayBuffer(2));
  await flushVue();
  assert.equal(view.contexts[0].nextResume, null, "the real playback queue is awaiting this resume");

  view.sessionId.value = "session-b";
  const starting = view.start();
  await flushVue();
  view.media[0].resolve();
  assert.deepEqual(await starting, { value: true });
  const currentSocket = view.sockets[1];
  const currentTurn = controls(currentSocket)[0].turnId;
  view.worklets[0].emit(new Float32Array([0.05]));
  const currentLevel = view.voice.inputLevel.value;

  resume.reject(new Error("Stale previous-session playback failure"));
  await flushVue();
  assert.equal(view.voice.error.value, "");
  assert.equal(view.media[0].stops, 0);
  assert.equal(view.voice.inputLevel.value, currentLevel);
  assert.equal(view.voice.state.value, "listening", "the stale queue finalizer must not set B idle");
  await view.voice.stopListening();
  assert.deepEqual(controls(currentSocket).at(-1), { turnId: currentTurn, type: "listen.stop" });
  assert.equal(view.media[0].stops, 1, "B's own Stop still owns and releases its capture");
});

test("voice current playback rejection remains a visible current error", async (t) => {
  const resume = Promise.withResolvers();
  resume.promise.catch(() => null);
  t.after(() => resume.reject(new Error("Controlled resume cleanup")));
  const view = mountVoice(t, { speechEnabled: true });
  assert.equal(await view.voice.speak("Current answer", "speech-current"), true);
  view.sockets[0].receive({ type: "speech.start", turnId: "speech-current", sampleRate: 22_050 });
  view.contexts[0].nextResume = resume.promise;
  view.sockets[0].receive({ type: "speech.segment", turnId: "speech-current", sampleCount: 1 });
  view.sockets[0].receive(new ArrayBuffer(2));
  await flushVue();
  assert.equal(view.contexts[0].nextResume, null);

  resume.reject(new Error("Current playback failed to resume"));
  await flushVue();
  assert.equal(view.voice.state.value, "error");
  assert.equal(view.voice.error.value, "Current playback failed to resume");
});

for (const type of ["busy", "error"]) {
  test(`voice stale tagged speech ${type} on the same socket cannot release a newer recording`, async (t) => {
    const view = mountVoice(t, { speechEnabled: true });
    assert.equal(await view.voice.speak("Previous speech", "speech-a"), true);
    const socket = view.sockets[0];
    const starting = view.start();
    await flushVue();
    view.media[0].resolve();
    assert.deepEqual(await starting, { value: true });
    assert.equal(view.sockets.length, 1, "Talk reuses the same ready connection");
    const currentTurn = controls(socket).find((message) => message.type === "listen.start").turnId;
    view.worklets[0].emit(new Float32Array([0.05]));
    const currentLevel = view.voice.inputLevel.value;

    socket.receive({ type, turnId: "speech-a", message: "Delayed previous speech failure." });
    await flushVue();
    assert.equal(view.media[0].stops, 0, "a stale speech failure must not release B's live microphone");
    assert.equal(view.voice.error.value, "");
    assert.equal(view.voice.state.value, "listening");
    assert.equal(view.voice.inputLevel.value, currentLevel);
    await view.voice.stopListening();
    assert.deepEqual(controls(socket).at(-1), { turnId: currentTurn, type: "listen.stop" });
    assert.equal(view.media[0].stops, 1);
  });
}

test("voice current tagged speech error remains visible", async (t) => {
  const view = mountVoice(t, { speechEnabled: true });
  assert.equal(await view.voice.speak("Current speech", "speech-current"), true);
  view.sockets[0].receive({ type: "error", turnId: "speech-current", message: "Current synthesis failed." });
  await flushVue();

  assert.equal(view.voice.error.value, "Current synthesis failed.");
  assert.equal(view.voice.state.value, "error");
});

test("voice permission denial after cancellation stays silent", async (t) => {
  const view = mountVoice(t);
  const starting = view.start();
  await flushVue();
  await view.voice.cancel();
  view.media[0].reject(Object.assign(new Error("Late controlled denial"), { name: "NotAllowedError" }));

  assert.deepEqual(await starting, { value: false });
  assert.equal(view.voice.error.value, "");
  assert.equal(view.voice.state.value, "idle");
  assert.deepEqual(controls(view.sockets[0]), []);
});

test("voice changing sessions during Stop flush cannot finish or reset the new recording", async (t) => {
  const view = mountVoice(t);
  const first = view.start();
  await flushVue();
  view.media[0].resolve();
  assert.deepEqual(await first, { value: true });
  const oldCapture = view.worklets[0];
  oldCapture.holdFlush = true;
  const stopping = view.voice.stopListening().then((value) => ({ value }), (error) => ({ error }));
  assert.equal(oldCapture.flushRequested, true);

  view.sessionId.value = "session-b";
  await flushVue();
  const next = view.start();
  await flushVue();
  view.media[1].resolve();
  assert.deepEqual(await next, { value: true });
  const currentControls = controls(view.sockets[1]);
  view.worklets[1].emit(new Float32Array([0.05]));
  const currentLevel = view.voice.inputLevel.value;

  oldCapture.finishFlush(new Float32Array([-1, 1]));
  assert.deepEqual(await stopping, { value: undefined });
  assert.deepEqual(controls(view.sockets[1]), currentControls);
  assert.equal(view.voice.listening.value, true);
  assert.equal(view.voice.inputLevel.value, currentLevel);
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.media[1].stops, 0);
});

test("voice cancelling a pending connection leaves a later session ready to record", async (t) => {
  const view = mountVoice(t, { autoReady: false });
  const first = view.start();
  await flushVue();
  assert.equal(view.sockets.length, 1);
  assert.equal(view.media.length, 0);

  await view.voice.cancel();
  assert.deepEqual(await first, { value: false });
  assert.equal(view.voice.error.value, "");
  view.sessionId.value = "session-b";
  const next = view.start();
  await flushVue();
  view.sockets[1].ready();
  await flushVue();
  view.media[0].resolve();
  assert.deepEqual(await next, { value: true });
  assert.equal(view.voice.listening.value, true);
  assert.equal(view.voice.ready.value, true);
  assert.equal(view.voice.error.value, "");
});

for (const recording of [false, true]) {
  test(`voice obsolete speech.start cannot revive cancelled playback${recording ? " over a recording" : ""}`, async (t) => {
    const view = mountVoice(t, { speechEnabled: true });
    assert.equal(await view.voice.speak("Cancelled speech", "speech-a"), true);
    await view.voice.cancel();
    if (recording) {
      const starting = view.start();
      await flushVue();
      view.media[0].resolve();
      assert.deepEqual(await starting, { value: true });
    }

    view.sockets[0].receive({ type: "speech.start", turnId: "speech-a", sampleRate: 22_050 });
    view.sockets[0].receive({ type: "speech.segment", turnId: "speech-a", sampleCount: 1 });
    view.sockets[0].receive(new Int16Array([100]).buffer);
    await flushVue();
    assert.equal(view.voice.activeSpeechTurnId.value, "");
    assert.equal(view.voice.state.value, recording ? "listening" : "idle");
    assert.equal(view.buffers.length, 0);
    if (recording) assert.equal(view.media[0].stops, 0);
  });
}

test("voice ignores obsolete stream frames while B awaits its start and then completes B normally", async (t) => {
  const view = mountVoice(t, { speechEnabled: true });
  assert.equal(await view.voice.speak("Previous answer", "speech-a"), true);
  assert.equal(await view.voice.speak("Current answer", "speech-b"), true);
  const socket = view.sockets[0];
  socket.receive({ type: "speech.start", turnId: "speech-a", sampleRate: 22_050 });
  socket.receive({ type: "speech.segment", turnId: "speech-a", sampleCount: 1 });
  socket.receive(new Int16Array([100]).buffer);
  socket.receive({ type: "speech.end", turnId: "speech-a" });
  await flushVue();
  assert.equal(view.voice.activeSpeechTurnId.value, "speech-b");
  assert.equal(view.voice.state.value, "thinking");
  assert.equal(view.buffers.length, 0);

  socket.receive({ type: "speech.start", turnId: "speech-b", sampleRate: 22_050 });
  socket.receive({ type: "speech.segment", turnId: "speech-b", sampleCount: 2 });
  socket.receive(new Int16Array([200, 300]).buffer);
  socket.receive({ type: "speech.end", turnId: "speech-b" });
  await flushVue();
  assert.deepEqual(view.buffers.map((buffer) => [...buffer.samples]), [[200 / 32_768, 300 / 32_768]]);
  assert.equal(view.voice.state.value, "speaking", "speech.end does not discard scheduled audio");
  view.sources[0].finish();
  assert.equal(view.voice.state.value, "idle");
  assert.equal(view.voice.activeSpeechTurnId.value, "");
});

for (const settleOldFirst of [true, false]) {
  test(`voice B drains its own queue with old A ${settleOldFirst ? "settling during B" : "still pending"}`, async (t) => {
    const oldResume = Promise.withResolvers();
    const currentResume = Promise.withResolvers();
    t.after(() => { oldResume.resolve(); currentResume.resolve(); });
    const receipts = [];
    const view = mountVoice(t, { speechEnabled: true, voiceOptions: { onPlayback: event => receipts.push(event) } });
    assert.equal(await view.voice.speak("Previous answer", "speech-a"), true);
    const socket = view.sockets[0];
    socket.receive({ type: "speech.start", turnId: "speech-a", sampleRate: 22_050 });
    view.contexts[0].nextResume = oldResume.promise;
    socket.receive({ type: "speech.segment", turnId: "speech-a", segmentIndex: 0, sampleCount: 1 });
    socket.receive(new Int16Array([100]).buffer);
    socket.receive({ type: "speech.segment", turnId: "speech-a", segmentIndex: 1, sampleCount: 1 });
    socket.receive(new Int16Array([101]).buffer);
    await flushVue();
    assert.equal(view.contexts[0].nextResume, null);

    assert.equal(await view.voice.speak("Current answer", "speech-b"), true);
    socket.receive({ type: "speech.start", turnId: "speech-b", sampleRate: 22_050 });
    socket.receive({ type: "speech.segment", turnId: "speech-b", segmentIndex: 0, sampleCount: 1 });
    socket.receive(new Int16Array([200]).buffer);
    await flushVue();
    assert.equal(view.buffers.length, 1, "B must schedule without waiting for A's obsolete resume");
    view.contexts[0].nextResume = currentResume.promise;
    socket.receive({ type: "speech.segment", turnId: "speech-b", segmentIndex: 1, sampleCount: 1 });
    socket.receive(new Int16Array([201]).buffer);
    socket.receive({ type: "speech.end", turnId: "speech-b" });
    await flushVue();
    assert.equal(view.contexts[0].nextResume, null);
    view.sources[0].finish();

    if (settleOldFirst) {
      oldResume.resolve();
      await flushVue();
    }
    assert.equal(view.voice.activeSpeechTurnId.value, "speech-b");
    assert.equal(view.voice.state.value, "thinking", "B waits for its second frame without claiming it is audible");
    assert.equal(view.buffers.length, 1);

    currentResume.resolve();
    await flushVue();
    assert.deepEqual(view.buffers.map((buffer) => [...buffer.samples]), [[200 / 32_768], [201 / 32_768]]);
    assert.ok(view.sources[1].startedAt > view.sources[0].startedAt);
    view.sources[1].finish();
    assert.equal(view.voice.activeSpeechTurnId.value, "");
    assert.equal(view.voice.state.value, "idle", "B completes after its own final source, independently of A");

    oldResume.resolve();
    await flushVue();
    assert.equal(view.buffers.length, 2);
    assert.equal(view.voice.state.value, "idle");
    assert.deepEqual(receipts, [
      { turnId: "speech-a", phase: "interrupted", reason: "cancelled" },
      { turnId: "speech-b", phase: "started" },
      { turnId: "speech-b", phase: "completed" }
    ], "obsolete queue settlement cannot emit for either output again");
  });
}

test("voice a stopped source's delayed ended event cannot set a newer recording idle", async (t) => {
  const view = mountVoice(t, { speechEnabled: true });
  assert.equal(await view.voice.speak("Previous answer", "speech-a"), true);
  view.sockets[0].receive({ type: "speech.start", turnId: "speech-a", sampleRate: 22_050 });
  view.sockets[0].receive({ type: "speech.segment", turnId: "speech-a", sampleCount: 1 });
  view.sockets[0].receive(new Int16Array([100]).buffer);
  await flushVue();
  const oldSource = view.sources[0];

  const starting = view.start();
  await flushVue();
  view.media[0].resolve();
  assert.deepEqual(await starting, { value: true });
  assert.equal(oldSource.stopped, true);
  oldSource.finish();
  assert.equal(oldSource.disconnected, true);
  assert.equal(view.voice.state.value, "listening");
  assert.equal(view.media[0].stops, 0);
});

for (const ending of ["cancel", "unmount"]) {
  test(`voice queued PCM does not prepare or allocate audio after ${ending}`, async (t) => {
    const resume = Promise.withResolvers();
    t.after(() => resume.resolve());
    const view = mountVoice(t, { speechEnabled: true });
    assert.equal(await view.voice.speak("Previous answer", "speech-a"), true);
    view.sockets[0].receive({ type: "speech.start", turnId: "speech-a", sampleRate: 22_050 });
    const context = view.contexts[0];
    context.nextResume = resume.promise;
    view.sockets[0].receive({ type: "speech.segment", turnId: "speech-a", segmentIndex: 0, sampleCount: 1 });
    view.sockets[0].receive(new Int16Array([100]).buffer);
    view.sockets[0].receive({ type: "speech.segment", turnId: "speech-a", segmentIndex: 1, sampleCount: 1 });
    view.sockets[0].receive(new Int16Array([101]).buffer);
    await flushVue();
    const resumeCalls = context.resumeCalls;
    if (ending === "unmount") view.unmount();
    else await view.voice.cancel();

    resume.resolve();
    await flushVue();
    assert.equal(view.contexts.length, 1, "obsolete queued work cannot create a replacement AudioContext");
    assert.equal(context.resumeCalls, resumeCalls, "the next obsolete frame must stop before preparePlayback");
    assert.equal(view.buffers.length, 0);
    assert.equal(view.sources.length, 0);
    if (ending === "unmount") assert.equal(context.state, "closed");
  });
}

for (const ending of ["cancel", "session change", "unmount", "mute then unmute"]) {
  test(`voice pending speech preparation cannot resume after ${ending}`, async (t) => {
    const resume = Promise.withResolvers();
    t.after(() => resume.resolve());
    const enabled = vue.ref(true);
    const view = mountVoice(t, { speechEnabled: enabled });
    await view.voice.preparePlayback();
    view.contexts[0].nextResume = resume.promise;
    const pending = view.speak("Obsolete answer", "speech-a");
    await flushVue();
    assert.equal(view.contexts[0].nextResume, null);
    if (ending === "cancel") await view.voice.cancel();
    else if (ending === "session change") view.sessionId.value = "session-b";
    else if (ending === "unmount") view.unmount();
    else { enabled.value = false; enabled.value = true; }

    resume.resolve();
    assert.deepEqual(await pending, { value: false });
    assert.equal(view.sockets.length, 0, "obsolete startup cannot open a connection or send speech");
    assert.equal(view.voice.error.value, "");
    if (ending !== "unmount") {
      assert.equal(await view.voice.speak("Current answer", "speech-b"), true);
      view.sockets[0].receive({ type: "speech.start", turnId: "speech-b", sampleRate: 22_050 });
      view.sockets[0].receive({ type: "speech.end", turnId: "speech-b" });
      assert.equal(view.voice.activeSpeechTurnId.value, "");
      assert.equal(view.voice.state.value, "idle", "a valid zero-audio replacement stream still completes");
    }
  });
}

test("voice pending speech connection cannot publish into a later session", async (t) => {
  const view = mountVoice(t, { autoReady: false, speechEnabled: true });
  const previous = view.speak("Previous answer", "speech-a");
  await flushVue();
  assert.equal(view.sockets.length, 1);
  view.sessionId.value = "session-b";
  const current = view.speak("Current answer", "speech-b");
  await flushVue();
  view.sockets[1].ready();
  assert.deepEqual(await current, { value: true });
  assert.deepEqual(await previous, { value: false });
  assert.deepEqual(controls(view.sockets[0]), []);
  assert.deepEqual(controls(view.sockets[1]).filter((message) => message.type === "speak.start").map((message) => message.turnId), ["speech-b"]);
  view.sockets[1].receive({ type: "speech.start", turnId: "speech-b", sampleRate: 22_050 });
  view.sockets[1].receive({ type: "speech.end", turnId: "speech-b" });
  assert.equal(view.voice.activeSpeechTurnId.value, "");
  assert.equal(view.voice.state.value, "idle");
});

for (const ending of ["cancel", "disabled speech output"]) {
  test(`voice pending speech connection remains retired after ${ending} and a late socket error`, async (t) => {
    const enabled = vue.ref(true);
    const view = mountVoice(t, { autoReady: false, speechEnabled: enabled });
    const previous = view.speak("Previous answer", "speech-a");
    await flushVue();
    assert.equal(view.sockets.length, 1);
    const oldSocket = view.sockets[0];
    assert.equal(oldSocket.readyState, 0);
    assert.equal(view.voice.ready.value, false);
    if (ending === "cancel") await view.voice.cancel();
    else enabled.value = false;
    oldSocket.dispatchEvent(new Event("error"));
    assert.deepEqual(await previous, { value: false });
    assert.equal(view.voice.state.value, "idle", "the cancelled connection must not restore an error state");
    assert.equal(view.voice.error.value, "");

    enabled.value = true;
    const current = view.speak("Current answer", "speech-b");
    await flushVue();
    assert.equal(view.sockets.length, 2, "B must not reuse A's retired connection promise");
    view.sockets[1].ready();
    assert.deepEqual(await current, { value: true });
    oldSocket.receive({ type: "voice.ready" });
    oldSocket.dispatchEvent(new Event("error"));
    await flushVue();
    assert.equal(view.voice.activeSpeechTurnId.value, "speech-b");
    assert.equal(view.voice.state.value, "thinking");
    assert.equal(view.voice.ready.value, true);
    assert.equal(view.voice.error.value, "");
    assert.equal(view.sockets[1].readyState, 1);
    assert.deepEqual(controls(oldSocket), []);
    assert.deepEqual(controls(view.sockets[1]).map((message) => message.turnId), ["speech-b"]);
    view.sockets[1].receive({ type: "speech.start", turnId: "speech-b", sampleRate: 22_050 });
    view.sockets[1].receive({ type: "speech.end", turnId: "speech-b" });
    assert.equal(view.voice.state.value, "idle");
    assert.equal(view.voice.activeSpeechTurnId.value, "");
  });
}

test("starting push-to-talk loads voices before recording and keeps the selected speaker for each reply", async t => {
  const view = mountVoice(t, { colleague: true, callMode: null });
  await view.colleague.toggleReadAloud();
  await view.colleague.toggleLive();
  assert.equal(view.sockets.length, 1, "Start voice confirms the service even while the microphone stays off");
  assert.equal(view.media.length, 0);
  const socket = view.sockets[0];
  socket.receive({ type: "voice.ready", voices: [{ id: "emma", label: "Emma" }, { id: "michael", label: "Michael" }], defaultVoice: "emma" });
  assert.equal(view.voice.selectedVoice.value, "emma");
  view.voice.selectedVoice.value = "michael";
  await view.voice.speak("This uses Michael.", "male-reply");
  const start = controls(socket).find(message => message.type === "speak.start");
  assert.equal(start.voiceId, "michael");
  view.voice.selectedVoice.value = "emma";
  assert.equal(start.voiceId, "michael", "the next selection cannot rewrite an active request");
});

test("saved voice updates reach the live conversation and unavailable choices never overwrite preferences", async t => {
  const view = mountVoice(t, { colleague: true, callMode: null });
  await view.colleague.toggleReadAloud();
  view.colleagueProps.defaults.voiceId = "kitten_bella";
  await vue.nextTick();
  assert.equal(view.voice.selectedVoice.value, "kitten_bella");
  await view.colleague.toggleLive();
  const socket = view.sockets[0];
  const voices = [{ id: "kitten_bella", label: "Bella" }, { id: "kitten_jasper", label: "Jasper" }];
  socket.receive({ type: "voice.ready", voices, defaultVoice: "kitten_bella" });
  await vue.nextTick();
  view.colleagueProps.defaults.voiceId = "kitten_jasper";
  await vue.nextTick();
  await view.voice.speak("Saved choice.", "saved-voice");
  assert.equal(controls(socket).find(message => message.type === "speak.start").voiceId, "kitten_jasper");
  socket.receive({ type: "voice.ready", voices: voices.slice(0, 1), defaultVoice: "kitten_bella" });
  await vue.nextTick();
  assert.equal(view.voice.selectedVoice.value, "");
  assert.equal(view.colleagueProps.defaults.voiceId, "kitten_jasper");
  socket.receive({ type: "voice.ready", voices, defaultVoice: "kitten_bella" });
  await vue.nextTick();
  assert.equal(view.voice.selectedVoice.value, "kitten_jasper", "reinstalled voices restore the saved choice");
  assert.equal(view.media.length, 0);
});

test("push-to-talk keeps one conversation open across turns and preserves sound off", async (t) => {
  const view = mountVoice(t, { colleague: true, callMode: null });
  const call = view.colleague;
  const deliveries = [];
  view.colleagueProps.submit = async (...args) => deliveries.push(args);
  assert.equal(call.callMode.value, "push-to-talk");
  await call.toggleLive();
  assert.equal(call.callConnection.value, "Voice active");
  assert.equal(call.callStatus.value, "Hold to speak");
  assert.equal(view.media.length, 0, "the mic stays closed between push-to-talk turns");
  assert.equal(call.readAloud.value, false, "mic startup preserves the default sound-off preference");
  for (const text of ["Inspect this project.", "Now explain the change."]) {
    const press = call.startPushToTalk();
    await flushVue();
    assert.equal(call.callConnection.value, "Voice active", "opening a mic for the next turn does not restart the conversation");
    view.media.at(-1).resolve(); await press;
    assert.equal(call.callStatus.value, "Listening to you");
    assert.equal(call.readAloud.value, false, "holding the mic preserves the sound setting");
    const socket = view.sockets.at(-1);
    const turnId = view.voice.activeListenTurnId.value;
    socket.receive({ type: "transcript.partial", turnId, text, revision: 1 });
    await flushVue();
    assert.equal(deliveries.length, text.startsWith("Inspect") ? 0 : 1);
    await call.finishPushToTalk();
    assert.equal(view.media.at(-1).stops, 1);
    socket.receive({ type: "transcript.final", turnId, text });
    await flushVue();
    assert.equal(call.live.value, true);
    assert.equal(call.callStatus.value, "Hold to speak");
  }
  assert.deepEqual(deliveries.map(([text]) => text), ["Inspect this project.", "Now explain the change."]);
  assert.notEqual(deliveries[0][1].messageId, deliveries[1][1].messageId);
  view.colleagueProps.conversation.status = "working";
  await call.toggleLive();
  assert.equal(call.callConnection.value, "Voice off");
  assert.equal(call.readAloud.value, false);
  assert.equal(view.colleagueProps.conversation.status, "working", "End never cancels the model's work");
});

for (const text of ["Stop talking", "Please stop speaking.", "Stap talking", "Be quiet", "Do not stop talking", "Stop talking about DeepSeek and list my projects."]) {
  test(`push-to-talk handles ${JSON.stringify(text)} without confusing silence with a new request`, async (t) => {
    const silence = !text.startsWith("Do not") && !text.includes("DeepSeek");
    const view = mountVoice(t, { colleague: true, callMode: "push-to-talk" });
    await view.colleague.toggleReadAloud();
    const call = view.colleague;
    const deliveries = [];
    view.colleagueProps.submit = async (...args) => deliveries.push(args);
    await call.toggleLive();
    view.colleagueProps.conversation.status = "working";
    await view.speak("An answer in progress", "answer");
    const socket = view.sockets[0];
    socket.receive({ type: "speech.start", turnId: "answer" });
    socket.receive(new Int16Array([1, 2]).buffer);
    await flushVue();
    const press = call.startPushToTalk();
    await flushVue(); view.media[0].resolve(); await press;
    const turnId = view.voice.activeListenTurnId.value;
    socket.receive({ type: "transcript.partial", turnId, text, revision: 1 });
    await flushVue();
    if (silence) await until(() => view.sources[0].stopped, "the command stops playback while held");
    await call.finishPushToTalk();
    socket.receive({ type: "transcript.final", turnId, text });
    await flushVue();
    assert.deepEqual(deliveries.map(([message]) => message), silence ? [] : [text]);
    assert.equal(call.pendingTranscript.value, null);
    assert.equal(call.live.value, true);
    assert.equal(view.colleagueProps.conversation.status, "working");
    if (silence) {
      view.colleagueProps.conversation.streamingReply = { id: "late:progress", role: "assistant", status: "completed", text: "Let me check that." };
      await flushVue();
      assert.equal(controls(socket).filter(message => message.type === "speak.start").length, 1, "late progress cannot break silence");
      assert.equal(view.voice.captureState.value, "idle");
    }
  });
}

for (const action of ["release", "blur", "end"]) {
  test(`push-to-talk ${action} cancels pending permission without sending late words`, async (t) => {
    const view = mountVoice(t, { colleague: true, callMode: "push-to-talk" });
    const call = view.colleague;
    view.colleagueProps.submit = () => assert.fail("cancelled capture cannot send");
    await call.toggleLive();
    const press = call.startPushToTalk();
    await flushVue();
    if (action === "release") await call.finishPushToTalk();
    else if (action === "blur") { window.dispatchEvent(new Event("blur")); await flushVue(); }
    else await call.toggleLive();
    view.media[0].resolve(); await press;
    assert.equal(view.media[0].stops, 1);
    assert.equal(call.pushHolding.value, false);
    assert.equal(view.voice.captureState.value, "idle");
    assert.equal(call.live.value, action !== "end");
  });
}

test("switching conversation modes preserves history and refuses to discard unfinished words", async (t) => {
  const view = mountVoice(t, { colleague: true, callMode: "push-to-talk" });
  const call = view.colleague;
  view.colleagueProps.conversation.messages = [{ id: "earlier", role: "user", text: "Remember this." }];
  await call.toggleLive();
  const switching = call.changeCallMode("hands-free");
  await flushVue(); view.media[0].resolve(); await switching;
  assert.equal(view.voice.listening.value, true);
  assert.equal(call.callMode.value, "hands-free");
  assert.equal(controls(view.sockets[0]).find(message => message.type === "listen.start").continuous, true);
  await call.toggleMicrophoneMuted();
  assert.equal(call.callConnection.value, "Voice active");
  assert.equal(call.callStatus.value, "Microphone muted");
  assert.equal(call.callAudioLevel.value, 0);
  await call.toggleMicrophoneMuted();
  const turnId = view.voice.activeListenTurnId.value;
  view.sockets[0].receive({ type: "transcript.partial", turnId, text: "Please keep", revision: 1 });
  await flushVue();
  await call.changeCallMode("push-to-talk");
  assert.equal(call.callMode.value, "hands-free");
  view.voice.partialTranscript.value = "";
  await call.changeCallMode("push-to-talk");
  assert.equal(call.callMode.value, "push-to-talk");
  assert.equal(view.media[0].stops, 1);
  assert.equal(call.live.value, true);
  assert.equal(view.colleagueProps.conversation.messages[0].text, "Remember this.");
  assert.equal(view.colleagueProps.conversation.conversationId, "colleague");
});

test("voice captions follow recognized words, progress and the final answer from the same conversation", async (t) => {
  const view = mountVoice(t, { colleague: true, callMode: "push-to-talk" });
  const conversation = view.colleagueProps.conversation;
  conversation.messages = [{ id: "old-user", role: "user", text: "Earlier question." }, { id: "old-answer", role: "assistant", text: "Earlier answer." }];
  await flushVue();
  assert.equal(view.colleague.voiceWords.value, "Earlier question.");
  assert.equal(view.colleague.voiceAnswer.value, "Earlier answer.");
  view.colleagueProps.submit = async (text, options) => {
    conversation.messages = [...conversation.messages, { id: options.messageId, role: "user", text }];
  };
  await view.colleague.toggleLive();
  const press = view.colleague.startPushToTalk();
  await flushVue(); view.media[0].resolve(); await press;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId, text: "Check my", revision: 1 });
  await flushVue();
  assert.equal(view.colleague.voiceWords.value, "Check my");
  socket.receive({ type: "transcript.partial", turnId, text: "Check my projects", revision: 2 });
  await flushVue();
  assert.equal(view.colleague.voiceWords.value, "Check my projects");
  await view.colleague.finishPushToTalk();
  socket.receive({ type: "transcript.final", turnId, text: "Check my projects." });
  await flushVue();
  assert.equal(view.colleague.voiceWords.value, "Check my projects.");
  conversation.streamingReply = { id: "progress", role: "assistant", text: "Let me check your projects." };
  await flushVue();
  assert.equal(view.colleague.voiceAnswer.value, "Let me check your projects.");
  conversation.streamingReply = { id: "answer", role: "assistant", text: "You have" };
  await flushVue();
  assert.equal(view.colleague.voiceAnswer.value, "You have");
  conversation.messages = [...conversation.messages, { id: "answer", role: "assistant", text: "You have two projects." }];
  conversation.streamingReply = null;
  await flushVue();
  assert.equal(view.colleague.voiceAnswer.value, "You have two projects.");
  assert.equal(view.colleague.voiceWords.value, "Check my projects.");
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 0, "captions do not require sound");
});

test("hands-free startup opens capture without Helper routing or speaker startup", async (t) => {
  const view = mountVoice(t, { colleague: true });
  view.colleagueProps.check = () => assert.fail("live voice must not check Helper routing");
  view.colleagueProps.classify = () => assert.fail("live voice must not classify with a Helper");
  const starting = view.colleague.toggleLive();
  await flushVue();
  assert.equal(view.contexts.length, 0, "sound-off microphone startup allocates no playback context");
  assert.equal(view.media.length, 1);
  view.media[0].resolve(); await starting;
  assert.equal(view.colleague.starting.value, false);
  assert.equal(view.colleague.live.value, true);
  assert.equal(view.voice.listening.value, true);
  assert.equal(view.colleague.readAloud.value, false);
  assert.match(view.colleague.status.value, /Live conversation.*Listening/);
});

test("blocked speaker startup leaves requested sound on and capture usable", async (t) => {
  const view = mountVoice(t, { colleague: true });
  await view.voice.preparePlayback();
  view.contexts[0].nextResume = Promise.reject(new Error("Playback is unavailable."));
  await view.colleague.toggleReadAloud();
  assert.equal(view.voice.playbackBlocked.value, true);
  assert.equal(view.colleague.readAloud.value, true);
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  assert.equal(view.voice.listening.value, true);
  assert.equal(view.colleague.live.value, true);
  assert.equal(view.colleague.error.value, "");
  assert.equal(view.colleague.readAloud.value, true);
  await view.colleague.enableSound();
  assert.equal(view.voice.playbackBlocked.value, false);
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "readAloud"), [["readAloud", true]], "recovery is not another preference change");
});

for (const action of ["cancel", "mute", "pagehide", "unmount"]) {
  test(`late connection setup cannot open the microphone after ${action}`, async (t) => {
    const view = mountVoice(t, { colleague: true, autoReady: false });
    const starting = view.colleague.toggleLive();
    await flushVue();
    if (action === "cancel") await view.colleague.toggleLive();
    else if (action === "mute") await view.colleague.toggleMicrophoneMuted();
    else if (action === "pagehide") window.dispatchEvent(new Event("pagehide"));
    else view.unmount();
    view.sockets[0].ready();
    await starting;
    assert.equal(view.media.length, 0);
    assert.equal(view.colleague.live.value, false);
    assert.equal(view.colleague.readAloud.value, false);
    assert.equal(view.colleague.error.value, "");
  });
}

test("cancelling microphone startup preserves speech and a late speaker failure cannot affect a retry", async (t) => {
  const view = mountVoice(t, { colleague: true, autoReady: false });
  const enabling = view.colleague.toggleReadAloud(); await enabling;
  const speaking = view.speak("Keep speaking this answer", "answer");
  await flushVue(); view.sockets[0].ready(); await speaking;
  view.sockets[0].receive({ type: "speech.start", turnId: "answer" });
  view.sockets[0].receive(new Int16Array(22050).buffer);
  await flushVue();
  const playback = Promise.withResolvers();
  t.after(() => playback.resolve());
  const prepare = view.voice.preparePlayback;
  view.voice.preparePlayback = () => playback.promise;
  const first = view.colleague.toggleLive();
  await view.colleague.toggleLive();
  assert.equal(view.sources[0].stopped, false);
  view.voice.preparePlayback = prepare;
  const second = view.colleague.toggleLive();
  await flushVue(); view.media.at(-1).resolve(); await second;
  playback.reject(new Error("Old playback failure"));
  await first; await flushVue();
  assert.equal(view.colleague.live.value, true);
  assert.equal(view.voice.listening.value, true);
  assert.equal(view.colleague.error.value, "");
});

test("a cancelled live microphone permission cannot end a newer live attempt", async (t) => {
  const view = mountVoice(t, { colleague: true });
  const first = view.colleague.toggleLive();
  await flushVue();
  await view.colleague.toggleLive();
  const second = view.colleague.toggleLive();
  await flushVue(); view.media[1].resolve(); await second;
  view.media[0].resolve(); await first;
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.colleague.live.value, true);
  assert.equal(view.voice.listening.value, true);
});

test("Colleague finishes a short tool acknowledgement while work continues, then speaks the answer once", async (t) => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  const conversation = view.colleagueProps.conversation;
  conversation.status = "working";
  const progress = { id: "request:progress", streamId: "checking", role: "assistant", status: "completed", text: "Let me check your projects." };
  conversation.streamingReply = progress;
  await flushVue();
  const socket = view.sockets[0];
  const first = controls(socket).find(control => control.type === "speak.start");
  assert.equal(first.text, progress.text, "a complete short sentence needs no later reply token to start speech");
  assert.equal(controls(socket).filter(control => control.type === "speak.end").length, 1);
  socket.receive({ type: "speech.start", turnId: first.turnId });
  socket.receive({ type: "speech.segment.start", turnId: first.turnId, segmentIndex: 0 });
  socket.receive(new Int16Array(22050).buffer);
  socket.receive({ type: "speech.chunk.end", turnId: first.turnId });
  socket.receive({ type: "speech.end", turnId: first.turnId });
  await flushVue();
  view.sources[0].finish();
  await flushVue();
  assert.equal(view.voice.activeSpeechTurnId.value, "");
  assert.equal(conversation.status, "working");
  conversation.streamingReply = { ...progress };
  await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1, "polling the same acknowledgement cannot replay it");
  conversation.streamingReply = { id: "request:assistant", streamId: "answer", role: "assistant", status: "inProgress", text: "One project is open. " };
  await flushVue();
  conversation.messages = [{ id: "request:assistant", role: "assistant", text: "One project is open." }];
  conversation.streamingReply = null;
  conversation.status = "ready";
  await flushVue();
  assert.deepEqual(controls(socket).filter(control => control.type === "speak.start").map(control => control.text), [progress.text, "One project is open."]);
});

test("Stop speaking suppresses a later tool acknowledgement without stopping work", async (t) => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  view.colleague.stopSpeech();
  view.colleagueProps.conversation.status = "working";
  view.colleagueProps.conversation.streamingReply = { id: "request:progress", status: "completed", role: "assistant", text: "Let me check that." };
  await flushVue();
  assert.equal(view.sockets.length, 0);
  assert.equal(view.colleagueProps.conversation.status, "working");
});

test("Colleague speaks a partial reply and prefetches the next phrase without replaying its final answer", async (t) => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  view.colleagueProps.conversation.streamingReply = { id: "reply", streamId: "step", role: "assistant", text: "First sentence. More is coming" };
  await flushVue();
  const socket = view.sockets[0];
  const start = controls(socket).find(control => control.type === "speak.start");
  assert.equal(start.text, "First sentence.");
  assert.equal(start.stream, true);
  assert.equal(view.colleagueProps.conversation.messages.length, 0);
  socket.receive({ type: "speech.start", turnId: start.turnId });
  socket.receive({ type: "speech.segment.start", turnId: start.turnId, segmentIndex: 0 });
  socket.receive(new Int16Array(22050).buffer);
  socket.receive({ type: "speech.chunk.end", turnId: start.turnId });
  await flushVue();
  view.colleagueProps.conversation.streamingReply.text += " next. ";
  await flushVue();
  assert.deepEqual(controls(socket).filter(control => control.type === "speak.append").map(control => control.text), ["More is coming next."]);
  assert.equal(view.sources[0].stopped, false, "next synthesis overlaps current playback");
  view.colleagueProps.conversation.messages = [{ id: "reply", role: "assistant", text: "First sentence. More is coming next." }];
  view.colleagueProps.conversation.streamingReply = null;
  await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1);
  assert.equal(controls(socket).filter(control => control.type === "speak.append").length, 1);
  assert.equal(controls(socket).filter(control => control.type === "speak.end").length, 1);
  assert.equal(view.sources[0].stopped, false, "trimming the final reply's trailing space must not cancel playback");
});

test("microphone mute pauses PCM without ending the utterance or creating a review", async (t) => {
  const view = mountVoice(t, { colleague: true });
    await view.colleague.toggleReadAloud();
  const deliveries = [];
  view.colleagueProps.submit = async (...args) => deliveries.push(args);
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  await view.speak("I can keep speaking while you mute your microphone", "answer");
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "speech.start", turnId: "answer" });
  socket.receive(new Int16Array([1, 2]).buffer);
  socket.receive({ type: "transcript.partial", turnId, text: "I meant A", revision: 1 });
  await flushVue();
  const before = controls(socket).length;
  view.worklets[0].emit(new Float32Array([0.2, -0.2]));
  const frames = socket.sent.filter(frame => typeof frame !== "string").length;
  await view.colleague.toggleMicrophoneMuted();
  view.worklets[0].emit(new Float32Array([0.4, -0.4]));
  socket.receive({ type: "transcript.endpoint", turnId, text: "I meant A", revision: 1 });
  await flushVue();
  assert.equal(view.colleague.microphoneMuted.value, true);
  assert.equal(view.media[0].track.enabled, false);
  assert.equal(view.worklets[0].muted, true);
  assert.equal(view.media[0].stops, 0);
  assert.equal(view.voice.activeListenTurnId.value, turnId);
  assert.equal(view.voice.activeSpeechTurnId.value, "answer");
  assert.equal(view.sources[0].stopped, false);
  assert.equal(controls(socket).length, before, "mute sends neither cancel nor commit");
  assert.equal(socket.sent.filter(frame => typeof frame !== "string").length, frames, "muted PCM never reaches the socket");
  assert.equal(view.voice.inputLevel.value, 0);
  assert.equal(deliveries.length, 0);
  assert.equal(view.colleague.pendingTranscript.value, null);
  assert.equal(view.colleague.heldReview.value, false);
  assert.equal(view.voice.partialTranscript.value, "I meant A");
  await view.colleague.toggleMicrophoneMuted();
  assert.equal(view.media[0].track.enabled, true);
  assert.equal(view.worklets[0].muted, false);
  assert.equal(view.media.length, 1, "unmute reuses the existing microphone");
  assert.equal(deliveries.length, 0, "unmute never submits a partial instruction");
  view.worklets[0].emit(new Float32Array([0.3, -0.3]));
  assert.equal(socket.sent.filter(frame => typeof frame !== "string").length, frames + 1);
  socket.receive({ type: "transcript.partial", turnId, text: "I meant A with sugar", revision: 2 });
  socket.receive({ type: "transcript.endpoint", turnId, text: "I meant A with sugar", revision: 2 });
  await flushVue();
  socket.receive({ type: "transcript.final", turnId, text: "I meant A with sugar", revision: 2, continuous: true });
  await flushVue();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0][0], "I meant A with sugar");
});

test("muting during microphone permission starts muted and unmount still releases capture", async (t) => {
  const view = mountVoice(t, { colleague: true });
  const starting = view.colleague.toggleLive();
  await flushVue();
  await view.colleague.toggleMicrophoneMuted();
  view.media[0].resolve();
  await starting;
  assert.equal(view.media[0].track.enabled, false);
  assert.equal(view.colleague.pendingTranscript.value, null);
  view.worklets[0].emit(new Float32Array([0.7]));
  assert.equal(view.sockets[0].sent.some(frame => typeof frame !== "string"), false);
  view.unmount();
  await flushVue();
  assert.equal(view.media[0].stops, 1);
});

test("mute does not lose a previously committed question or reuse its next message identity", async (t) => {
  const view = mountVoice(t, { colleague: true });
  const deliveries = [];
  view.colleagueProps.submit = async (...args) => deliveries.push(args);
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.endpoint", turnId, text: "What about sugar?", revision: 1 });
  await flushVue();
  await view.colleague.toggleMicrophoneMuted();
  socket.receive({ type: "transcript.final", turnId, text: "What about sugar?", revision: 1, continuous: true });
  socket.receive({ type: "transcript.reset", turnId, revision: 2 });
  await flushVue();
  assert.equal(deliveries.length, 1);
  const previousId = deliveries[0][1].messageId;
  await view.colleague.toggleMicrophoneMuted();
  socket.receive({ type: "transcript.partial", turnId, text: "What about honey?", revision: 3 });
  await flushVue();
  assert.notEqual(view.emitted.filter(([name]) => name === "transcript").at(-1)[1].id, previousId);
});

test("live questions commit immediately without a Helper and stale revisions never submit", async (t) => {
  const view = mountVoice(t, { colleague: true });
  const deliveries = [];
  view.colleagueProps.classify = () => assert.fail("no Helper round trip before the answer");
  view.colleagueProps.submit = async (...args) => deliveries.push(args);
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  assert.equal(controls(socket).find(control => control.type === "listen.start").continuous, true);
  socket.receive({ type: "transcript.partial", turnId, text: "I meant A", revision: 1 });
  socket.receive({ type: "transcript.endpoint", turnId, text: "I meant A", revision: 1 });
  await flushVue();
  assert.deepEqual(controls(socket).filter(control => control.type === "listen.commit"), [{ type: "listen.commit", turnId, revision: 1 }]);
  assert.equal(deliveries.length, 0, "local endpoint alone never authorizes a request");
  socket.receive({ type: "transcript.stale", turnId, revision: 1 });
  socket.receive({ type: "transcript.partial", turnId, text: "I meant A with sugar", revision: 2 });
  socket.receive({ type: "transcript.endpoint", turnId, text: "I meant A with sugar", revision: 2 });
  await flushVue();
  socket.receive({ type: "transcript.final", turnId, text: "obsolete", revision: 1, continuous: true });
  await flushVue();
  assert.equal(deliveries.length, 0);
  const completed = { type: "transcript.final", turnId, text: "I meant A with sugar", revision: 2, continuous: true };
  socket.receive(completed);
  socket.receive({ type: "transcript.reset", turnId, revision: 3 });
  await flushVue();
  socket.receive(completed);
  await flushVue();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0][0], "I meant A with sugar");
  assert.equal(view.media[0].stops, 0);
  assert.equal(view.voice.listening.value, true);
});

for (const text of ["Yes", "No", "With sugar", "What is it for?", "Do not stop talking", "What does stop talking mean?"]) {
  test(`live speech sends a normal request for ${JSON.stringify(text)}`, async (t) => {
    const view = mountVoice(t, { colleague: true });
    const delivered = [];
    view.colleagueProps.submit = async (...args) => delivered.push(args);
    const starting = view.colleague.toggleLive();
    await flushVue(); view.media[0].resolve(); await starting;
    const socket = view.sockets[0];
    const turnId = view.voice.activeListenTurnId.value;
    socket.receive({ type: "transcript.endpoint", turnId, text, revision: 1 });
    await flushVue();
    assert.ok(controls(socket).some(control => control.type === "listen.commit"));
    socket.receive({ type: "transcript.final", turnId, text, revision: 1, continuous: true });
    await flushVue();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0][0], text);
  });
}

test("local hesitation waits for more words, while noise, mm-hmm and exact speech echoes leave playback alone", async (t) => {
  const view = mountVoice(t, { colleague: true });
    await view.colleague.toggleReadAloud();
  view.colleagueProps.submit = () => assert.fail("no user request was accepted");
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  view.colleagueProps.conversation.messages = [{ id: "answer", role: "assistant", text: "Here is an explanation of tea." }];
  await flushVue();
  const speech = controls(socket).find(control => control.type === "speak.start");
  socket.receive({ type: "speech.start", turnId: speech.turnId });
  socket.receive(new Int16Array([1, 2]).buffer);
  socket.receive({ type: "transcript.endpoint", turnId, text: "I was thinking um", revision: 1 });
  await flushVue();
  assert.equal(controls(socket).some(control => control.type === "listen.commit" || control.type === "listen.discard"), false);
  for (const [index, text] of ["[cough]", "Mm-hmm", "...", "Here is an explanation of tea"].entries()) {
    socket.receive({ type: "transcript.endpoint", turnId, text, revision: index + 2 });
    await flushVue();
  }
  assert.equal(controls(socket).filter(control => control.type === "listen.discard").length, 4);
  assert.equal(view.sources[0].stopped, false);
  assert.equal(view.voice.listening.value, true);
});

test("a dropped microphone connection preserves partial words for review without executing them", async (t) => {
  const view = mountVoice(t, { colleague: true });
  let sends = 0;
  view.colleagueProps.submit = async () => { sends += 1; };
  const starting = view.colleague.talk();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  socket.receive({ type: "transcript.partial", turnId: view.voice.activeListenTurnId.value, text: "Move the project to" });
  await flushVue();
  socket.close();
  await flushVue();
  assert.equal(sends, 0);
  assert.equal(view.colleague.pendingTranscript.value.text, "Move the project to");
  assert.equal(view.colleague.heldReview.value, false, "ordinary recordings stay in chat instead of opening the held-avatar overlay");
  assert.match(view.colleague.error.value, /incomplete/);
});

test("a stale discard keeps the live utterance identity and its original destination", async (t) => {
  const view = mountVoice(t, { colleague: true });
  const delivered = [];
  view.colleagueProps.submit = async (...args) => delivered.push(args);
  const originalFocus = { ...view.colleagueProps.focus };
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId, text: "[cough]", revision: 1 });
  await flushVue();
  const preview = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
  view.colleagueProps.focus = { projectSlug: "another-project", sessionId: "another-session" };
  socket.receive({ type: "transcript.endpoint", turnId, text: "[cough]", revision: 1 });
  await flushVue();
  assert.ok(controls(socket).some(control => control.type === "listen.discard"));
  socket.receive({ type: "transcript.stale", turnId, revision: 1 });
  socket.receive({ type: "transcript.partial", turnId, text: "Change the title", revision: 2 });
  await flushVue();
  assert.equal(view.emitted.filter(([name]) => name === "transcript").at(-1)[1].id, preview.id);
  socket.receive({ type: "transcript.endpoint", turnId, text: "Change the title", revision: 2 });
  await flushVue();
  socket.receive({ type: "transcript.final", turnId, text: "Change the title", revision: 2, continuous: true });
  socket.receive({ type: "transcript.reset", turnId, revision: 3 });
  await flushVue();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0][1].messageId, preview.id);
  assert.deepEqual(delivered[0][1].focus, originalFocus);
  socket.receive({ type: "transcript.partial", turnId, text: "Next question", revision: 4 });
  await flushVue();
  assert.notEqual(view.emitted.filter(([name]) => name === "transcript").at(-1)[1].id, preview.id);
});

for (const command of ["Stop talking", "Stap talking", "Wait, let me explain", "Please let me finish"]) {
test(`live partial words retain their chat identity and ${JSON.stringify(command)} discards only voice`, async (t) => {
  const view = mountVoice(t, { colleague: true });
    await view.colleague.toggleReadAloud();
  const delivered = [];
  view.colleagueProps.submit = async (...args) => delivered.push(args);
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId, text: "What about sugar", revision: 1 });
  await flushVue();
  const preview = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
  assert.equal(preview.text, "What about sugar");
  socket.receive({ type: "transcript.endpoint", turnId, text: preview.text, revision: 1 });
  await flushVue();
  socket.receive({ type: "transcript.final", turnId, text: preview.text, revision: 1, continuous: true });
  socket.receive({ type: "transcript.reset", turnId, revision: 2 });
  await flushVue();
  assert.equal(delivered[0][1].messageId, preview.id);
  await view.speak("An answer in progress", "answer");
  socket.receive({ type: "speech.start", turnId: "answer" });
  socket.receive(new Int16Array([1, 2]).buffer);
  await flushVue();
  socket.receive({ type: "transcript.partial", turnId, text: command, revision: 3 });
  await until(() => view.sources[0].stopped, "the silence command never stopped playback");
  assert.equal(view.voice.listening.value, true);
  socket.receive({ type: "transcript.endpoint", turnId, text: command, revision: 3 });
  await flushVue();
  assert.equal(delivered.length, 1, "silence commands do not reach the work agent");
  assert.ok(controls(socket).some(control => control.type === "listen.discard" && control.revision === 3));
});
}

test("reconnection opens only the transport and never replays speech or reopens the microphone", async (t) => {
  const view = mountVoice(t, { colleague: true });
    await view.colleague.toggleReadAloud();
  const starting = view.colleague.talk();
  await flushVue(); view.media[0].resolve(); await starting;
  await view.speak("Already heard answer", "old-answer");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  view.sockets[0].close();
  await flushVue();
  assert.equal(view.voice.reconnecting.value, true);
  // The first recovery waits 750 ms plus up to 250 ms of jitter.
  t.mock.timers.tick(1_000);
  await flushVue();
  assert.equal(view.sockets.length, 2);
  assert.equal(view.voice.ready.value, true);
  assert.equal(view.voice.reconnecting.value, false);
  assert.equal(view.media.length, 1);
  assert.deepEqual(controls(view.sockets[1]), []);
  assert.equal(view.voice.activeSpeechTurnId.value, "");
});

test("a playback-only disconnect keeps the answer in chat without claiming a recording was lost", async (t) => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  await view.speak("An answer still in chat", "answer");
  const socket = view.sockets[0];
  socket.receive({ type: "speech.start", turnId: "answer" });
  socket.receive(new Int16Array(22050).buffer);
  await flushVue();
  socket.close();
  await flushVue();
  assert.match(view.voice.error.value, /The answer remains in chat/);
  assert.doesNotMatch(view.voice.error.value, /recording/);
  assert.equal(view.sources[0].stopped, true);
  assert.equal(view.colleague.pendingTranscript.value, null);
  assert.equal(view.media.length, 0);
  assert.equal(view.voice.reconnecting.value, true);
});

test("phrase steering retains current audio and rejects late audio from later prefetched phrases", async (t) => {
  const view = mountVoice(t, { speechEnabled: true });
  await view.speak("First. Second.", "answer");
  const socket = view.sockets[0];
  socket.receive({ type: "speech.start", turnId: "answer" });
  socket.receive({ type: "speech.segment.start", turnId: "answer", segmentIndex: 0 });
  socket.receive(new Int16Array(22050).buffer);
  socket.receive({ type: "speech.segment.start", turnId: "answer", segmentIndex: 1 });
  socket.receive(new Int16Array(22050).buffer);
  await flushVue();
  view.voice.finishCurrentPhrase();
  assert.equal(view.sources[0].stopped, false);
  assert.equal(view.sources[1].stopped, true);
  socket.receive(new Int16Array(22050).buffer);
  await flushVue();
  assert.equal(view.sources.length, 2, "late frames beyond the phrase boundary are dropped");
  socket.receive({ type: "speech.end", turnId: "answer" });
  view.sources[0].finish();
  assert.equal(view.voice.activeSpeechTurnId.value, "");
});

test("page suspension releases the microphone and retains unfinished words for review", async (t) => {
  const view = mountVoice(t, { colleague: true });
  const starting = view.colleague.talk();
  await flushVue(); view.media[0].resolve(); await starting;
  const turnId = view.voice.activeListenTurnId.value;
  view.sockets[0].receive({ type: "transcript.partial", turnId, text: "Move the" });
  await flushVue();
  window.dispatchEvent(new Event("pagehide"));
  await flushVue();
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.voice.listening.value, false);
  assert.equal(view.voice.reconnecting.value, false);
  assert.equal(view.colleague.pendingTranscript.value.text, "Move the");
  assert.equal(view.colleague.pendingTranscript.value.reviewBeforeSend, true);
});

test("a healthy socket cannot leave stalled synthesis preparing forever", async (t) => {
  let now = 1000;
  let heartbeat;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", (callback) => { heartbeat = callback; return 0; });
  const view = mountVoice(t, { speechEnabled: true });
  await view.speak("An answer that never produces audio", "stalled");
  const socket = view.sockets[0];
  socket.receive({ type: "speech.start", turnId: "stalled" });
  assert.equal(view.voice.speaking.value, false);
  for (let step = 0; step < 6; step += 1) {
    now += 4000;
    socket.receive({ type: "pong" });
    heartbeat();
  }
  await flushVue();
  assert.match(view.voice.error.value, /Speech generation stalled/);
  assert.equal(socket.readyState, 3);
  assert.equal(view.voice.activeSpeechTurnId.value, "");
});


test("closing a voice target awaits disposal of a late microphone permission grant", async t => {
  const view = mountVoice(t);
  const starting = view.start();
  await flushVue();
  let closed = false;
  const closing = view.voice.close().then(() => { closed = true; });
  await flushVue();
  assert.equal(closed, false);
  view.media[0].resolve();
  await starting;
  await closing;
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.voice.listening.value, false);
  assert.equal(closed, true);
});

test("the first hold starts its connection automatically and release sends one message", async t => {
  const view = mountVoice(t, { colleague: true, callMode: null });
  const deliveries = [];
  view.colleagueProps.submit = async (...args) => deliveries.push(args);
  const press = view.colleague.startPushToTalk();
  await flushVue();
  assert.equal(view.colleague.live.value, true);
  assert.equal(view.media.length, 1);
  view.media[0].resolve(); await press;
  const turnId = view.voice.activeListenTurnId.value;
  await view.colleague.finishPushToTalk();
  view.sockets[0].receive({ type: "transcript.final", turnId, text: "First held request." });
  await flushVue();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0][0], "First held request.");
  assert.equal(view.media[0].stops, 1);
});

test("releasing the first hold during connection never opens a late microphone", async t => {
  const view = mountVoice(t, { colleague: true, callMode: null, autoReady: false });
  const press = view.colleague.startPushToTalk(); await flushVue();
  assert.equal(view.sockets.length, 1);
  await view.colleague.finishPushToTalk();
  view.sockets[0].ready(); await press; await flushVue();
  assert.equal(view.media.length, 0);
  assert.equal(view.colleague.pushHolding.value, false);
  assert.equal(view.colleague.live.value, false);
});

test("a hold takes over hands-free and retains its current words until release", async t => {
  const view = mountVoice(t, { colleague: true, callMode: null });
  const deliveries = [];
  view.colleagueProps.submit = async (...args) => deliveries.push(args);
  const tapped = view.colleague.toggleHandsFree(); await flushVue();
  view.media[0].resolve(); await tapped;
  const socket = view.sockets[0]; const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId, text: "Keep these words", revision: 1 });
  await flushVue();
  await view.colleague.startPushToTalk();
  assert.equal(view.media[0].track.enabled, true);
  assert.equal(view.media.length, 1);
  assert.equal(view.voice.activeListenTurnId.value, turnId);
  socket.receive({ type: "transcript.endpoint", turnId, text: "Keep these words", revision: 1 });
  await flushVue();
  assert.equal(controls(socket).some(control => control.type === "listen.commit"), false);
  await view.colleague.finishPushToTalk();
  socket.receive({ type: "transcript.final", turnId, text: "Keep these words and the rest." });
  await flushVue();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0][0], "Keep these words and the rest.");
});

test("Pause flushes the last audio and sends the complete utterance once before any resume", async t => {
  const view = mountVoice(t, { colleague: true, callMode: null });
  const deliveries = [];
  view.colleagueProps.submit = async (...args) => deliveries.push(args);
  const starting = view.colleague.toggleHandsFree(); await flushVue();
  view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId, text: "I am doing O", revision: 1 });
  await flushVue();
  view.colleagueProps.focus = { projectSlug: "other", sessionId: "session-b" };
  view.worklets[0].holdFlush = true;
  const framesBefore = socket.sent.filter(frame => typeof frame !== "string").length;
  const pausing = view.colleague.toggleHandsFree(); await flushVue();
  assert.equal(view.voice.captureState.value, "transcribing");
  assert.equal(controls(socket).some(control => control.type === "listen.stop"), false, "finalization waits for the audio tail");
  socket.receive({ type: "transcript.endpoint", turnId, text: "I am doing O", revision: 1 });
  await flushVue();
  assert.equal(controls(socket).some(control => control.type === "listen.commit"), false, "an endpoint cannot race the explicit Pause boundary");
  view.worklets[0].finishFlush(new Float32Array([.4, -.4]));
  await pausing;
  assert.equal(socket.sent.filter(frame => typeof frame !== "string").length, framesBefore + 1, "the buffered last sound reaches recognition before muting");
  assert.deepEqual(controls(socket).filter(control => control.type === "listen.stop"), [{ type: "listen.stop", turnId }]);
  assert.equal(view.colleague.microphoneMuted.value, true);
  assert.equal(view.media[0].stops, 1);
  socket.receive({ type: "transcript.final", turnId, text: "I am doing OK" });
  await flushVue();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0][0], "I am doing OK");
  assert.equal(deliveries[0][1].focus.projectSlug, "example");
  assert.equal(view.colleague.pendingTranscript.value, null);
  assert.equal(view.media.length, 1, "Pause never restarts capture after admission");
  socket.receive({ type: "transcript.final", turnId, text: "I am doing OK" });
  const resuming = view.colleague.toggleHandsFree(); await flushVue();
  view.media[1].resolve(); await resuming;
  socket.receive({ type: "transcript.partial", turnId, text: "K", revision: 2 });
  await flushVue();
  assert.equal(view.voice.partialTranscript.value, "", "late words from the finished recording cannot leak into the next one");
  assert.equal(deliveries.length, 1);
});

test("Pause with no new words is quiet and does not leave a review or false error", async t => {
  const view = mountVoice(t, { colleague: true, callMode: null });
  const deliveries = [];
  view.colleagueProps.submit = async (...args) => deliveries.push(args);
  const starting = view.colleague.toggleHandsFree(); await flushVue();
  view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  await view.colleague.toggleHandsFree();
  socket.receive({ type: "transcript.final", turnId, text: "" });
  await flushVue();
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.colleague.microphoneMuted.value, true);
  assert.equal(view.colleague.pendingTranscript.value, null);
  assert.equal(view.colleague.error.value, "");
  assert.equal(deliveries.length, 0);
});

test("canonical voice projection retains the original project identities and excludes activity", () => {
  const turns = [{
    turnId: "saved", user: { messageId: "request", text: "Question" },
    assistant: { messageId: "native-final", text: "Earlier answer." },
    commentary: [{ messageId: "progress", role: "commentary", text: "Checking." }],
    thinking: [{ messageId: "reasoning", role: "thinking", text: "Private reasoning." }]
  }, {
    turnId: "current", user: { text: "Follow up" }, pending: true,
    assistant: { messageId: "native-stream", text: "The answer is arriving.", status: "inProgress" }
  }];
  const original = structuredClone(turns);
  const state = projectConversationVoiceState({ turns, status: "working" });
  assert.deepEqual(state.messages.map(({ id, role }) => ({ id, role })), [
    { id: "request", role: "user" }, { id: "saved:assistant", role: "assistant" }, { id: "current:user", role: "user" }
  ]);
  assert.equal(state.streamingReply.id, "current:assistant");
  assert.equal(state.streamingReply.messageId, "native-stream", "The projection does not rewrite the native receipt.");
  assert.equal(state.status, "working");
  assert.deepEqual(turns, original);
});

test("canonical voice projection speaks temporary and saved native answer identities only once", async (t) => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  const user = { messageId: "request", role: "user", text: "Question" };
  const assistant = { messageId: "temporary-block", role: "assistant", text: "First sentence. More is coming", status: "inProgress" };
  const turn = { turnId: "canonical-turn", user, assistant, pending: true };
  Object.assign(view.colleagueProps.conversation, projectConversationVoiceState({ turns: [turn], status: "working" }));
  await flushVue();
  const socket = view.sockets[0];
  const start = controls(socket).find(control => control.type === "speak.start");
  assert.equal(start.text, "First sentence.");
  assert.equal(start.stream, true);
  assert.equal(view.colleagueProps.conversation.streamingReply.id, "canonical-turn:assistant");
  socket.receive({ type: "speech.start", turnId: start.turnId });
  socket.receive({ type: "speech.segment.start", turnId: start.turnId, segmentIndex: 0 });
  socket.receive(new Int16Array(22050).buffer);
  socket.receive({ type: "speech.chunk.end", turnId: start.turnId });
  await flushVue();
  assistant.text += " next. ";
  Object.assign(view.colleagueProps.conversation, projectConversationVoiceState({ turns: [turn], status: "working" }));
  await flushVue();
  assert.deepEqual(controls(socket).filter(control => control.type === "speak.append").map(control => control.text), ["More is coming next."]);
  assert.equal(view.sources[0].stopped, false, "next synthesis overlaps current playback");
  const final = { ...turn, pending: false, assistant: { messageId: "saved-native-uuid", text: "First sentence. More is coming next." } };
  Object.assign(view.colleagueProps.conversation, projectConversationVoiceState({ turns: [final], status: "ready" }));
  await flushVue();
  assert.equal(view.colleagueProps.conversation.messages.at(-1).id, "canonical-turn:assistant");
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1);
  assert.equal(controls(socket).filter(control => control.type === "speak.append").length, 1);
  assert.equal(controls(socket).filter(control => control.type === "speak.end").length, 1);
  assert.equal(view.sources[0].stopped, false, "trimming the final reply's trailing space must not cancel playback");
});

test("canonical voice projection suppresses autonomous partials and speaks the saved notification once", async (t) => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  const turn = { turnId: "notification", system: { messageId: "wake", origin: "application", text: "A watched update." }, pending: true,
    assistant: { messageId: "native-partial", role: "assistant", origin: "application", status: "inProgress", text: "The watched work is" } };
  Object.assign(view.colleagueProps.conversation, projectConversationVoiceState({ turns: [turn], status: "working" }));
  await flushVue();
  assert.equal(view.colleagueProps.conversation.streamingReply.id, "notification:assistant:stream");
  assert.equal(view.colleagueProps.conversation.streamingReply.autonomous, true);
  assert.equal(view.colleague.voiceAnswer.value, "The watched work is");
  assert.deepEqual(view.colleagueProps.conversation.messages, []);
  assert.equal(view.sockets.length, 0, "An autonomous partial is a caption, not a speech invitation.");
  const final = { ...turn, pending: false, assistant: { messageId: "saved-notification", text: "The watched work is complete." } };
  const state = projectConversationVoiceState({ turns: [final], status: "ready" });
  Object.assign(view.colleagueProps.conversation, state);
  await flushVue();
  const socket = view.sockets[0];
  assert.equal(state.messages[0].id, "notification:assistant");
  assert.deepEqual(controls(socket).filter(control => control.type === "speak.start").map(control => control.text), ["The watched work is complete."]);
  Object.assign(view.colleagueProps.conversation, projectConversationVoiceState({ turns: [final], status: "ready" }));
  await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1, "A canonical refresh cannot replay the notification.");
});

test("canonical output identity finishes a spoken acknowledgement and keeps the later answer separate", async t => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  const user = { messageId: "request", role: "user", text: "Check my projects." };
  const progress = { messageId: "live-progress", outputId: "request:provider-progress", role: "assistant",
    text: "Let me check your projects. ", status: "inProgress" };
  const turn = { turnId: "canonical-turn", user, assistant: progress, pending: true };
  const project = input => Object.assign(view.colleagueProps.conversation, projectConversationVoiceState(input));
  project({ turns: [turn], status: "working" });
  await flushVue();
  const socket = view.sockets[0];
  const start = controls(socket).find(control => control.type === "speak.start");
  assert.equal(start.text, progress.text.trim());
  assert.equal(view.colleagueProps.conversation.streamingReply.id, progress.outputId);
  socket.receive({ type: "speech.start", turnId: start.turnId });
  socket.receive({ type: "speech.segment.start", turnId: start.turnId, segmentIndex: 0 });
  socket.receive(new Int16Array(22050).buffer);
  socket.receive({ type: "speech.chunk.end", turnId: start.turnId });
  await flushVue();

  const savedProgress = { ...progress, messageId: "saved-progress", role: "commentary", text: progress.text.trim(), status: "complete" };
  const interimReply = { ...savedProgress, id: "product-selection", role: "assistant", status: "completed" };
  const withProgress = { ...turn, assistant: null, commentary: [savedProgress] };
  project({ turns: [withProgress], status: "working", interimReply });
  await flushVue();
  assert.equal(view.colleagueProps.conversation.streamingReply.id, progress.outputId);
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1,
    "Selecting the completed form of already spoken output must not replay it.");
  assert.equal(controls(socket).filter(control => control.type === "speak.end").length, 1);
  assert.equal(view.sources[0].stopped, false);
  socket.receive({ type: "speech.end", turnId: start.turnId });
  await flushVue();
  view.sources[0].finish();
  await flushVue();
  project({ turns: [withProgress], status: "working", interimReply: { ...interimReply } });
  await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1);

  const answer = { messageId: "live-answer", outputId: "request:provider-answer", role: "assistant",
    text: "One project is open. ", status: "inProgress" };
  project({ turns: [{ ...withProgress, assistant: answer }], status: "working", interimReply: null });
  await flushVue();
  const final = { ...withProgress, pending: false, assistant: { ...answer, messageId: "saved-answer", text: answer.text.trim(), status: "complete" } };
  project({ turns: [final], status: "ready" });
  await flushVue();
  assert.deepEqual(controls(socket).filter(control => control.type === "speak.start").map(control => control.text),
    [progress.text.trim(), answer.text.trim()]);
  assert.equal(view.colleagueProps.conversation.messages.at(-1).id, answer.outputId);
  assert.equal(view.colleagueProps.conversation.messages.at(-1).messageId, "saved-answer");
  project({ turns: [final], status: "ready" });
  await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 2);
  assert.equal(final.commentary[0].messageId, "saved-progress");
});


for (const microphone of [false, true]) {
  for (const speaker of [false, true]) {
    test(`microphone ${microphone ? "on" : "off"} and speaker ${speaker ? "on" : "off"} remain independent`, async t => {
      const view = mountVoice(t, { colleague: true, defaults: { readAloud: speaker } });
      assert.equal(view.media.length, 0);
      assert.equal(view.contexts.length, 0, "hydrating a preference does not start audio");
      if (microphone) {
        const starting = view.colleague.toggleLive();
        await flushVue(); view.media[0].resolve(); await starting;
      }
      view.colleagueProps.conversation.messages = [{ id: "answer", role: "assistant", text: "An ordinary answer." }];
      await flushVue();
      assert.equal(view.voice.listening.value, microphone);
      assert.equal(view.colleague.readAloud.value, speaker);
      assert.equal(view.media.length, microphone ? 1 : 0);
      const starts = view.sockets.flatMap(controls).filter(control => control.type === "speak.start");
      assert.equal(starts.length, speaker ? 1 : 0);
      assert.deepEqual(view.emitted.filter(([kind]) => kind === "readAloud"), []);
      if (speaker) {
        const socket = view.sockets[0];
        socket.receive({ type: "speech.start", turnId: starts[0].turnId });
        socket.receive(new Int16Array(22050).buffer);
        await flushVue();
        if (microphone) await view.colleague.toggleLive();
        assert.equal(view.sources[0].stopped, false, "ending capture preserves the current reply");
        assert.equal(view.colleague.readAloud.value, true);
        assert.equal(view.voice.listening.value, false);
      }
    });
  }
}

for (const steering of ["push", "hands-free", "typed"]) {
  test(`ordinary ${steering} steering preserves current and queued playback`, async t => {
    const view = mountVoice(t, { colleague: true, callMode: steering === "push" ? "push-to-talk" : "hands-free" });
    await view.colleague.toggleReadAloud();
    view.colleagueProps.conversation.messages = [
      { id: "first", role: "assistant", text: "First answer." },
      { id: "second", role: "assistant", text: "Queued answer." }
    ];
    await flushVue();
    const socket = view.sockets[0];
    const first = controls(socket).find(control => control.type === "speak.start");
    socket.receive({ type: "speech.start", turnId: first.turnId });
    socket.receive({ type: "speech.segment.start", turnId: first.turnId, segmentIndex: 0 });
    socket.receive(new Int16Array(22050).buffer);
    socket.receive({ type: "speech.segment.start", turnId: first.turnId, segmentIndex: 1 });
    socket.receive(new Int16Array(22050).buffer);
    socket.receive({ type: "speech.end", turnId: first.turnId });
    await flushVue();
    if (steering === "typed") {
      view.colleague.inviteSpeech("typed-request");
      view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages,
        { id: "typed-request", role: "user", text: "Now explain another part." }];
    } else {
      const starting = steering === "push" ? view.colleague.startPushToTalk() : view.colleague.toggleLive();
      await flushVue(); view.media[0].resolve(); await starting;
      const turnId = view.voice.activeListenTurnId.value;
      socket.receive({ type: "transcript.partial", turnId, text: "Now explain another part.", revision: 1 });
      if (steering === "hands-free") socket.receive({ type: "transcript.endpoint", turnId, text: "Now explain another part.", revision: 1 });
      else await view.colleague.finishPushToTalk();
    }
    await flushVue();
    assert.ok(view.sources.every(source => !source.stopped), "all prefetched phrases survive ordinary steering");
    assert.equal(controls(socket).filter(control => ["cancel", "speak.stop-after"].includes(control.type) && control.turnId === first.turnId).length, 0);
    for (const source of [...view.sources]) source.finish();
    await flushVue();
    assert.deepEqual(controls(socket).filter(control => control.type === "speak.start").map(control => control.text), ["First answer.", "Queued answer."]);
  });
}

test("playback receipts use canonical output identity and actual audio start and drain", async t => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  const progress = { id: "output", outputId: "canonical-output", role: "assistant", text: "An answer. ", status: "inProgress" };
  view.colleagueProps.conversation.streamingReply = progress;
  await flushVue();
  const socket = view.sockets[0];
  const start = controls(socket).find(control => control.type === "speak.start");
  const events = () => view.emitted.filter(([kind]) => kind === "playback").map(([, value]) => value);
  assert.deepEqual(events(), [], "text and synthesis request are not audible playback");
  socket.receive({ type: "speech.start", turnId: start.turnId });
  socket.receive(new Int16Array(22050).buffer);
  socket.receive({ type: "speech.chunk.end", turnId: start.turnId });
  await flushVue();
  view.advancePlayback(view.sources[0].startedAt - 0.001);
  assert.deepEqual(events(), [], "scheduled future PCM has not started");
  view.advancePlayback(view.sources[0].startedAt);
  assert.deepEqual(events(), [{ conversationId: "logical-conversation", outputId: "canonical-output", phase: "started" }]);
  view.advancePlayback(view.sources[0].startedAt + 0.1);
  view.colleagueProps.conversation.streamingReply = { ...progress, text: progress.text.trim(), status: "completed" };
  await flushVue();
  socket.receive({ type: "speech.end", turnId: start.turnId });
  await flushVue();
  assert.equal(events().length, 1, "server end and canonical final still wait for real scheduled audio");
  view.sources[0].finish(); await flushVue();
  assert.deepEqual(events().map(event => event.phase), ["started", "completed"]);
  assert.ok(events().every(event => event.outputId === "canonical-output"));
});

test("speech cap drains without claiming completion before canonical final", async t => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  const output = { id: "capped", role: "assistant", text: "Answer ".repeat(572), status: "inProgress" };
  view.colleagueProps.conversation.streamingReply = output; await flushVue();
  const socket = view.sockets[0]; const start = controls(socket).find(control => control.type === "speak.start");
  socket.receive({ type: "speech.start", turnId: start.turnId });
  socket.receive(new Int16Array(22050).buffer);
  socket.receive({ type: "speech.chunk.end", turnId: start.turnId });
  await flushVue();
  // The bounded projection can need several synthesis append acknowledgements.
  for (let i = 0; i < 40; i++) { socket.receive({ type: "speech.chunk.end", turnId: start.turnId }); await flushVue(); }
  const phrases = controls(socket).filter(control => ["speak.start", "speak.append"].includes(control.type));
  assert.equal(phrases.map(control => control.text).join(" "), speechTextFromAssistant(output.text),
    "the original normalized cap includes spaces between streamed phrases");
  assert.ok(controls(socket).some(control => control.type === "speak.end"));
  socket.receive({ type: "speech.end", turnId: start.turnId });
  await flushVue(); view.sources[0].finish(); await flushVue();
  const events = () => view.emitted.filter(([kind]) => kind === "playback").map(([, event]) => event.phase);
  assert.deepEqual(events(), ["started"]);
  view.colleagueProps.conversation.streamingReply = { ...output, status: "completed" }; await flushVue();
  assert.deepEqual(events(), ["started", "completed"]);
});

for (const streamed of [false, true]) {
  test(`the original raw window keeps the answer after a long code block (${streamed ? "streamed" : "completed"})`, async t => {
    const view = mountVoice(t, { colleague: true });
    await view.colleague.toggleReadAloud();
    const code = `\`\`\`sql\n${"select secret_field from private_table;\n".repeat(130)}`;
    assert.ok(code.length > 4000 && code.length < 8000);
    const output = { id: "long-code", outputId: "canonical-long-code", role: "assistant", text: `${code}\`\`\`\nThe answer is forty-two.` };
    if (streamed) {
      view.colleagueProps.conversation.streamingReply = { ...output, text: code, status: "inProgress" };
      await flushVue();
      assert.equal(view.sockets[0] ? controls(view.sockets[0]).filter(control => control.type === "speak.start").length : 0, 0,
        "an unfinished code fence cannot exhaust the spoken budget");
      view.colleagueProps.conversation.streamingReply = { ...output, status: "completed" };
    } else view.colleagueProps.conversation.messages = [output];
    await flushVue();
    const socket = view.sockets[0];
    const start = controls(socket).find(control => control.type === "speak.start");
    assert.ok(start);
    socket.receive({ type: "speech.start", turnId: start.turnId });
    socket.receive(new Int16Array(22050).buffer);
    socket.receive({ type: "speech.chunk.end", turnId: start.turnId });
    await flushVue();
    const spoken = controls(socket).filter(control => ["speak.start", "speak.append"].includes(control.type)).map(control => control.text).join("");
    assert.equal(spoken, speechTextFromAssistant(output.text));
    assert.match(spoken, /SQL on screen/u);
    assert.match(spoken, /The answer is forty-two\./u);
    assert.doesNotMatch(spoken, /select secret_field|private_table/u);
    socket.receive({ type: "speech.end", turnId: start.turnId });
    await flushVue();
    view.sources[0].finish();
    await flushVue();
    assert.deepEqual(view.emitted.filter(([kind]) => kind === "playback").map(([, event]) => event), [
      { conversationId: "logical-conversation", outputId: "canonical-long-code", phase: "started" },
      { conversationId: "logical-conversation", outputId: "canonical-long-code", phase: "completed" }
    ]);
  });
}

test("canonical speech retains the original bounded raw normalization window", async t => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  const code = `\`\`\`sql\n${"x".repeat(7970)}\n\`\`\`\n`;
  const text = code + "Kept." + " ".repeat(8000 - code.length - 5) + "Outside the raw window.";
  view.colleagueProps.conversation.messages = [{ id: "raw-window", role: "assistant", text }];
  await flushVue();
  const socket = view.sockets[0];
  const start = controls(socket).find(control => control.type === "speak.start");
  socket.receive({ type: "speech.start", turnId: start.turnId });
  socket.receive({ type: "speech.chunk.end", turnId: start.turnId });
  await flushVue();
  const spoken = controls(socket).filter(control => ["speak.start", "speak.append"].includes(control.type)).map(control => control.text).join("");
  assert.equal(spoken, speechTextFromAssistant(text));
  assert.match(spoken, /Kept\./u);
  assert.doesNotMatch(spoken, /Outside the raw window/u);
});

test("Stop interrupts queued outputs once without fictional starts or stale completion", async t => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  view.colleagueProps.onPlayback = () => Promise.reject(new Error("observer failure"));
  view.colleagueProps.onReadAloudChange = () => { throw new Error("preference observer failure"); };
  view.colleagueProps.conversation.messages = [
    { id: "first", role: "assistant", text: "First answer." }, { id: "queued", role: "assistant", text: "Queued answer." }
  ];
  await flushVue();
  const socket = view.sockets[0]; const start = controls(socket).find(control => control.type === "speak.start");
  socket.receive({ type: "speech.start", turnId: start.turnId }); socket.receive(new Int16Array(22050).buffer);
  await flushVue();
  await view.colleague.toggleReadAloud();
  view.sources[0].finish(); socket.receive({ type: "speech.end", turnId: start.turnId }); await flushVue();
  const events = view.emitted.filter(([kind]) => kind === "playback").map(([, event]) => event);
  assert.deepEqual(events, [
    { conversationId: "logical-conversation", outputId: "first", phase: "interrupted", reason: "muted" },
    { conversationId: "logical-conversation", outputId: "queued", phase: "interrupted", reason: "muted" }
  ]);
  assert.equal(view.voice.activeSpeechTurnId.value, "");
  assert.equal(view.colleague.readAloud.value, false);
});

test("failed playback and disappearing canonical output each settle once", async t => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  view.colleagueProps.conversation.streamingReply = { id: "retired", role: "assistant", text: "An incomplete answer. ", status: "inProgress" };
  await flushVue();
  view.colleagueProps.conversation.streamingReply = null;
  await flushVue();
  view.colleagueProps.conversation.messages = [{ id: "failed", role: "assistant", text: "Another answer." }];
  await flushVue();
  const socket = view.sockets[0];
  const start = controls(socket).filter(control => control.type === "speak.start").at(-1);
  socket.receive({ type: "error", turnId: start.turnId, message: "Synthesis failed." });
  await flushVue();
  const events = view.emitted.filter(([kind]) => kind === "playback").map(([, event]) => event);
  assert.deepEqual(events.map(event => [event.outputId, event.phase]), [["retired", "interrupted"], ["failed", "failed"]]);
  socket.receive({ type: "speech.end", turnId: start.turnId }); await flushVue();
  assert.equal(view.emitted.filter(([kind]) => kind === "playback").length, 2);
});


test("pending sound unlock stays recoverable and late rejection cannot undo the newer unlock", async t => {
  const view = mountVoice(t, { colleague: true });
  await view.voice.preparePlayback();
  const old = Promise.withResolvers();
  t.after(() => old.resolve());
  view.contexts[0].state = "suspended";
  view.contexts[0].nextResume = old.promise;
  const enabling = view.colleague.toggleReadAloud();
  assert.equal(view.voice.playbackBlocked.value, true, "a browser-pending resume exposes Enable sound immediately");
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  assert.equal(view.voice.listening.value, true, "pending sound never gates permission or capture");
  await view.colleague.enableSound();
  assert.equal(view.voice.playbackBlocked.value, false);
  old.reject(new Error("Obsolete blocked resume")); await enabling;
  assert.equal(view.voice.playbackBlocked.value, false);
  assert.equal(view.colleague.readAloud.value, true);
  assert.equal(view.colleague.error.value, "");
});


for (const caller of ["speech request", "queued PCM"]) {
  test(`newer sound unlock supersedes a stale ${caller} resume failure without cancelling capture or output`, async t => {
    const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
    const starting = view.colleague.toggleLive();
    await flushVue(); view.media[0].resolve(); await starting;
    const socket = view.sockets[0];
    const pending = Promise.withResolvers();
    t.after(() => pending.resolve());
    let turnId;
    if (caller === "queued PCM") {
      view.colleagueProps.conversation.messages = [{ id: "output", role: "assistant", text: "Recovered reply." }];
      await flushVue();
      turnId = controls(socket).find(control => control.type === "speak.start").turnId;
      socket.receive({ type: "speech.start", turnId });
    }
    view.contexts[0].state = "suspended";
    view.contexts[0].nextResume = pending.promise;
    if (caller === "speech request") {
      view.colleagueProps.conversation.messages = [{ id: "output", role: "assistant", text: "Recovered reply." }];
    } else socket.receive(new Int16Array(22050).buffer);
    await flushVue();
    assert.equal(view.voice.playbackBlocked.value, true);
    await view.colleague.enableSound();
    assert.equal(view.voice.playbackBlocked.value, false);
    pending.reject(new Error("Superseded playback failure"));
    await flushVue();
    turnId ||= controls(socket).find(control => control.type === "speak.start").turnId;
    assert.equal(view.voice.activeSpeechTurnId.value, turnId);
    assert.equal(view.voice.listening.value, true);
    assert.equal(view.media[0].stops, 0);
    assert.equal(view.voice.error.value, "");
    assert.equal(view.colleague.error.value, "");
    if (caller === "speech request") {
      socket.receive({ type: "speech.start", turnId });
      socket.receive(new Int16Array(22050).buffer);
    }
    socket.receive({ type: "speech.end", turnId }); await flushVue();
    view.sources[0].finish(); await flushVue();
    assert.deepEqual(view.emitted.filter(([kind]) => kind === "playback").map(([, event]) => event.phase), ["started", "completed"]);
  });
}

for (const unspeakable of ["***", "___", " "]) {
  test(`a final no-audio projection ${JSON.stringify(unspeakable)} retires once and leaves the next output playable`, async t => {
    const view = mountVoice(t, { colleague: true });
    await view.colleague.toggleReadAloud();
    view.colleagueProps.conversation.messages = [
      { id: "no-audio", role: "assistant", text: unspeakable }, { id: "next", role: "assistant", text: "The next reply." }
    ];
    await flushVue();
    assert.deepEqual(view.emitted.filter(([kind]) => kind === "playback").map(([, event]) => event), [
      { conversationId: "logical-conversation", outputId: "no-audio", phase: "interrupted", reason: "no-audio" }
    ]);
    assert.deepEqual(controls(view.sockets[0]).filter(control => control.type === "speak.start").map(control => control.text), ["The next reply."]);
    view.colleagueProps.conversation.messages = [];
    await flushVue(); view.colleague.stopSpeech(); await flushVue();
    assert.equal(view.emitted.filter(([kind, event]) => kind === "playback" && event.outputId === "no-audio").length, 1);
  });
}

test("a declined speech request retires its canonical receipt without invented audio completion", async t => {
  const view = mountVoice(t, { colleague: true });
  await view.colleague.toggleReadAloud();
  const speak = view.voice.speak;
  view.voice.speak = async () => false;
  view.colleagueProps.conversation.messages = [{ id: "declined", role: "assistant", text: "A reply with no admitted playback." }];
  await flushVue();
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "playback").map(([, event]) => event), [
    { conversationId: "logical-conversation", outputId: "declined", phase: "interrupted", reason: "no-audio" }
  ]);
  assert.equal(view.sockets.length, 0);
  view.voice.speak = speak;
  view.colleagueProps.conversation.messages = [{ id: "next", role: "assistant", text: "The next reply." }];
  await flushVue();
  assert.equal(controls(view.sockets[0]).find(control => control.type === "speak.start").text, "The next reply.");
  view.colleague.stopSpeech(); await flushVue();
  assert.equal(view.emitted.filter(([kind, event]) => kind === "playback" && event.outputId === "declined").length, 1);
});


test("hands-free keeps new temporary words visible during admission and leaves typing available while listening", async t => {
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  let accept;
  const deliveries = [];
  view.colleagueProps.submit = (text, options) => {
    deliveries.push({ text, ...options });
    return new Promise(resolve => { accept = resolve; });
  };
  view.colleagueProps.conversation.status = "working";
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const call = view.colleague;
  assert.equal(call.composerBlocked.value, false, "an open continuous microphone does not block typed steering");
  assert.equal(call.hasUnsentSpeech.value, true, "target-switch protection still owns the open recording");
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  view.colleagueProps.conversation.messages = [{ id: "playing-reply", role: "assistant", text: "Keep this reply playing." }];
  await flushVue();
  const speechId = view.voice.activeSpeechTurnId.value;
  assert.ok(speechId);
  socket.receive({ type: "transcript.partial", turnId, text: "First direction", revision: 1 });
  socket.receive({ type: "transcript.endpoint", turnId, text: "First direction", revision: 1 });
  await flushVue();
  socket.receive({ type: "transcript.final", turnId, text: "First direction", revision: 1, continuous: true });
  socket.receive({ type: "transcript.reset", turnId, revision: 2 });
  await flushVue();
  const firstId = call.pendingTranscript.value.messageId;
  assert.equal(call.sending.value, true);
  assert.equal(call.composerBlocked.value, false, "live hands-free admission leaves typed submission to the conversation owner");
  assert.equal(call.hasUnsentSpeech.value, true, "unresolved voice still protects target switching");
  const heldVoice = call.pendingTranscript.value;
  // The conversation owner admits typed steering by itself; voice sees it only as a canonical user message of its own id.
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages,
    { id: "typed-during-voice", role: "user", text: "Typed steering while voice waits" }];
  await flushVue();
  assert.equal(call.pendingTranscript.value, heldVoice, "an admitted typed message does not consume retained voice words");
  assert.equal(call.sending.value, true);
  assert.equal(view.voice.listening.value, true, "an admitted typed message leaves the live capture open");
  assert.equal(deliveries.length, 1, "voice does not resend or replace its words for a typed message");
  const pcmBefore = socket.sent.filter(frame => typeof frame !== "string").length;
  view.worklets[0].emit(new Float32Array([0.2, -0.2]));
  assert.equal(socket.sent.filter(frame => typeof frame !== "string").length, pcmBefore + 1, "continuous PCM reaches the socket during admission");
  socket.receive({ type: "transcript.partial", turnId, text: "Another direction while waiting", revision: 3 });
  await flushVue();
  const preview = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
  assert.equal(preview.text, "Another direction while waiting");
  assert.notEqual(preview.id, firstId);
  assert.equal(call.pendingTranscript.value.text, "First direction", "new words do not overwrite the admitted request");
  view.colleagueProps.focus = { projectSlug: "next-project", sessionId: "next-session" };
  socket.receive({ type: "transcript.endpoint", turnId, text: "Another direction while waiting", revision: 3 });
  await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "listen.commit").length, 1, "the second endpoint waits for first admission");
  await call.toggleHandsFree();
  assert.equal(call.microphoneMuted.value, true, "Pause remains usable during admission");
  assert.equal(view.media[0].stops, 0);
  await call.toggleHandsFree();
  assert.equal(call.microphoneMuted.value, false);
  accept({ ok: true });
  await flushVue();
  assert.equal(call.pendingTranscript.value, null);
  assert.equal(call.composerBlocked.value, false);
  assert.equal(view.voice.listening.value, true);
  assert.equal(view.emitted.filter(([name]) => name === "transcript").at(-1)[1].text, "Another direction while waiting");
  assert.equal(controls(socket).filter(control => control.type === "listen.commit").length, 2, "release commits the waiting endpoint exactly once");
  socket.receive({ type: "transcript.final", turnId, text: "Another direction while waiting", revision: 3, continuous: true });
  socket.receive({ type: "transcript.reset", turnId, revision: 4 });
  await flushVue();
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].messageId, firstId);
  assert.equal(deliveries[1].messageId, preview.id);
  assert.deepEqual(deliveries[1].focus, { projectSlug: "example", sessionId: "session-a" }, "the second recording retains its captured focus");
  assert.equal(deliveries[1].text, "Another direction while waiting");
  accept({ ok: true });
  await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "listen.commit").length, 2);
  assert.equal(deliveries.length, 2);
  assert.equal(view.voice.activeSpeechTurnId.value, speechId);
  assert.equal(controls(socket).some(control => control.type === "cancel" && control.turnId === speechId), false);
});


test("discarding temporary hands-free words restarts only capture and keeps playback and the conversation", async t => {
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const call = view.colleague;
  view.colleagueProps.conversation.status = "working";
  view.colleagueProps.conversation.messages = [{ id: "reply", role: "assistant", text: "Keep this answer playing." }];
  await flushVue();
  const socket = view.sockets[0];
  const speechId = view.voice.activeSpeechTurnId.value;
  const listenId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId: listenId, text: "Discard only these words", revision: 1 });
  await flushVue();
  const [, selected, metadata] = view.emitted.filter(([kind]) => kind === "transcript").at(-1);
  assert.equal(metadata.canTake, true);
  assert.equal(await call.takeTranscript("wrong-preview"), false);
  assert.equal(view.media[0].stops, 0);
  const taking = call.takeTranscript(selected.id);
  await flushVue();
  assert.equal(view.media[0].stops, 1);
  view.media[1].resolve();
  assert.equal(await taking, true);
  assert.equal(call.live.value, true);
  assert.equal(view.voice.listening.value, true);
  assert.notEqual(view.voice.activeListenTurnId.value, listenId);
  assert.equal(view.voice.activeSpeechTurnId.value, speechId);
  assert.ok(speechId, "the accepted reply remains scheduled");
  assert.equal(controls(socket).some(item => item.type === "cancel" && item.turnId === speechId), false);
  socket.receive({ type: "transcript.partial", turnId: listenId, text: "Late discarded words", revision: 2 });
  await flushVue();
  assert.equal(view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1], null);
  socket.receive({ type: "transcript.partial", turnId: view.voice.activeListenTurnId.value, text: "New direction", revision: 1 });
  await flushVue();
  assert.equal(view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1].text, "New direction");
});

test("editing a temporary message rechecks the typed draft and transfers exact words before cancelling capture", async t => {
  const view = mountVoice(t, { colleague: true });
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  socket.receive({ type: "transcript.partial", turnId: view.voice.activeListenTurnId.value, text: "Exact selected words", revision: 1 });
  await flushVue();
  const selected = view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1];
  let draft = "Keep my typed request";
  const transfer = text => {
    if (draft) return false;
    assert.equal(view.media[0].stops, 0, "transfer happens before asynchronous capture cleanup");
    draft = text;
    return true;
  };
  assert.equal(await view.colleague.takeTranscript(selected.id, transfer), false);
  assert.equal(draft, "Keep my typed request");
  assert.equal(view.media[0].stops, 0);
  draft = "";
  const taking = view.colleague.takeTranscript(selected.id, transfer);
  assert.equal(draft, selected.text);
  await flushVue(); view.media[1].resolve();
  assert.equal(await taking, true);
  assert.equal(draft, selected.text);
  assert.equal(view.colleague.pendingTranscript.value, null);
  assert.equal(view.voice.listening.value, true);
});

test("temporary message actions cannot cancel committing, sending, or accepted speech", async t => {
  const view = mountVoice(t, { colleague: true });
  let accept;
  view.colleagueProps.submit = () => new Promise(resolve => { accept = resolve; });
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId, text: "Keep admitted words", revision: 1 });
  await flushVue();
  const selected = view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1];
  socket.receive({ type: "transcript.endpoint", turnId, text: selected.text, revision: 1 });
  await flushVue();
  assert.equal(view.emitted.filter(([kind]) => kind === "transcript").at(-1)[2].canTake, false);
  assert.equal(await view.colleague.takeTranscript(selected.id), false);
  assert.equal(await view.colleague.beginTranscriptEdit(selected.id), false);
  socket.receive({ type: "transcript.final", turnId, text: selected.text, revision: 1, continuous: true });
  socket.receive({ type: "transcript.reset", turnId, revision: 2 });
  await flushVue();
  assert.equal(view.colleague.sending.value, true);
  socket.receive({ type: "transcript.partial", turnId, text: "New words during admission", revision: 3 });
  await flushVue();
  const next = view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1];
  assert.equal(await view.colleague.takeTranscript(next.id), false);
  assert.equal(await view.colleague.beginTranscriptEdit(next.id), false);
  assert.equal(view.media[0].stops, 0);
  accept({ ok: true }); await flushVue();
  view.colleagueProps.conversation.messages = [{ id: next.id, role: "user", text: next.text }];
  await flushVue();
  assert.equal(await view.colleague.takeTranscript(next.id), false);
  assert.equal(await view.colleague.beginTranscriptEdit(next.id), false);
  assert.equal(view.media[0].stops, 0);
});


test("temporary message controls resolve an interrupted review without admitting or replacing a typed draft", async t => {
  const view = mountVoice(t, { colleague: true });
  const starting = view.colleague.talk();
  await flushVue(); view.media[0].resolve(); await starting;
  view.sockets[0].receive({ type: "transcript.partial", turnId: view.voice.activeListenTurnId.value, text: "Recovered unfinished request" });
  await flushVue();
  window.dispatchEvent(new Event("pagehide"));
  await flushVue();
  const pending = view.colleague.pendingTranscript.value;
  assert.equal(pending.text, "Recovered unfinished request");
  assert.equal(view.colleague.composerBlocked.value, true, "one-off recovery still requires resolution before a competing typed send");
  assert.equal(view.emitted.filter(([kind]) => kind === "transcript").at(-1)[2].canTake, true);
  assert.equal(await view.colleague.takeTranscript(pending.messageId, () => false), false);
  assert.equal(view.colleague.pendingTranscript.value, pending);
  let draft = "";
  assert.equal(await view.colleague.takeTranscript(pending.messageId, text => { draft = text; return true; }), true);
  assert.equal(draft, pending.text);
  assert.equal(view.colleague.pendingTranscript.value, null);
  assert.equal(view.media.length, 1);
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.voice.listening.value, false);
});


test("editing speech keeps its exact pending identity and destination without changing playback or typing", async t => {
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  const attempts = [];
  let failed = true;
  view.colleagueProps.submit = async (text, options) => {
    attempts.push({ text, ...options });
    if (failed) throw new Error("Not admitted; keep these words.");
    return { ok: true };
  };
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  view.colleagueProps.conversation.status = "working";
  view.colleagueProps.conversation.messages = [{ id: "playing", role: "assistant", text: "Keep speaking this answer." }];
  await flushVue();
  const call = view.colleague;
  const socket = view.sockets[0];
  const listenId = view.voice.activeListenTurnId.value;
  const speechId = view.voice.activeSpeechTurnId.value;
  socket.receive({ type: "transcript.partial", turnId: listenId, text: "Exact selected speech", revision: 1 });
  await flushVue();
  const selected = view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1];
  view.colleagueProps.focus = { projectSlug: "another", sessionId: "session-b" };
  assert.equal(await call.beginTranscriptEdit("stale-preview"), false);
  assert.equal(await call.beginTranscriptEdit(selected.id), true);
  await flushVue();
  assert.equal(call.pendingTranscript.value.messageId, selected.id);
  assert.equal(call.pendingTranscript.value.text, selected.text);
  assert.deepEqual(call.pendingTranscript.value.focus, { projectSlug: "example", sessionId: "session-a" });
  assert.equal(call.pendingTranscript.value.editing, true);
  assert.equal(call.composerBlocked.value, false, "a live hands-free bubble editor remains independent of the typed composer");
  assert.equal(call.hasUnsentSpeech.value, true);
  assert.equal(call.live.value, true);
  assert.equal(view.media[0].stops, 1);
  assert.equal(view.media.length, 1, "capture stays paused while the original pending message is edited");
  assert.equal(view.voice.activeSpeechTurnId.value, speechId);
  assert.ok(speechId);
  assert.equal(controls(socket).some(item => item.type === "cancel" && item.turnId === speechId), false);
  call.editTranscript("Wrong message", "stale-preview");
  assert.equal(call.pendingTranscript.value.text, selected.text);
  call.editTranscript("", selected.id);
  await flushVue();
  assert.equal(view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1].id, selected.id);
  assert.equal(view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1].text, "");
  socket.receive({ type: "transcript.partial", turnId: listenId, text: "Late cancelled speech", revision: 2 });
  await flushVue();
  assert.equal(call.pendingTranscript.value.text, "");
  call.editTranscript("Corrected selected speech", selected.id);
  await call.deliverTranscript();
  assert.equal(call.pendingTranscript.value.text, "Corrected selected speech");
  assert.equal(view.media.length, 1);
  failed = false;
  await call.deliverTranscript();
  await flushVue();
  assert.equal(call.pendingTranscript.value, null);
  assert.equal(view.media.length, 2, "the existing pending-clear watcher resumes hands-free once resolved");
  view.media[1].resolve(); await flushVue();
  assert.deepEqual(attempts, [
    { text: "Corrected selected speech", messageId: selected.id, focus: { projectSlug: "example", sessionId: "session-a" } },
    { text: "Corrected selected speech", messageId: selected.id, focus: { projectSlug: "example", sessionId: "session-a" } }
  ]);
  assert.equal(view.voice.listening.value, true);
  call.editTranscript("Do not fabricate a pending message");
  assert.equal(call.pendingTranscript.value, null);
});


test("unadmitted matching user records retain editable speech and cannot acknowledge a speech invitation", async t => {
  const view = mountVoice(t, { colleague: true });
  const call = view.colleague;
  await call.toggleReadAloud();
  view.colleagueProps.conversation.messages = [{ id: "old-answer", role: "assistant", text: "An earlier answer." }];
  await flushVue();
  const socket = view.sockets[0];
  call.stopSpeech();
  const pending = { messageId: "unadmitted-voice", text: "Review these words", focus: { projectSlug: "example", sessionId: "session-a" } };
  call.pendingTranscript.value = pending;
  call.inviteSpeech(pending.messageId);
  view.colleagueProps.conversation.messages = [
    ...view.colleagueProps.conversation.messages,
    { id: pending.messageId, role: "user", text: pending.text, receipt: false },
    { id: "uninvited-answer", role: "assistant", text: "Not an admitted answer." }
  ];
  await flushVue();
  assert.equal(call.pendingTranscript.value.messageId, pending.messageId);
  assert.equal(await call.beginTranscriptEdit(pending.messageId), true);
  assert.equal(call.pendingTranscript.value.editing, true);
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1, "unadmitted readback cannot lift Stop");
  view.colleagueProps.conversation.messages = view.colleagueProps.conversation.messages.map(message =>
    message.id === pending.messageId ? { ...message, receipt: true } : message);
  view.colleagueProps.conversation.messages.push({ id: "admitted-answer", role: "assistant", text: "A newly admitted answer." });
  await flushVue();
  assert.equal(call.pendingTranscript.value, null);
  assert.deepEqual(controls(socket).filter(control => control.type === "speak.start").map(control => control.text), ["An earlier answer.", "A newly admitted answer."]);
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages];
  await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 2, "repeated admitted readback is processed once");
  call.pendingTranscript.value = { ...pending, messageId: "legacy-admitted" };
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages,
    { id: "legacy-admitted", role: "user", text: pending.text }];
  await flushVue();
  assert.equal(call.pendingTranscript.value, null, "canonical records without an explicit receipt flag remain admitted");
});

for (const recovery of ["retry", "edit", "discard", "edit with explicit mute"]) {
  test(`failed voice A ${recovery} preserves newer live B and commits B once`, async t => {
    const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
    const deliveries = [];
    let rejectFirst = true;
    view.colleagueProps.submit = async (text, options) => {
      deliveries.push({ text, ...options });
      if (rejectFirst) {
        rejectFirst = false;
        return { ok: false, message: "The first utterance was not admitted." };
      }
      return { ok: true };
    };
    const starting = view.colleague.toggleLive();
    await flushVue(); view.media[0].resolve(); await starting;
    const call = view.colleague;
    const socket = view.sockets[0];
    const turnId = view.voice.activeListenTurnId.value;
    view.colleagueProps.conversation.messages = [{ id: "playing", role: "assistant", text: "Keep this answer playing." }];
    await flushVue();
    const speechId = view.voice.activeSpeechTurnId.value;
    assert.ok(speechId);
    socket.receive({ type: "transcript.partial", turnId, text: "Failed first words", revision: 1 });
    socket.receive({ type: "transcript.endpoint", turnId, text: "Failed first words", revision: 1 });
    await flushVue();
    socket.receive({ type: "transcript.final", turnId, text: "Failed first words", revision: 1, continuous: true });
    socket.receive({ type: "transcript.reset", turnId, revision: 2 });
    await flushVue();
    const first = call.pendingTranscript.value;
    assert.equal(first.text, "Failed first words");
    assert.equal(call.sending.value, false);
    assert.equal(call.error.value, "The first utterance was not admitted.");
    view.colleagueProps.focus = { projectSlug: "newer-project", sessionId: "newer-session" };
    socket.receive({ type: "transcript.partial", turnId, text: "Keep newer live words", revision: 3 });
    socket.receive({ type: "transcript.endpoint", turnId, text: "Keep newer live words", revision: 3 });
    await flushVue();
    const newer = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
    assert.notEqual(newer.id, first.messageId);
    assert.equal(newer.text, "Keep newer live words");
    assert.equal(call.canTakeTranscript(first.messageId), true, "retained A is recoverable even when current recognition is B");
    assert.equal(call.canTakeTranscript(newer.id), true);
    assert.equal(await call.beginTranscriptEdit(newer.id), false, "B cannot overwrite the one existing pending editor");
    assert.equal(controls(socket).filter(control => control.type === "listen.commit").length, 1);
    view.colleagueProps.focus = { projectSlug: "later-project", sessionId: "later-session" };
    if (recovery.startsWith("edit")) {
      assert.equal(await call.beginTranscriptEdit(first.messageId), true);
      assert.equal(call.pendingTranscript.value.messageId, first.messageId);
      assert.deepEqual(call.pendingTranscript.value.focus, { projectSlug: "example", sessionId: "session-a" });
      assert.equal(call.microphoneMuted.value, true);
      assert.equal(view.media[0].stops, 0, "editing A pauses capture without destroying B");
      assert.equal(view.voice.activeListenTurnId.value, turnId);
      assert.equal(view.voice.partialTranscript.value, newer.text);
      const frames = socket.sent.filter(frame => typeof frame !== "string").length;
      view.worklets[0].emit(new Float32Array([0.4, -0.4]));
      assert.equal(socket.sent.filter(frame => typeof frame !== "string").length, frames, "Edit's pause owns only capture PCM");
      call.editTranscript("Edited first words", first.messageId);
      if (recovery === "edit with explicit mute") {
        await call.toggleMicrophoneMuted();
        await call.toggleMicrophoneMuted();
        assert.equal(call.microphoneMuted.value, true);
      }
      await call.deliverTranscript();
    } else if (recovery === "retry") await call.deliverTranscript();
    else assert.equal(await call.takeTranscript(first.messageId), true);
    await flushVue();
    assert.equal(call.pendingTranscript.value, null);
    assert.equal(view.voice.partialTranscript.value, newer.text);
    assert.equal(view.emitted.filter(([name]) => name === "transcript").at(-1)[1].id, newer.id);
    if (recovery === "edit with explicit mute") {
      assert.equal(call.microphoneMuted.value, true, "A resolution cannot undo the person's later mute choice");
      assert.equal(controls(socket).filter(control => control.type === "listen.commit").length, 1);
      await call.toggleMicrophoneMuted();
      socket.receive({ type: "transcript.endpoint", turnId, text: newer.text, revision: 3 });
      await flushVue();
    } else assert.equal(call.microphoneMuted.value, false);
    assert.equal(controls(socket).filter(control => control.type === "listen.commit").length, 2);
    socket.receive({ type: "transcript.final", turnId, text: newer.text, revision: 3, continuous: true });
    socket.receive({ type: "transcript.reset", turnId, revision: 4 });
    await flushVue();
    const firstAttempts = deliveries.filter(delivery => delivery.messageId === first.messageId);
    assert.equal(firstAttempts.length, recovery === "discard" ? 1 : 2);
    if (recovery !== "discard") {
      assert.equal(firstAttempts[1].text, recovery.startsWith("edit") ? "Edited first words" : first.text);
      assert.deepEqual(firstAttempts[1].focus, first.focus);
    }
    assert.deepEqual(deliveries.filter(delivery => delivery.messageId === newer.id), [{ text: newer.text,
      messageId: newer.id, focus: { projectSlug: "newer-project", sessionId: "newer-session" } }]);
    assert.equal(controls(socket).filter(control => control.type === "listen.commit").length, 2);
    assert.equal(view.media[0].stops, 0);
    assert.equal(view.voice.activeSpeechTurnId.value, speechId);
    assert.equal(controls(socket).some(control => control.type === "cancel" && control.turnId === speechId), false);
  });
}


for (const boundary of ["settled", "resumed", "cancelled", "retired", "uncertain"]) {
  test(`busy Pause retains the second recording until first admission is ${boundary}`, async t => {
    const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
    const firstReceipt = Promise.withResolvers();
    const deliveries = [];
    view.colleagueProps.submit = (text, details) => {
      deliveries.push({ text, ...details });
      return deliveries.length === 1 ? firstReceipt.promise : Promise.resolve({ ok: true });
    };
    const starting = view.colleague.toggleLive();
    await flushVue(); view.media[0].resolve(); await starting;
    const call = view.colleague;
    const socket = view.sockets[0];
    const turnId = view.voice.activeListenTurnId.value;
    view.colleagueProps.conversation.messages = [{ id: "playing", role: "assistant", text: "Keep this reply playing." }];
    await flushVue();
    const speechId = view.voice.activeSpeechTurnId.value;
    assert.ok(speechId);
    socket.receive({ type: "transcript.partial", turnId, text: "First request", revision: 1 });
    socket.receive({ type: "transcript.endpoint", turnId, text: "First request", revision: 1 });
    await flushVue();
    socket.receive({ type: "transcript.final", turnId, text: "First request", revision: 1, continuous: true });
    socket.receive({ type: "transcript.reset", turnId, revision: 2 });
    await flushVue();
    const firstId = deliveries[0].messageId;
    socket.receive({ type: "transcript.partial", turnId, text: "Second unfinished words", revision: 3 });
    await flushVue();
    const second = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
    view.colleagueProps.focus = { projectSlug: "later", sessionId: "later" };
    await call.toggleHandsFree();
    assert.equal(call.microphoneMuted.value, true);
    assert.equal(view.voice.listening.value, true, "Pause protects the in-flight admission before finishing B");
    assert.equal(controls(socket).filter(control => control.type === "listen.stop").length, 0);
    if (boundary === "resumed") await call.toggleHandsFree();
    if (boundary === "cancelled") await call.cancelRecording();
    if (boundary === "retired") await call.close();
    if (boundary === "settled") {
      view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages,
        { id: firstId, role: "user", text: "First request" }];
      await flushVue();
      assert.equal(call.pendingTranscript.value, null, "canonical receipt can precede the awaited HTTP result");
      assert.equal(call.sending.value, true);
      assert.equal(controls(socket).filter(control => control.type === "listen.stop").length, 0,
        "B cannot overwrite A before its original send continuation settles");
    }
    firstReceipt.resolve(boundary === "uncertain" ? { ok: false, status: "uncertain" } : { ok: true });
    await flushVue();
    const stops = controls(socket).filter(control => control.type === "listen.stop");
    assert.equal(stops.length, boundary === "settled" ? 1 : 0);
    if (boundary === "settled") {
      assert.deepEqual(stops[0], { type: "listen.stop", turnId });
      assert.equal(call.microphoneMuted.value, true);
      assert.equal(view.media[0].stops, 1);
      socket.receive({ type: "transcript.final", turnId, text: "Second complete words" });
      await flushVue();
      assert.deepEqual(deliveries[1], { text: "Second complete words", messageId: second.id,
        focus: { projectSlug: "example", sessionId: "session-a" } });
      socket.receive({ type: "transcript.final", turnId, text: "Late duplicate second words" });
      await flushVue();
      assert.equal(deliveries.length, 2);
      assert.equal(view.media.length, 1, "paused microphone never resumes after receipt");
    } else {
      assert.equal(deliveries.length, 1, "resume, retirement and uncertainty never flush a held follower");
      if (boundary === "resumed") {
        assert.equal(call.microphoneMuted.value, false);
        assert.equal(view.voice.listening.value, true);
        assert.equal(view.voice.partialTranscript.value, second.text);
      }
      if (boundary === "uncertain") {
        assert.equal(call.pendingTranscript.value.messageId, firstId);
        assert.equal(view.voice.partialTranscript.value, second.text);
        assert.equal(call.microphoneMuted.value, true);
      }
    }
    if (boundary !== "retired") {
      assert.equal(view.voice.activeSpeechTurnId.value, speechId);
      assert.equal(controls(socket).some(control => control.type === "cancel" && control.turnId === speechId), false);
    }
  });
}

test("busy Pause survives the committing utterance reset without losing the next captured identity", async t => {
  const view = mountVoice(t, { colleague: true });
  const receipt = Promise.withResolvers();
  const deliveries = [];
  view.colleagueProps.submit = (text, details) => {
    deliveries.push({ text, ...details });
    return deliveries.length === 1 ? receipt.promise : Promise.resolve({ ok: true });
  };
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId, text: "Committing first", revision: 1 });
  socket.receive({ type: "transcript.endpoint", turnId, text: "Committing first", revision: 1 });
  await flushVue();
  await view.colleague.toggleHandsFree();
  socket.receive({ type: "transcript.final", turnId, text: "Committing first", revision: 1, continuous: true });
  socket.receive({ type: "transcript.reset", turnId, revision: 2 });
  socket.receive({ type: "transcript.partial", turnId, text: "Buffered next words", revision: 3 });
  await flushVue();
  const next = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
  assert.notEqual(next.id, deliveries[0].messageId);
  receipt.resolve({ ok: true }); await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "listen.stop").length, 1);
  socket.receive({ type: "transcript.final", turnId, text: "Buffered next words" });
  await flushVue();
  assert.equal(deliveries[1].messageId, next.id);
  assert.equal(view.colleague.microphoneMuted.value, true);
});


for (const resume of ["hands-free tap", "microphone toggle", "same-session reopen"]) {
  test(`hands-free ${resume} captures a new utterance while the previous send is pending`, async t => {
    const view = mountVoice(t, { colleague: true, callMode: null, defaults: { readAloud: true } });
    const receipt = Promise.withResolvers();
    const deliveries = [];
    view.colleagueProps.submit = (text, details) => {
      deliveries.push({ text, ...details });
      return deliveries.length === 1 ? receipt.promise : Promise.resolve({ ok: true });
    };
    const starting = view.colleague.toggleHandsFree();
    await flushVue(); view.media[0].resolve(); await starting;
    const call = view.colleague;
    const socket = view.sockets[0];
    const firstTurn = view.voice.activeListenTurnId.value;
    view.colleagueProps.conversation.messages = [{ id: "playing", role: "assistant", text: "Keep this output playing." }];
    await flushVue();
    const speechId = view.voice.activeSpeechTurnId.value;
    socket.receive({ type: "transcript.partial", turnId: firstTurn, text: "First complete words", revision: 1 });
    await flushVue();
    await call.toggleHandsFree();
    assert.equal(view.voice.captureState.value, "transcribing");
    await call.toggleHandsFree();
    assert.equal(view.media.length, 1, "a tap cannot replace a recording whose final text is not available yet");
    assert.equal(call.microphoneMuted.value, true);
    socket.receive({ type: "transcript.final", turnId: firstTurn, text: "First complete words" });
    await flushVue();
    const first = call.pendingTranscript.value;
    assert.equal(call.sending.value, true);
    assert.equal(view.voice.captureState.value, "idle");
    view.colleagueProps.focus = { projectSlug: "second-project", sessionId: "second-session" };
    if (resume === "same-session reopen") await call.toggleLive();
    const resuming = resume === "microphone toggle" ? call.toggleMicrophoneMuted() : call.toggleHandsFree();
    await flushVue();
    assert.equal(view.media.length, 2, "pending send does not disable a new hands-free microphone");
    view.media[1].resolve(); await resuming;
    assert.equal(call.pendingTranscript.value, first, "capture startup retains the exact pending owner");
    assert.equal(call.sending.value, true);
    assert.equal(call.microphoneMuted.value, false);
    assert.equal(view.voice.listening.value, true);
    const secondTurn = view.voice.activeListenTurnId.value;
    assert.notEqual(secondTurn, firstTurn);
    socket.receive({ type: "transcript.partial", turnId: secondTurn, text: "Second direction while waiting", revision: 1 });
    await flushVue();
    const preview = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
    assert.notEqual(preview.id, first.messageId);
    assert.equal(preview.text, "Second direction while waiting");
    assert.equal(first.text, "First complete words");
    const frames = socket.sent.filter(frame => typeof frame !== "string").length;
    view.worklets[1].emit(new Float32Array([.2, -.2]));
    assert.equal(socket.sent.filter(frame => typeof frame !== "string").length, frames + 1);
    socket.receive({ type: "transcript.endpoint", turnId: secondTurn, text: preview.text, revision: 1 });
    await flushVue();
    assert.equal(controls(socket).some(control => control.type === "listen.commit" && control.turnId === secondTurn), false,
      "continuous capture never overwrites unresolved A with B");
    assert.equal(deliveries.length, 1);
    receipt.resolve({ ok: true }); await flushVue();
    assert.equal(controls(socket).filter(control => control.type === "listen.commit" && control.turnId === secondTurn).length, 1);
    socket.receive({ type: "transcript.final", turnId: secondTurn, text: preview.text, revision: 1, continuous: true });
    socket.receive({ type: "transcript.reset", turnId: secondTurn, revision: 2 });
    await flushVue();
    assert.deepEqual(deliveries[1], { text: preview.text, messageId: preview.id,
      focus: { projectSlug: "second-project", sessionId: "second-session" } });
    assert.equal(view.voice.activeListenTurnId.value, secondTurn);
    assert.equal(view.media[1].stops, 0);
    if (resume !== "same-session reopen") {
      assert.equal(view.voice.activeSpeechTurnId.value, speechId);
      assert.equal(controls(socket).some(control => control.type === "cancel" && control.turnId === speechId), false);
    }
  });
}


for (const capture of ["new capture", "existing continuous capture"]) {
  test(`holding Talk during pending admission preserves A and safely finishes B from ${capture}`, async t => {
    const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
    const receipt = Promise.withResolvers();
    const deliveries = [];
    view.colleagueProps.submit = (text, details) => {
      deliveries.push({ text, ...details });
      return deliveries.length === 1 ? receipt.promise : Promise.resolve({ ok: true });
    };
    const starting = view.colleague.toggleLive();
    await flushVue(); view.media[0].resolve(); await starting;
    const call = view.colleague;
    const socket = view.sockets[0];
    const turnId = view.voice.activeListenTurnId.value;
    view.colleagueProps.conversation.messages = [{ id: "playing", role: "assistant", text: "Keep this reply playing." }];
    await flushVue();
    const speechId = view.voice.activeSpeechTurnId.value;
    socket.receive({ type: "transcript.partial", turnId, text: "First words", revision: 1 });
    await flushVue();
    if (capture === "new capture") {
      await call.toggleHandsFree();
      socket.receive({ type: "transcript.final", turnId, text: "First words" });
    } else {
      socket.receive({ type: "transcript.endpoint", turnId, text: "First words", revision: 1 });
      await flushVue();
      socket.receive({ type: "transcript.final", turnId, text: "First words", revision: 1, continuous: true });
      socket.receive({ type: "transcript.reset", turnId, revision: 2 });
    }
    await flushVue();
    const first = call.pendingTranscript.value;
    view.colleagueProps.focus = { projectSlug: "held", sessionId: "held" };
    const holding = call.startPushToTalk(); await flushVue();
    assert.equal(call.pushHolding.value, true, "pending admission does not disable hold capture");
    if (capture === "new capture") { view.media[1].resolve(); }
    await holding;
    const secondTurn = view.voice.activeListenTurnId.value;
    socket.receive({ type: "transcript.partial", turnId: secondTurn, text: "Second held words", revision: 3 });
    await flushVue();
    const second = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
    await call.finishPushToTalk();
    assert.equal(call.pendingTranscript.value, first);
    assert.equal(call.microphoneMuted.value, true);
    assert.equal(view.voice.listening.value, true);
    assert.equal(controls(socket).filter(control => control.type === "listen.stop" && control.turnId === secondTurn).length, 0);
    if (capture === "existing continuous capture") {
      await call.startPushToTalk();
      assert.equal(call.microphoneMuted.value, false, "a new hold supersedes the deferred release");
      receipt.resolve({ ok: true }); await flushVue();
      assert.equal(view.voice.listening.value, true, "receipt cannot stop the new explicit hold");
      await call.finishPushToTalk();
    } else { receipt.resolve({ ok: true }); await flushVue(); }
    assert.equal(controls(socket).filter(control => control.type === "listen.stop" && control.turnId === secondTurn).length, 1);
    socket.receive({ type: "transcript.final", turnId: secondTurn, text: "Second held FINAL words" });
    await flushVue();
    assert.deepEqual(deliveries[1], { text: "Second held FINAL words", messageId: second.id,
      focus: { projectSlug: "held", sessionId: "held" } });
    assert.equal(deliveries.length, 2);
    assert.equal(view.voice.activeSpeechTurnId.value, speechId);
    assert.equal(controls(socket).some(control => control.type === "cancel" && control.turnId === speechId), false);
  });
}


test("optional narration settles an unchanged activity tail after 700ms without replay or canonical receipts", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  view.colleagueProps.narration = { turns: [], eligible: true, working: true, vocalizeThinking: true };
  await flushVue();
  view.colleagueProps.narration.turns = [{ turnId: "activity", messages: [{ role: "thinking", messageId: "title", text: "Checking authorization" }] }];
  await flushVue();
  assert.equal(view.sockets.length, 0);
  t.mock.timers.tick(699); await flushVue();
  assert.equal(view.sockets.length, 0);
  t.mock.timers.tick(1); await flushVue();
  const socket = view.sockets[0];
  assert.equal(controls(socket).find(control => control.type === "speak.start").text, "Checking authorization");
  view.colleagueProps.narration.turns = [...view.colleagueProps.narration.turns];
  await flushVue(); t.mock.timers.tick(700); await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1);
  const turnId = view.voice.activeSpeechTurnId.value;
  socket.receive({ type: "speech.start", turnId });
  socket.receive(new Int16Array(22050).buffer);
  socket.receive({ type: "speech.chunk.end", turnId }); await flushVue();
  view.advancePlayback(view.sources[0].startedAt);
  socket.receive({ type: "speech.end", turnId }); await flushVue();
  view.sources[0].finish(); await flushVue();
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "playback"), [], "activity never claims a canonical output identity");
});

test("optional thinking sounds wait 20 seconds and yield to real speech and capture", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  view.colleagueProps.narration = { turns: [], eligible: true, working: true, thinkingSounds: true };
  await flushVue();
  t.mock.timers.tick(19_999); await flushVue();
  assert.equal(view.sockets.length, 0);
  t.mock.timers.tick(1); await flushVue();
  const socket = view.sockets[0];
  const murmur = controls(socket).find(control => control.type === "speak.start");
  assert.equal(murmur.text, "Hmm...");
  t.mock.timers.tick(20_000); await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1, "no overlapping murmur");
  const starting = view.colleague.toggleHandsFree(); await flushVue();
  assert.ok(controls(socket).some(control => control.type === "cancel" && control.turnId === murmur.turnId));
  view.media[0].resolve(); await starting; await flushVue();
  assert.equal(view.voice.listening.value, true);
  t.mock.timers.tick(20_000); await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1);
  view.colleagueProps.conversation.messages = [{ id: "answer", outputId: "actual-answer", role: "assistant", text: "The canonical answer remains full duplex." }];
  await flushVue();
  assert.equal(view.voice.listening.value, true);
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 2);
  assert.equal(view.emitted.some(([kind, event]) => kind === "playback" && event.outputId !== "actual-answer"), false);
});

for (const kind of ["commentary", "thinking"]) {
  test(`spoken ${kind} and answers finish in arrival order without replacing current playback`, async t => {
    const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
    view.colleagueProps.narration = { turns: [], eligible: true, working: true,
      vocalizeInterimTurns: true, vocalizeThinking: true };
    await flushVue();
    const first = { role: kind, messageId: "progress-a", text: "First spoken message." };
    view.colleagueProps.narration.turns = [{ turnId: "work", messages: [first] }];
    await flushVue();
    const socket = view.sockets[0];
    const activity = controls(socket).find(control => control.type === "speak.start");
    socket.receive({ type: "speech.start", turnId: activity.turnId });
    socket.receive(new Int16Array(22050).buffer);
    socket.receive({ type: "speech.end", turnId: activity.turnId });
    await flushVue();
    const firstAudio = view.sources[0];
    view.colleagueProps.narration.turns[0].messages.push({ role: kind, messageId: "progress-b", text: "Second spoken message." });
    await flushVue();
    const answer = { id: "answer", outputId: "canonical-answer", role: "assistant", text: "Third spoken message.", status: "inProgress" };
    view.colleagueProps.conversation.streamingReply = answer;
    await flushVue();
    view.colleagueProps.conversation.streamingReply = { ...answer, status: "completed" };
    await flushVue();
    view.colleagueProps.conversation.messages = [{ ...answer, status: "completed" }];
    view.colleagueProps.conversation.streamingReply = null;
    await flushVue();
    assert.equal(firstAudio.stopped, false, "a new answer must not cancel earlier spoken activity");
    assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1);
    assert.equal(controls(socket).some(control => control.type === "cancel"), false);
    firstAudio.finish();
    await flushVue();
    for (const text of ["Second spoken message.", "Third spoken message.", "Fourth spoken message."]) {
      const active = controls(socket).filter(control => control.type === "speak.start").at(-1);
      assert.equal(active.text, text);
      socket.receive({ type: "speech.start", turnId: active.turnId });
      socket.receive(new Int16Array(22050).buffer);
      socket.receive({ type: "speech.end", turnId: active.turnId });
      await flushVue();
      const audio = view.sources.at(-1);
      if (text === "Third spoken message.") {
        view.colleagueProps.narration.turns[0].messages.push({ role: kind, messageId: "progress-d", text: "Fourth spoken message." });
        await flushVue();
        assert.equal(audio.stopped, false);
      }
      audio.finish();
      await flushVue();
    }
    view.colleagueProps.narration.turns = [...view.colleagueProps.narration.turns];
    view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages];
    await flushVue();
    assert.deepEqual(controls(socket).filter(control => control.type === "speak.start").map(control => control.text),
      ["First spoken message.", "Second spoken message.", "Third spoken message.", "Fourth spoken message."]);
    assert.equal(view.voice.activeSpeechTurnId.value, "");
    assert.equal(controls(socket).some(control => control.type === "cancel"), false);
  });
}


test("optional narration tracks cumulative activity beyond 4000 while preserving the original observed-delta cap", async t => {
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  view.colleagueProps.narration = { turns: [], eligible: true, working: true, vocalizeThinking: true };
  await flushVue();
  const sentence = "A distinct activity sentence. ";
  const text = sentence.repeat(180);
  assert.ok(text.length > 4000);
  assert.equal(splitSpeechText(text, 300).join(" "), text.slice(0, 4000).trim(), "the original splitter caps one observed delta before chunking");
  view.colleagueProps.narration.turns = [{ turnId: "long-work", messages: [{ role: "thinking", messageId: "long", text: "" }] }];
  await flushVue();
  const thought = view.colleagueProps.narration.turns[0].messages[0];
  for (let batch = 1; batch <= 3; ++batch) {
    thought.text = sentence.repeat(batch * 60);
    await flushVue();
    const socket = view.sockets[0];
    const activityChunks = splitSpeechText(sentence.repeat(60), 300);
    for (let index = 0; index < activityChunks.length && view.voice.activeSpeechTurnId.value; ++index) {
      const turnId = view.voice.activeSpeechTurnId.value;
      socket.receive({ type: "speech.start", turnId });
      socket.receive(new Int16Array(22050).buffer);
      for (let chunk = 0; chunk < 6; ++chunk) { socket.receive({ type: "speech.chunk.end", turnId }); await flushVue(); }
      socket.receive({ type: "speech.end", turnId }); await flushVue();
      view.sources.at(-1).finish(); await flushVue();
    }
    assert.equal(view.voice.activeSpeechTurnId.value, "", "each observed activity delta actually drains");
  }
  const spoken = controls(view.sockets[0]).filter(control => ["speak.start", "speak.append"].includes(control.type));
  assert.equal(spoken.map(control => control.text).join(" "), text.trim());
  assert.ok(spoken.every(control => control.text.length <= 300));
  assert.equal(view.voice.activeSpeechTurnId.value, "");
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "playback"), []);
});

test("narration flags, loading, Stop and close retire timers without replaying old activity", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  view.colleagueProps.narration = { turns: [], eligible: true, working: true, vocalizeThinking: false, thinkingSounds: true };
  const narration = view.colleagueProps.narration;
  await flushVue();
  narration.turns = [{ turnId: "work", messages: [{ role: "thinking", messageId: "old", text: "An old unpunctuated title" }] }];
  await flushVue();
  narration.vocalizeThinking = true; await flushVue();
  t.mock.timers.tick(700); await flushVue();
  assert.equal(view.sockets.length, 0, "enabling a flag does not replay its old tail");
  narration.loading = true; await flushVue();
  t.mock.timers.tick(20_000); await flushVue();
  assert.equal(view.sockets.length, 0);
  narration.loading = false; await flushVue();
  t.mock.timers.tick(700); await flushVue();
  assert.equal(view.sockets.length, 0, "history is primed after loading");
  view.colleague.stopSpeech();
  t.mock.timers.tick(20_000); await flushVue();
  assert.equal(view.sockets.length, 0, "Stop cancels the armed murmur");
  await view.colleague.close();
  narration.turns[0].messages.push({ role: "thinking", messageId: "closed", text: "Never speak after close." });
  await flushVue(); t.mock.timers.tick(20_000); await flushVue();
  assert.equal(view.sockets.length, 0);
});

test("live speaker preference hydration uses original sound effects without observer echo or history replay", async t => {
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: false } });
  view.colleagueProps.conversation.messages = [{ id: "history", role: "assistant", text: "Do not replay history." }];
  await flushVue();
  view.colleagueProps.defaults.readAloud = true; await flushVue();
  assert.equal(view.colleague.readAloud.value, true);
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "readAloud"), []);
  assert.equal(view.sockets.length, 0);
  view.colleagueProps.conversation.messages.push({ id: "future", role: "assistant", text: "A future canonical answer." });
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages]; await flushVue();
  const socket = view.sockets[0];
  const turnId = view.voice.activeSpeechTurnId.value;
  view.colleagueProps.defaults.readAloud = false; await flushVue();
  assert.equal(view.colleague.readAloud.value, false);
  assert.ok(controls(socket).some(control => control.type === "cancel" && control.turnId === turnId));
  view.colleagueProps.defaults.readAloud = true; await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1);
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "readAloud"), []);
  await view.colleague.toggleReadAloud();
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "readAloud"), [["readAloud", false]]);
});


test("optional narration retires hidden-page and disabled-kind activity without replay on return", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const document = new EventTarget();
  document.visibilityState = "visible";
  const restore = installGlobals({ document });
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  t.after(restore);
  view.colleagueProps.narration = { turns: [], eligible: true, working: true, vocalizeInterimTurns: true, thinkingSounds: true };
  await flushVue();
  const narration = view.colleagueProps.narration;
  narration.turns = [{ turnId: "work", messages: [{ role: "commentary", messageId: "first", text: "First activity." }] }];
  await flushVue();
  const socket = view.sockets[0];
  const first = view.voice.activeSpeechTurnId.value;
  narration.vocalizeInterimTurns = false; await flushVue();
  assert.ok(controls(socket).some(control => control.type === "cancel" && control.turnId === first));
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  narration.turns[0].messages.push({ role: "commentary", messageId: "hidden", text: "Hidden page activity" });
  await flushVue(); t.mock.timers.tick(20_000); await flushVue();
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  narration.vocalizeInterimTurns = true;
  await flushVue(); t.mock.timers.tick(700); await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1);
  view.unmount();
  t.mock.timers.tick(20_000); await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1, "disposed timers cannot speak later");
});


test("pending preference save fences only speaker changes while capture and sound recovery remain available", async t => {
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  view.colleagueProps.readAloudChangePending = true; await flushVue();
  assert.equal(view.colleague.readAloudChangePending.value, true);
  await view.colleague.toggleReadAloud();
  assert.equal(view.colleague.readAloud.value, true, "no optimistic second preference change while the first is saving");
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "readAloud"), []);
  await view.colleague.enableSound();
  assert.equal(view.colleague.soundPreparing.value, false, "sound recovery is independent of preference writes");
  const starting = view.colleague.toggleHandsFree(); await flushVue();
  view.media[0].resolve(); await starting; await flushVue();
  assert.equal(view.voice.listening.value, true, "a speaker save does not disable the microphone");
  const socket = view.sockets[0];
  const listenId = controls(socket).find(control => control.type === "listen.start").turnId;
  view.colleagueProps.readAloudChangePending = false; await flushVue();
  assert.equal(view.colleague.readAloudChangePending.value, false);
  await view.colleague.toggleReadAloud();
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "readAloud"), [["readAloud", false]]);
  assert.equal(view.voice.listening.value, true);
  assert.equal(controls(socket).some(control => control.type === "cancel" && control.turnId === listenId), false);
});


test("Main narration consumes hidden canonical outputs without playback or replay on return", async t => {
  const document = new EventTarget();
  document.visibilityState = "visible";
  const restore = installGlobals({ document });
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  t.after(restore);
  view.colleagueProps.narration = { turns: [], eligible: true };
  await flushVue();
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  view.colleagueProps.conversation.messages = [{ id: "hidden-final", outputId: "canonical-hidden", role: "assistant", text: "A completed answer observed in another tab." }];
  view.colleagueProps.conversation.streamingReply = { id: "hidden-stream", outputId: "canonical-stream", text: "A new streaming answer while hidden." };
  await flushVue();
  assert.equal(view.sockets.length, 0);
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "playback").map(([, event]) => event), [
    { conversationId: "logical-conversation", outputId: "canonical-hidden", phase: "interrupted", reason: "page-hidden" },
    { conversationId: "logical-conversation", outputId: "canonical-stream", phase: "interrupted", reason: "page-hidden" }
  ]);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages];
  view.colleagueProps.conversation.streamingReply = { ...view.colleagueProps.conversation.streamingReply, status: "completed" };
  await flushVue();
  assert.equal(view.sockets.length, 0, "returning does not replay a hidden final or stream");
  assert.equal(view.emitted.filter(([kind]) => kind === "playback").length, 2);
  view.colleagueProps.conversation.streamingReply = null;
  view.colleagueProps.conversation.messages.push({ id: "visible-next", role: "assistant", text: "A new visible answer." });
  view.colleagueProps.conversation.messages = [...view.colleagueProps.conversation.messages];
  await flushVue();
  assert.equal(controls(view.sockets[0]).find(control => control.type === "speak.start").text, "A new visible answer.");
});


test("Main streaming output first finalized hidden is interrupted once with its original canonical identity", async t => {
  const document = new EventTarget();
  document.visibilityState = "visible";
  const restore = installGlobals({ document });
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  t.after(restore);
  view.colleagueProps.narration = { turns: [], eligible: true };
  view.colleagueProps.conversation.streamingReply = { id: "stream", outputId: "native-output", text: "This explanation begins in the visible tab. " };
  await flushVue();
  const socket = view.sockets[0];
  const turnId = view.voice.activeSpeechTurnId.value;
  socket.receive({ type: "speech.start", turnId });
  socket.receive(new Int16Array(22050).buffer);
  await flushVue();
  view.advancePlayback(view.sources[0].startedAt);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await flushVue();
  assert.equal(view.sources[0].stopped, false, "hiding without capture does not cancel already admitted audio");
  view.colleagueProps.conversation.streamingReply = { id: "stream", outputId: "native-output", status: "completed", text: "This explanation begins in the visible tab. Its final arrives while hidden." };
  await flushVue();
  assert.equal(view.sources[0].stopped, true);
  assert.equal(controls(socket).filter(control => control.type === "cancel" && control.turnId === turnId).length, 1);
  socket.receive({ type: "speech.end", turnId });
  view.sources[0].finish();
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  view.colleagueProps.conversation.messages = [{ id: "stream", outputId: "native-output", role: "assistant", text: view.colleagueProps.conversation.streamingReply.text }];
  view.colleagueProps.conversation.streamingReply = null;
  await flushVue();
  assert.deepEqual(view.emitted.filter(([kind]) => kind === "playback").map(([, event]) => event), [
    { conversationId: "logical-conversation", outputId: "native-output", phase: "started" },
    { conversationId: "logical-conversation", outputId: "native-output", phase: "interrupted", reason: "page-hidden" }
  ]);
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 1);
});


test("Main completed audio already queued while visible drains in a hidden tab without capture", async t => {
  const document = new EventTarget();
  document.visibilityState = "visible";
  const restore = installGlobals({ document });
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  t.after(restore);
  view.colleagueProps.narration = { turns: [], eligible: true };
  view.colleagueProps.conversation.messages = [
    { id: "first", outputId: "first-output", role: "assistant", text: "The first completed answer." },
    { id: "queued", outputId: "queued-output", role: "assistant", text: "The already queued completed answer." }
  ];
  await flushVue();
  const socket = view.sockets[0];
  for (const [index, outputId] of ["first-output", "queued-output"].entries()) {
    const turnId = view.voice.activeSpeechTurnId.value;
    socket.receive({ type: "speech.start", turnId });
    socket.receive(new Int16Array(22050).buffer);
    await flushVue();
    view.advancePlayback(view.sources[index].startedAt);
    if (index === 0) {
      document.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      await flushVue();
      assert.equal(view.sources[0].stopped, false);
    }
    socket.receive({ type: "speech.end", turnId });
    view.sources[index].finish();
    await flushVue();
    assert.deepEqual(view.emitted.filter(([kind, event]) => kind === "playback" && event.outputId === outputId).map(([, event]) => event.phase), ["started", "completed"]);
  }
  assert.equal(controls(socket).some(control => control.type === "cancel"), false);
  assert.equal(controls(socket).filter(control => control.type === "speak.start").length, 2);
});


for (const capture of ["connection", "permission"]) {
  test(`Main hidden tab cancels ${capture} startup and ignores its late completion`, async t => {
    const document = new EventTarget();
    document.visibilityState = "visible";
    const restore = installGlobals({ document });
    const view = mountVoice(t, { colleague: true, autoReady: capture !== "connection" });
    t.after(restore);
    view.colleagueProps.narration = { turns: [], eligible: true };
    await flushVue();
    const starting = view.colleague.toggleHandsFree();
    await flushVue();
    assert.equal(capture === "connection" ? view.colleague.starting.value : view.voice.captureState.value === "opening", true);
    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await flushVue();
    if (capture === "connection") view.sockets[0].ready();
    else view.media[0].resolve();
    await starting;
    await flushVue();
    assert.equal(view.colleague.starting.value, false);
    assert.equal(view.colleague.live.value, false);
    assert.equal(view.voice.listening.value, false);
    assert.equal(view.colleague.pendingTranscript.value, null);
    if (capture === "connection") assert.equal(view.media.length, 0);
    else assert.equal(view.media[0].stops, 1);
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await flushVue();
    assert.equal(view.media.length, capture === "connection" ? 0 : 1, "visible alone cannot restart permission");
    view.unmount();
    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(view.colleague.live.value, false);
  });
}


for (const stage of ["continuous", "committing", "transcribing"]) {
  test(`Main hidden tab retires ${stage} capture without submission and explicit return starts a new identity`, async t => {
    const document = new EventTarget();
    document.visibilityState = "visible";
    const restore = installGlobals({ document });
    const view = mountVoice(t, { colleague: true });
    t.after(restore);
    view.colleagueProps.narration = { turns: [], eligible: true };
    const deliveries = [];
    view.colleagueProps.submit = async (text, options) => { deliveries.push({ text, ...options }); return { ok: true }; };
    await flushVue();
    const starting = view.colleague.toggleHandsFree();
    await flushVue(); view.media[0].resolve(); await starting;
    const socket = view.sockets[0];
    const turnId = view.voice.activeListenTurnId.value;
    socket.receive({ type: "transcript.partial", turnId, text: "Unfinished original words", revision: 1 });
    await flushVue();
    const previous = view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1];
    if (stage === "committing") {
      socket.receive({ type: "transcript.endpoint", turnId, text: previous.text, revision: 1 });
      await flushVue();
      assert.equal(controls(socket).filter(control => control.type === "listen.commit").length, 1);
    } else if (stage === "transcribing") {
      await view.voice.stopListening();
      assert.equal(view.voice.captureState.value, "transcribing");
    }
    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    socket.receive({ type: "transcript.final", turnId, text: "Late cancelled final", revision: 1, continuous: stage !== "transcribing" });
    socket.receive({ type: "transcript.reset", turnId, revision: 2 });
    await flushVue();
    assert.equal(view.media[0].stops, 1);
    assert.equal(view.voice.listening.value, false);
    assert.equal(view.colleague.live.value, false);
    assert.equal(view.colleague.pendingTranscript.value, null);
    assert.deepEqual(deliveries, []);
    assert.equal(controls(socket).filter(control => control.type === "cancel" && control.turnId === turnId).length, 1);
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await flushVue();
    assert.equal(view.media.length, 1);
    view.colleagueProps.focus = { projectSlug: "returned", sessionId: "new-capture" };
    const resumed = view.colleague.toggleHandsFree();
    await flushVue(); view.media[1].resolve(); await resumed;
    const nextTurn = view.voice.activeListenTurnId.value;
    assert.notEqual(nextTurn, turnId);
    socket.receive({ type: "transcript.partial", turnId: nextTurn, text: "Fresh explicit direction", revision: 1 });
    socket.receive({ type: "transcript.endpoint", turnId: nextTurn, text: "Fresh explicit direction", revision: 1 });
    await flushVue();
    const next = view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1];
    assert.notEqual(next.id, previous.id);
    socket.receive({ type: "transcript.final", turnId: nextTurn, text: "Fresh explicit direction", revision: 1, continuous: true });
    await flushVue();
    assert.deepEqual(deliveries, [{ text: "Fresh explicit direction", messageId: next.id, focus: { projectSlug: "returned", sessionId: "new-capture" } }]);
  });
}


for (const admission of ["accepted", "unknown"]) {
  test(`Main hidden capture cancels B while keeping A's ${admission} delivery identity`, async t => {
    const document = new EventTarget();
    document.visibilityState = "visible";
    const restore = installGlobals({ document });
    const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
    t.after(restore);
    view.colleagueProps.narration = { turns: [], eligible: true };
    const receipt = Promise.withResolvers();
    t.after(() => receipt.resolve({ ok: true }));
    const deliveries = [];
    view.colleagueProps.submit = (text, options) => { deliveries.push({ text, ...options }); return receipt.promise; };
    await flushVue();
    const starting = view.colleague.toggleHandsFree();
    await flushVue(); view.media[0].resolve(); await starting;
    const socket = view.sockets[0];
    const turnId = view.voice.activeListenTurnId.value;
    socket.receive({ type: "transcript.partial", turnId, text: "First admitted direction", revision: 1 });
    socket.receive({ type: "transcript.endpoint", turnId, text: "First admitted direction", revision: 1 });
    await flushVue();
    socket.receive({ type: "transcript.final", turnId, text: "First admitted direction", revision: 1, continuous: true });
    socket.receive({ type: "transcript.reset", turnId, revision: 2 });
    await flushVue();
    const pending = view.colleague.pendingTranscript.value;
    const authored = { text: pending.text, messageId: pending.messageId, focus: { ...pending.focus } };
    assert.deepEqual(deliveries, [authored]);
    view.colleagueProps.focus = { projectSlug: "next", sessionId: "next" };
    socket.receive({ type: "transcript.partial", turnId, text: "Newer unsubmitted B", revision: 3 });
    await flushVue();
    const preview = view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1];
    assert.notEqual(preview.id, pending.messageId);
    view.colleagueProps.conversation.messages = [{ id: "answer", outputId: "native-playing", role: "assistant", text: "The exact current answer." }];
    await flushVue();
    const speechId = view.voice.activeSpeechTurnId.value;
    assert.ok(speechId);
    document.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await flushVue();
    assert.equal(view.colleague.pendingTranscript.value, pending);
    assert.equal(view.colleague.sending.value, true);
    assert.equal(view.media[0].stops, 1);
    assert.equal(view.colleague.live.value, false);
    assert.equal(view.voice.activeSpeechTurnId.value, "");
    assert.equal(controls(socket).filter(control => control.type === "cancel" && control.turnId === speechId).length, 1);
    assert.deepEqual(view.emitted.filter(([kind]) => kind === "playback").map(([, event]) => event), [
      { conversationId: "logical-conversation", outputId: "native-playing", phase: "interrupted", reason: "page-hidden" }
    ]);
    socket.receive({ type: "transcript.final", turnId, text: "Cancelled B cannot replace A", revision: 3, continuous: true });
    socket.receive({ type: "transcript.reset", turnId, revision: 4 });
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    if (admission === "accepted") receipt.resolve({ ok: true });
    else receipt.reject(new Error("Native receipt remains unknown; inspect before retry."));
    await flushVue();
    assert.deepEqual(deliveries, [authored], "B neither overwrites nor resubmits A");
    assert.equal(view.colleague.sending.value, false);
    assert.equal(view.media.length, 1, "settling A and returning cannot restart B");
    if (admission === "accepted") assert.equal(view.colleague.pendingTranscript.value, null);
    else {
      assert.equal(view.colleague.pendingTranscript.value, pending);
      assert.deepEqual({ text: pending.text, messageId: pending.messageId, focus: pending.focus }, authored);
      assert.match(view.colleague.error.value, /receipt remains unknown/);
    }
  });
}


test("Main hidden-page policy does not equate ineligible presentation with document hiding", async t => {
  const document = new EventTarget();
  document.visibilityState = "visible";
  const restore = installGlobals({ document });
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  t.after(restore);
  view.colleagueProps.narration = { turns: [], eligible: true };
  await flushVue();
  const starting = view.colleague.toggleHandsFree();
  await flushVue(); view.media[0].resolve(); await starting;
  const turnId = view.voice.activeListenTurnId.value;
  view.colleagueProps.conversation.messages = [{ id: "reply", role: "assistant", text: "Continue this visible explanation." }];
  await flushVue();
  const speechId = view.voice.activeSpeechTurnId.value;
  view.colleagueProps.narration.eligible = false;
  document.dispatchEvent(new Event("visibilitychange"));
  await flushVue();
  assert.equal(view.colleague.live.value, true);
  assert.equal(view.voice.activeListenTurnId.value, turnId);
  assert.equal(view.voice.activeSpeechTurnId.value, speechId);
  assert.equal(view.media[0].stops, 0);
  assert.equal(controls(view.sockets[0]).some(control => control.type === "cancel" && [turnId, speechId].includes(control.turnId)), false);
});


test("Colleague without narration opt-in preserves its original hidden-tab capture and canonical playback", async t => {
  const document = new EventTarget();
  document.visibilityState = "visible";
  const restore = installGlobals({ document });
  const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
  t.after(restore);
  const starting = view.colleague.toggleHandsFree();
  await flushVue(); view.media[0].resolve(); await starting;
  const turnId = view.voice.activeListenTurnId.value;
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  view.colleagueProps.conversation.messages = [{ id: "background", role: "assistant", text: "Existing background Colleague behavior." }];
  await flushVue();
  assert.equal(view.colleague.live.value, true);
  assert.equal(view.voice.listening.value, true);
  assert.equal(view.voice.activeListenTurnId.value, turnId);
  assert.equal(view.media[0].stops, 0);
  assert.equal(controls(view.sockets[0]).find(control => control.type === "speak.start").text, "Existing background Colleague behavior.");
});

for (const order of ["before Pause", "after Pause"]) {
  test(`stale commit ${order} drains and delivers the same paused recording`, async t => {
    const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
    const deliveries = [];
    view.colleagueProps.submit = async (text, details) => { deliveries.push({ text, ...details }); return { ok: true }; };
    const starting = view.colleague.toggleLive();
    await flushVue(); view.media[0].resolve(); await starting;
    const socket = view.sockets[0];
    const turnId = view.voice.activeListenTurnId.value;
    view.colleagueProps.conversation.messages = [{ id: "playing", role: "assistant", text: "Keep this answer playing." }];
    await flushVue();
    const speechId = view.voice.activeSpeechTurnId.value;
    socket.receive({ type: "speech.start", turnId: speechId });
    socket.receive(new Int16Array(22050).buffer);
    await flushVue();
    const playback = view.sources.at(-1);
    assert.ok(playback);
    socket.receive({ type: "transcript.partial", turnId, text: "Give me an update in the mean", revision: 1 });
    socket.receive({ type: "transcript.endpoint", turnId, text: "Give me an update in the mean", revision: 1 });
    await flushVue();
    const captured = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
    assert.deepEqual(controls(socket).filter(control => control.type === "listen.commit"), [{ type: "listen.commit", turnId, revision: 1 }]);
    view.colleagueProps.focus = { projectSlug: "later", sessionId: "later" };
    if (order === "before Pause") {
      socket.receive({ type: "transcript.stale", turnId, revision: 1 });
      await flushVue();
    }
    await view.colleague.toggleHandsFree();
    if (order === "after Pause") socket.receive({ type: "transcript.stale", turnId, revision: 1 });
    await flushVue();
    assert.deepEqual(controls(socket).filter(control => control.type === "listen.stop"), [{ type: "listen.stop", turnId }]);
    assert.equal(view.colleague.microphoneMuted.value, true);
    assert.equal(view.media[0].stops, 1);
    assert.equal(deliveries.length, 0, "stale acknowledgement is not a final transcript or delivery receipt");
    socket.receive({ type: "transcript.final", turnId, text: "Give me an update in the meantime" });
    await flushVue();
    assert.deepEqual(deliveries, [{ text: "Give me an update in the meantime", messageId: captured.id,
      focus: { projectSlug: "example", sessionId: "session-a" } }]);
    socket.receive({ type: "transcript.final", turnId, text: "Duplicate final" });
    await flushVue();
    assert.equal(deliveries.length, 1);
    assert.equal(view.media.length, 1);
    assert.equal(view.voice.activeSpeechTurnId.value, speechId);
    assert.equal(playback.stopped, false);
    assert.equal(controls(socket).some(control => control.type === "cancel" && control.turnId === speechId), false);
  });
}

test("obsolete stale acknowledgement cannot retire a newer paused commit", async t => {
  const view = mountVoice(t, { colleague: true });
  const receipt = Promise.withResolvers();
  const deliveries = [];
  view.colleagueProps.submit = (text, details) => { deliveries.push({ text, ...details }); return receipt.promise; };
  const starting = view.colleague.toggleLive();
  await flushVue(); view.media[0].resolve(); await starting;
  const socket = view.sockets[0];
  const turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.endpoint", turnId, text: "First prefix", revision: 1 });
  await flushVue();
  socket.receive({ type: "transcript.stale", turnId, revision: 1 });
  socket.receive({ type: "transcript.partial", turnId, text: "Complete newer words", revision: 2 });
  socket.receive({ type: "transcript.endpoint", turnId, text: "Complete newer words", revision: 2 });
  await flushVue();
  const captured = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
  assert.deepEqual(controls(socket).filter(control => control.type === "listen.commit"), [
    { type: "listen.commit", turnId, revision: 1 }, { type: "listen.commit", turnId, revision: 2 }
  ]);
  await view.colleague.toggleHandsFree();
  socket.receive({ type: "transcript.stale", turnId, revision: 1 });
  socket.receive({ type: "transcript.final", turnId, text: "Obsolete first words", revision: 1, continuous: true });
  await flushVue();
  assert.equal(controls(socket).filter(control => control.type === "listen.stop").length, 0);
  assert.equal(deliveries.length, 0);
  assert.equal(view.colleague.microphoneMuted.value, true);
  socket.receive({ type: "transcript.final", turnId, text: "Complete newer words", revision: 2, continuous: true });
  socket.receive({ type: "transcript.reset", turnId, revision: 3 });
  await flushVue();
  assert.deepEqual(deliveries, [{ text: "Complete newer words", messageId: captured.id,
    focus: { projectSlug: "example", sessionId: "session-a" } }]);
  assert.equal(controls(socket).filter(control => control.type === "listen.stop").length, 0,
    "the original admission still owns finalization while its receipt is pending");
  receipt.resolve({ ok: true });
  await flushVue();
  assert.deepEqual(controls(socket).filter(control => control.type === "listen.stop"), [{ type: "listen.stop", turnId }]);
  socket.receive({ type: "transcript.final", turnId, text: "" });
  await flushVue();
  assert.equal(deliveries.length, 1);
});


for (const boundary of ["tap Pause", "hold release"]) {
  test(`${boundary} preserves the buffered audio tail while prior admission is pending`, async t => {
    const view = mountVoice(t, { colleague: true, defaults: { readAloud: true } });
    const receipt = Promise.withResolvers();
    const deliveries = [];
    view.colleagueProps.submit = (text, details) => {
      deliveries.push({ text, ...details });
      return deliveries.length === 1 ? receipt.promise : Promise.resolve({ ok: true });
    };
    const starting = view.colleague.toggleLive();
    await flushVue(); view.media[0].resolve(); await starting;
    const call = view.colleague;
    const socket = view.sockets[0];
    const turnId = view.voice.activeListenTurnId.value;
    view.colleagueProps.conversation.messages = [{ id: "playing-tail", role: "assistant", text: "Keep speaking during Pause." }];
    await flushVue();
    const speechId = view.voice.activeSpeechTurnId.value;
    socket.receive({ type: "transcript.endpoint", turnId, text: "First complete words", revision: 1 });
    await flushVue();
    socket.receive({ type: "transcript.final", turnId, text: "First complete words", revision: 1, continuous: true });
    socket.receive({ type: "transcript.reset", turnId, revision: 2 });
    socket.receive({ type: "transcript.partial", turnId, text: "What happened in the mean", revision: 3 });
    await flushVue();
    const second = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
    view.worklets[0].holdFlush = true;
    const framesBefore = socket.sent.filter(frame => typeof frame !== "string").length;
    if (boundary === "hold release") await call.startPushToTalk();
    const finishing = boundary === "tap Pause" ? call.toggleHandsFree() : call.finishPushToTalk();
    assert.equal(call.microphoneMuted.value, true, "input-off feedback is immediate, before any awaited admission");
    assert.equal(view.media[0].track.enabled, false);
    await finishing;
    assert.equal(controls(socket).some(control => control.type === "listen.stop"), false);
    assert.equal(deliveries.length, 1);
    view.colleagueProps.focus = { projectSlug: "unrelated-project", sessionId: "unrelated-session" };
    receipt.resolve({ ok: true });
    await flushVue();
    assert.equal(view.worklets[0].flushRequested, true);
    assert.equal(view.media[0].stops, 0, "capture stays owned until its final PCM drains");
    view.worklets[0].finishFlush(new Float32Array([.4, -.4]));
    await flushVue();
    assert.equal(socket.sent.filter(frame => typeof frame !== "string").length, framesBefore + 1,
      "buffered final sound must reach recognition before listen.stop even after busy Pause");
    assert.equal(typeof socket.sent.at(-2), "object");
    assert.deepEqual(JSON.parse(socket.sent.at(-1)), { type: "listen.stop", turnId });
    assert.equal(view.media[0].stops, 1);
    assert.equal(deliveries.length, 1, "a partial prefix is never submitted");
    socket.receive({ type: "transcript.final", turnId, text: "What happened in the meantime" });
    await flushVue();
    assert.deepEqual(deliveries[1], { text: "What happened in the meantime", messageId: second.id,
      focus: { projectSlug: "example", sessionId: "session-a" } });
    socket.receive({ type: "transcript.final", turnId, text: "Duplicate" });
    await flushVue();
    assert.equal(deliveries.length, 2);
    assert.equal(view.media.length, 1, "final delivery does not reopen a paused microphone");
    assert.equal(call.microphoneMuted.value, true);
    assert.equal(view.voice.activeSpeechTurnId.value, speechId);
    assert.equal(controls(socket).some(control => control.type === "cancel" && control.turnId === speechId), false);
  });
}

for (const finalWords of ["", "Give me an update in the meantime"]) {
  test(`compact microphone Pause preserves active PCM gain through ${finalWords ? "ordinary" : "empty"} final words`, async t => {
    const view = mountVoice(t, { colleague: true, callMode: null, defaults: { readAloud: true } });
    // Observe the original fixture's actual gain nodes without changing its
    // implementation or exposing a production-only test API.
    const audioPrototype = window.AudioContext.prototype;
    const originalCreateGain = audioPrototype.createGain;
    const gains = [];
    audioPrototype.createGain = function () {
      const node = originalCreateGain.call(this);
      gains.push({ context: this, node });
      return node;
    };
    t.after(() => { audioPrototype.createGain = originalCreateGain; });
    const deliveries = [];
    view.colleagueProps.submit = async (text, details) => { deliveries.push({ text, ...details }); return { ok: true }; };
    const starting = view.colleague.toggleHandsFree();
    await flushVue(); view.media[0].resolve(); await starting;
    const captureContext = view.worklets[0].context;
    const socket = view.sockets[0];
    const listenId = view.voice.activeListenTurnId.value;
    const outputId = "pause-gain-output";
    view.colleagueProps.conversation.messages = [{ id: outputId, role: "assistant", text: "Keep this answer speaking." }];
    await flushVue();
    const speechId = view.voice.activeSpeechTurnId.value;
    socket.receive({ type: "speech.start", turnId: speechId });
    socket.receive(new Int16Array(22050).buffer);
    await flushVue();
    const playback = view.sources.at(-1);
    assert.ok(playback, "the test must have real fixture PCM scheduled before Pause");
    const outputGain = gains.find(({ context }) => context !== captureContext);
    assert.ok(outputGain);
    assert.notEqual(outputGain.context, captureContext);
    assert.equal(outputGain.node.gain.value, 1);
    assert.equal(outputGain.context.state, "running");
    if (finalWords) {
      socket.receive({ type: "transcript.partial", turnId: listenId, text: "Give me an update in the mean", revision: 1 });
      await flushVue();
    }
    view.worklets[0].holdFlush = true;
    const pausing = view.colleague.toggleHandsFree();
    assert.equal(view.colleague.microphoneMuted.value, true, "input-off is immediate before the buffered tail drains");
    assert.equal(view.media[0].track.enabled, false);
    await flushVue();
    assert.equal(view.worklets[0].flushRequested, true);
    assert.equal(view.media[0].stops, 0);
    assert.equal(controls(socket).some(control => control.type === "listen.stop"), false);
    assert.equal(outputGain.node.gain.value, 1);
    assert.equal(outputGain.context.state, "running");
    assert.equal(playback.stopped, false);
    assert.equal(view.voice.activeSpeechTurnId.value, speechId);
    view.worklets[0].finishFlush(new Float32Array([.4, -.4]));
    await pausing;
    assert.equal(captureContext.state, "closed", "Pause closes only its drained capture context");
    assert.equal(view.media[0].stops, 1);
    assert.deepEqual(controls(socket).filter(control => control.type === "listen.stop"), [{ type: "listen.stop", turnId: listenId }]);
    socket.receive({ type: "transcript.final", turnId: listenId, text: finalWords });
    await flushVue();
    assert.equal(deliveries.length, finalWords ? 1 : 0);
    if (finalWords) assert.equal(deliveries[0].text, finalWords, "only the full final words are sent");
    assert.equal(view.colleague.pendingTranscript.value, null);
    assert.equal(view.media.length, 1, "final words do not reopen a paused microphone");
    assert.equal(view.colleague.readAloud.value, true);
    assert.equal(outputGain.node.gain.value, 1);
    assert.equal(outputGain.context.state, "running");
    assert.equal(playback.stopped, false);
    assert.equal(view.voice.activeSpeechTurnId.value, speechId);
    assert.equal(controls(socket).some(control => ["cancel", "speak.stop-after"].includes(control.type) && control.turnId === speechId), false);
    socket.receive({ type: "speech.end", turnId: speechId });
    await flushVue();
    assert.equal(view.voice.activeSpeechTurnId.value, speechId, "server speech.end waits for scheduled PCM to drain");
    playback.finish();
    await flushVue();
    assert.equal(view.voice.activeSpeechTurnId.value, "");
    assert.deepEqual(view.emitted.filter(([kind, event]) => kind === "playback" && event.outputId === outputId).map(([, event]) => event.phase), ["started", "completed"]);
    assert.equal(outputGain.node.gain.value, 1);
    assert.equal(outputGain.context.state, "running");
  });
}


for (const boundary of ["endpoint", "Pause"]) {
  test(`captured saved review policy holds the ${boundary} final while preserving playback, UUID, destination and failed retry`, async t => {
    const view = mountVoice(t, { colleague: true, defaults: { readAloud: true, reviewBeforeSend: true } });
    const deliveries = []; let failed = true;
    view.colleagueProps.submit = async (text, details) => {
      deliveries.push({ text, ...details });
      if (failed) throw new Error("Admitted destination unavailable");
      return { ok: true };
    };
    const starting = view.colleague.toggleLive();
    await flushVue(); view.media[0].resolve(); await starting;
    const call = view.colleague, socket = view.sockets[0], turnId = view.voice.activeListenTurnId.value;
    view.colleagueProps.conversation.messages = [{ id: "playing-review", role: "assistant", text: "Keep the original answer playing." }];
    await flushVue();
    const speechId = view.voice.activeSpeechTurnId.value;
    socket.receive({ type: "speech.start", turnId: speechId });
    socket.receive(new Int16Array(22050).buffer); await flushVue();
    const playback = view.sources.at(-1); assert.ok(playback);
    socket.receive({ type: "transcript.partial", turnId, text: "Review my complete direction", revision: 1 });
    await flushVue();
    const authored = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
    view.colleagueProps.defaults = { readAloud: true, reviewBeforeSend: false };
    view.colleagueProps.focus = { projectSlug: "later", sessionId: "later" };
    if (boundary === "endpoint") {
      socket.receive({ type: "transcript.endpoint", turnId, text: authored.text, revision: 1 });
      await flushVue();
      socket.receive({ type: "transcript.final", turnId, text: authored.text, revision: 1, continuous: true });
      socket.receive({ type: "transcript.reset", turnId, revision: 2 });
    } else {
      await call.toggleHandsFree();
      socket.receive({ type: "transcript.final", turnId, text: authored.text });
    }
    await flushVue();
    const pending = call.pendingTranscript.value;
    assert.ok(pending); assert.equal(pending.reviewBeforeSend, true);
    assert.equal(pending.messageId, authored.id);
    assert.deepEqual(pending.focus, { projectSlug: "example", sessionId: "session-a" });
    assert.deepEqual(deliveries, [], "saved edit policy never admits automatic completed words");
    assert.equal(call.holding.value, false); assert.equal(call.sending.value, false);
    assert.equal(playback.stopped, false); assert.equal(view.voice.activeSpeechTurnId.value, speechId);
    assert.equal(controls(socket).some(message => message.type === "cancel" && message.turnId === speechId), false);
    call.editTranscript("Edited exact direction", authored.id);
    await call.deliverTranscript();
    assert.equal(call.pendingTranscript.value.messageId, authored.id);
    failed = false; await call.deliverTranscript(); await flushVue();
    assert.deepEqual(deliveries, [
      { text: "Edited exact direction", messageId: authored.id, focus: { projectSlug: "example", sessionId: "session-a" } },
      { text: "Edited exact direction", messageId: authored.id, focus: { projectSlug: "example", sessionId: "session-a" } }
    ]);
    assert.equal(call.pendingTranscript.value, null);
  });
}

test("continuous daemon reset retains the captured review policy without merging later utterances or policy changes", async t => {
  const view = mountVoice(t, { colleague: true, defaults: { reviewBeforeSend: true } });
  const delivered = [];
  view.colleagueProps.submit = async (text, details) => { delivered.push({ text, ...details }); return { ok: true }; };
  const starting = view.colleague.toggleLive(); await flushVue(); view.media[0].resolve(); await starting;
  const call = view.colleague, socket = view.sockets[0], turnId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId, text: "First review", revision: 1 });
  socket.receive({ type: "transcript.endpoint", turnId, text: "First review", revision: 1 }); await flushVue();
  const first = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
  view.colleagueProps.defaults = { reviewBeforeSend: false };
  socket.receive({ type: "transcript.final", turnId, text: first.text, revision: 1, continuous: true });
  socket.receive({ type: "transcript.reset", turnId, revision: 2 }); await flushVue();
  assert.equal(call.pendingTranscript.value.reviewBeforeSend, true); assert.deepEqual(delivered, []);
  await call.deliverTranscript(); await flushVue();
  socket.receive({ type: "transcript.partial", turnId, text: "Second separate review", revision: 3 });
  socket.receive({ type: "transcript.endpoint", turnId, text: "Second separate review", revision: 3 }); await flushVue();
  const second = view.emitted.filter(([name]) => name === "transcript").at(-1)[1];
  socket.receive({ type: "transcript.final", turnId, text: second.text, revision: 3, continuous: true });
  socket.receive({ type: "transcript.reset", turnId, revision: 4 }); await flushVue();
  assert.notEqual(second.id, first.id); assert.equal(call.pendingTranscript.value.messageId, second.id);
  assert.equal(call.pendingTranscript.value.text, "Second separate review");
  assert.equal(call.pendingTranscript.value.reviewBeforeSend, true); assert.equal(delivered.length, 1);
  await call.close();
  socket.receive({ type: "transcript.final", turnId, text: "Retired words", revision: 3, continuous: true });
  await flushVue(); assert.equal(delivered.length, 1, "retired endpoint completion cannot admit words");
});


test("active Pause and fresh restart keep the saved review default without disabling input, and a changed default applies to the next capture", async t => {
  const profile = vue.reactive({ sendMode: "edit" });
  const view = mountVoice(t, { colleague: true, defaults: {
    get reviewBeforeSend() { return profile.sendMode === "edit"; }
  } });
  const deliveries = [];
  view.colleagueProps.submit = async (text, details) => { deliveries.push({ text, ...details }); return { ok: true }; };
  const call = view.colleague;
  const start = call.toggleLive(); await flushVue(); view.media[0].resolve(); await start;
  const socket = view.sockets[0], originalListen = view.voice.activeListenTurnId.value;
  await call.toggleHandsFree();
  assert.equal(call.microphoneMuted.value, true);
  socket.receive({ type: "transcript.final", turnId: originalListen, text: "" }); await flushVue();
  assert.equal(call.pendingTranscript.value, null);
  const restarting = call.toggleHandsFree(); await flushVue();
  assert.equal(view.media.length, 2, "the original active microphone can restart; no readiness gate or disabled input");
  view.media[1].resolve(); await restarting;
  const restarted = view.voice.activeListenTurnId.value;
  assert.notEqual(restarted, originalListen);
  socket.receive({ type: "transcript.partial", turnId: restarted, text: "Review after restart", revision: 1 });
  socket.receive({ type: "transcript.endpoint", turnId: restarted, text: "Review after restart", revision: 1 }); await flushVue();
  socket.receive({ type: "transcript.final", turnId: restarted, text: "Review after restart", revision: 1, continuous: true });
  socket.receive({ type: "transcript.reset", turnId: restarted, revision: 2 }); await flushVue();
  assert.equal(call.pendingTranscript.value.reviewBeforeSend, true); assert.deepEqual(deliveries, []);
  await call.deliverTranscript(); await flushVue(); assert.equal(deliveries.length, 1);
  await call.cancelRecording(); profile.sendMode = "immediately";
  const fresh = call.toggleHandsFree(); await flushVue();
  assert.equal(view.media.length, 3); view.media[2].resolve(); await fresh;
  const immediate = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId: immediate, text: "Explicit immediate direction", revision: 1 });
  socket.receive({ type: "transcript.endpoint", turnId: immediate, text: "Explicit immediate direction", revision: 1 }); await flushVue();
  socket.receive({ type: "transcript.final", turnId: immediate, text: "Explicit immediate direction", revision: 1, continuous: true });
  socket.receive({ type: "transcript.reset", turnId: immediate, revision: 2 }); await flushVue();
  assert.equal(deliveries.length, 2, "the existing immediate default still automatically delivers completed words");
  assert.equal(deliveries[1].text, "Explicit immediate direction");
});


test("discarding an interrupted review allows fresh Talk without resubmitting stale partial words, while active capture and transcription remain guarded", async t => {
  const view = mountVoice(t, { colleague: true });
  const call = view.colleague, delivered = [];
  view.colleagueProps.submit = async (text, details) => { delivered.push({ text, ...details }); return { ok: true }; };
  const starting = call.toggleHandsFree(); await flushVue();
  view.media[0].resolve(); await starting;
  const socket = view.sockets[0], originalListen = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId: originalListen, text: "Sation", revision: 1 });
  await flushVue();
  assert.equal(call.callModeBusy.value, true, "active partial words still protect the current recording");
  await call.changeCallMode("push-to-talk");
  assert.equal(call.callMode.value, "hands-free");
  await view.voice.stopListening(); await flushVue();
  assert.equal(view.voice.captureState.value, "transcribing");
  assert.equal(call.callModeBusy.value, true, "the final interpretation remains capture-owned");
  await call.changeCallMode("push-to-talk");
  assert.equal(call.callMode.value, "hands-free");
  socket.close(); await flushVue();
  assert.equal(view.voice.captureState.value, "idle");
  assert.equal(call.pendingTranscript.value.text, "Sation");
  assert.equal(call.callModeBusy.value, true, "the retained unsent review remains protected");
  const messageId = call.pendingTranscript.value.messageId;
  assert.equal(await call.beginTranscriptEdit(messageId), true);
  call.editTranscript("", messageId);
  assert.equal(call.pendingTranscript.value.messageId, messageId);
  assert.equal(call.pendingTranscript.value.text, "");
  call.editTranscript("Corrected unsent words", messageId);
  assert.equal(call.pendingTranscript.value.messageId, messageId);
  assert.equal(await call.takeTranscript(messageId), true, "the original Discard path resolves only this unsent review");
  assert.equal(call.pendingTranscript.value, null);
  assert.deepEqual(delivered, []);
  const restarting = call.toggleHandsFree(); await flushVue();
  assert.equal(view.media.length, 2, "normal Talk starts a fresh capture after the interrupted review is resolved");
  view.media[1].resolve(); await restarting;
  const freshListen = view.voice.activeListenTurnId.value;
  assert.notEqual(freshListen, originalListen);
  const listenStarts = view.sockets.flatMap(controls).filter(control => control.type === "listen.start");
  assert.equal(listenStarts.length, 2);
  assert.equal(listenStarts.at(-1).turnId, freshListen);
  assert.deepEqual(delivered, [], "discarded or stale words cannot become a new request");
});


test("an interrupted endpoint commitment retains usable review controls and rejects late final/reset replay", async t => {
  const view = mountVoice(t, { colleague: true });
  const call = view.colleague, deliveries = [];
  view.colleagueProps.submit = async (text, details) => { deliveries.push({ text, ...details }); return { ok: true }; };
  const starting = call.toggleHandsFree(); await flushVue();
  view.media[0].resolve(); await starting;
  const socket = view.sockets[0], listenId = view.voice.activeListenTurnId.value;
  socket.receive({ type: "transcript.partial", turnId: listenId, text: "Complete captured direction", revision: 12 });
  await flushVue();
  const original = view.emitted.filter(([kind]) => kind === "transcript").at(-1)[1];
  socket.receive({ type: "transcript.endpoint", turnId: listenId, text: original.text, revision: 12 });
  await flushVue();
  assert.equal(controls(socket).filter(message => message.type === "listen.commit").length, 1);
  assert.equal(call.canTakeTranscript(original.id), false, "a healthy endpoint commitment still protects its identity");
  // Both normal transport events arrive before Vue flushes their observers.
  // Capture interruption wins the queued final observer, as in the mounted failure.
  socket.receive({ type: "transcript.final", turnId: listenId, text: "Complete captured direction.", revision: 12, continuous: true });
  socket.receive({ type: "error", turnId: listenId, message: "Voice connection was interrupted." });
  await flushVue();
  const pending = call.pendingTranscript.value;
  assert.equal(view.voice.captureState.value, "idle");
  assert.equal(call.live.value, false);
  assert.equal(pending.messageId, original.id);
  assert.equal(pending.text, "Complete captured direction.");
  assert.equal(pending.reviewBeforeSend, true);
  assert.deepEqual(pending.focus, { projectSlug: "example", sessionId: "session-a" });
  assert.deepEqual(deliveries, [], "interruption never automatically admits retained words");
  assert.equal(call.canTakeTranscript(original.id), true, "the interrupted commitment no longer strands Send, Edit or Discard");
  assert.equal(await call.beginTranscriptEdit("wrong-recording"), false);
  assert.equal(await call.beginTranscriptEdit(original.id), true);
  call.editTranscript("", original.id);
  socket.receive({ type: "transcript.final", turnId: listenId, text: "Late words must not replace the review", revision: 12, continuous: true });
  socket.receive({ type: "transcript.reset", turnId: listenId, revision: 13 });
  await flushVue();
  assert.equal(call.pendingTranscript.value.messageId, original.id);
  assert.equal(call.pendingTranscript.value.text, "");
  assert.deepEqual(deliveries, []);
  call.editTranscript("Reviewed direction only", original.id);
  await call.deliverTranscript(); await flushVue();
  assert.deepEqual(deliveries, [{ text: "Reviewed direction only", messageId: original.id,
    focus: { projectSlug: "example", sessionId: "session-a" } }]);
  assert.equal(call.pendingTranscript.value, null);
  assert.equal(view.media.length, 1, "manual review does not silently restart an interrupted microphone");
  socket.receive({ type: "transcript.final", turnId: listenId, text: original.text, revision: 12, continuous: true });
  socket.receive({ type: "transcript.reset", turnId: listenId, revision: 13 });
  await flushVue();
  assert.equal(deliveries.length, 1, "late final/reset cannot replay the reviewed request");
  const restarting = call.toggleHandsFree(); await flushVue();
  assert.equal(view.media.length, 2); view.media[1].resolve(); await restarting;
  const freshId = view.voice.activeListenTurnId.value, freshSocket = view.sockets.at(-1);
  freshSocket.receive({ type: "transcript.partial", turnId: freshId, text: "Discard this separate direction", revision: 1 });
  freshSocket.receive({ type: "transcript.endpoint", turnId: freshId, text: "Discard this separate direction", revision: 1 });
  await flushVue();
  freshSocket.receive({ type: "error", turnId: freshId, message: "Voice connection was interrupted." });
  await flushVue();
  const discarded = call.pendingTranscript.value.messageId;
  assert.notEqual(discarded, original.id);
  assert.equal(await call.takeTranscript(discarded), true, "normal Discard also resolves an interrupted commitment");
  assert.equal(call.pendingTranscript.value, null);
  assert.equal(deliveries.length, 1);
});

test("a bounded native first-audio job survives cold preparation but PCM restores the original stall guard", async t => {
  let now = 1000, heartbeat;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", callback => { heartbeat = callback; return 0; });
  const view = mountVoice(t, { speechEnabled: true });
  await view.speak("Cold native phrase", "cold-native");
  const socket = view.sockets[0];
  socket.receive({ type: "speech.start", turnId: "cold-native" });
  socket.receive({ type: "speech.segment.start", turnId: "cold-native", segmentIndex: 0, synthesisTimeoutMs: 120000 });
  for (let step = 0; step < 8; step += 1) {
    now += 4000; socket.receive({ type: "pong" }); heartbeat();
  }
  assert.equal(view.voice.activeSpeechTurnId.value, "cold-native", "a healthy bounded cold job is not cancelled at 20 seconds");
  socket.receive(new Int16Array([100, 200]).buffer);
  await flushVue();
  assert.equal(view.buffers.length, 1);
  for (let step = 0; step < 6; step += 1) {
    now += 4000;
    socket.receive({ type: "speech.segment.start", turnId: "cold-native", segmentIndex: 0, synthesisTimeoutMs: 120000 });
    socket.receive({ type: "pong" }); heartbeat();
  }
  assert.match(view.voice.error.value, /Speech generation stalled/);
  assert.equal(socket.readyState, 3, "duplicate metadata cannot extend a post-PCM silent gap");
});

test("duplicate and older segment budgets cannot prolong a bounded native job", async t => {
  let now = 1000, heartbeat;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", callback => { heartbeat = callback; return 0; });
  const view = mountVoice(t, { speechEnabled: true });
  await view.speak("Native phrase that never finishes", "bounded-native");
  const socket = view.sockets[0];
  socket.receive({ type: "speech.start", turnId: "bounded-native" });
  socket.receive({ type: "speech.segment.start", turnId: "bounded-native", segmentIndex: 1, synthesisTimeoutMs: 120000 });
  for (let step = 0; step < 31; step += 1) {
    now += 4000;
    socket.receive({ type: "speech.segment.start", turnId: "bounded-native", segmentIndex: step % 2, synthesisTimeoutMs: 120000 });
    socket.receive({ type: "speech.segment.start", turnId: "retired", segmentIndex: step + 2, synthesisTimeoutMs: 120000 });
    socket.receive({ type: "pong" }); heartbeat();
  }
  assert.match(view.voice.error.value, /Speech generation stalled/);
  assert.equal(socket.readyState, 3);
});

test("chunk completion restores queued-wait policy and a new acquired phrase gets its own bounded allowance", async t => {
  let now = 1000, heartbeat;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", callback => { heartbeat = callback; return 0; });
  const view = mountVoice(t, { speechEnabled: true });
  await view.voice.speak("First phrase", "phrases", { stream: true });
  assert.equal(view.voice.appendSpeech("Second phrase"), true);
  const socket = view.sockets[0];
  socket.receive({ type: "speech.start", turnId: "phrases" });
  socket.receive({ type: "speech.segment.start", turnId: "phrases", segmentIndex: 0, synthesisTimeoutMs: 120000 });
  now += 4000;
  socket.receive({ type: "speech.chunk.end", turnId: "phrases" });
  for (let step = 0; step < 4; step += 1) {
    now += 4000; socket.receive({ type: "pong" }); heartbeat();
  }
  socket.receive({ type: "speech.segment.start", turnId: "phrases", segmentIndex: 1, synthesisTimeoutMs: 120000 });
  for (let step = 0; step < 8; step += 1) {
    now += 4000; socket.receive({ type: "pong" }); heartbeat();
  }
  assert.equal(view.voice.activeSpeechTurnId.value, "phrases");
  socket.receive({ type: "speech.chunk.end", turnId: "phrases" });
  assert.equal(view.voice.appendSpeech("Third phrase waiting for the queue"), true);
  for (let step = 0; step < 6; step += 1) {
    now += 4000; socket.receive({ type: "pong" }); heartbeat();
  }
  assert.match(view.voice.error.value, /Speech generation stalled/, "completed chunks do not leave a 120-second queue allowance behind");
});

test("invalid synthesis budgets and malformed or retired segments retain the original generic deadline", async t => {
  const frames = [
    { segmentIndex: 0 },
    { segmentIndex: 0, synthesisTimeoutMs: "120000" },
    { segmentIndex: 0, synthesisTimeoutMs: 120001 },
    { segmentIndex: 0, synthesisTimeoutMs: 20000.5 },
    { segmentIndex: 0, synthesisTimeoutMs: -1 },
    { segmentIndex: -1, synthesisTimeoutMs: 120000 },
    { segmentIndex: 0.5, synthesisTimeoutMs: 120000 },
    { segmentIndex: 0, synthesisTimeoutMs: 120000, turnId: "retired" }
  ];
  for (const [index, fields] of frames.entries()) await t.test(`invalid segment ${index}`, async child => {
    let now = 1000, heartbeat;
    child.mock.method(Date, "now", () => now);
    child.mock.method(globalThis, "setInterval", callback => { heartbeat = callback; return 0; });
    const view = mountVoice(child, { speechEnabled: true });
    await view.speak("Generic phrase", "generic");
    const socket = view.sockets[0];
    socket.receive({ type: "speech.start", turnId: "generic" });
    socket.receive({ type: "speech.segment.start", turnId: "generic", ...fields });
    for (let step = 0; step < 6; step += 1) {
      now += 4000; socket.receive({ type: "pong" }); heartbeat();
    }
    assert.match(view.voice.error.value, /Speech generation stalled/);
    assert.equal(socket.readyState, 3);
  });
});

test("a native first-audio allowance preserves connection liveness and Stop's next-turn default", async t => {
  for (const control of ["missing-pong", "stop"]) await t.test(control, async child => {
    let now = 1000, heartbeat;
    child.mock.method(Date, "now", () => now);
    child.mock.method(globalThis, "setInterval", callback => { heartbeat = callback; return 0; });
    const view = mountVoice(child, { speechEnabled: true });
    await view.speak("Bounded cold native phrase", "cancelled-native");
    const socket = view.sockets[0];
    socket.receive({ type: "speech.start", turnId: "cancelled-native" });
    socket.receive({ type: "speech.segment.start", turnId: "cancelled-native", segmentIndex: 0, synthesisTimeoutMs: 120000 });
    if (control === "missing-pong") {
      now += 16000; heartbeat();
      assert.match(view.voice.error.value, /connection was interrupted/);
    } else {
      view.voice.stopSpeaking();
      assert.equal(view.voice.activeSpeechTurnId.value, "");
      assert.ok(socket.sent.some(raw => JSON.parse(raw).type === "cancel" && JSON.parse(raw).turnId === "cancelled-native"));
      await view.speak("Next generic answer", "next-generic");
      socket.receive({ type: "speech.start", turnId: "next-generic" });
      socket.receive({ type: "speech.segment.start", turnId: "cancelled-native", segmentIndex: 1, synthesisTimeoutMs: 120000 });
      for (let step = 0; step < 6; step += 1) {
        now += 4000; socket.receive({ type: "pong" }); heartbeat();
      }
      assert.match(view.voice.error.value, /Speech generation stalled/);
    }
    assert.equal(socket.readyState, 3);
  });
});

test("voice refuses a socket address that is not a path on the application's own server", async (t) => {
  const socketPath = vue.ref("");
  const view = mountVoice(t, { voiceOptions: { socketPath: () => socketPath.value } });
  for (const address of ["ws://other.example/voice", "//other.example/voice"]) {
    socketPath.value = address;
    await assert.rejects(view.voice.connect(), {
      name: "TypeError",
      message: "Voice requires a server path such as /api/conversations/:id/voice."
    });
  }
  assert.deepEqual(view.sockets, []);
  assert.deepEqual(view.tickets, []);
});

test("voice ends the connection when the microphone falls behind the socket", async (t) => {
  const view = mountVoice(t);
  const starting = view.start();
  await flushVue();
  view.media[0].resolve();
  assert.deepEqual(await starting, { value: true });
  const socket = view.sockets[0];
  view.worklets[0].emit(new Float32Array([0.1]));
  assert.equal(socket.sent.filter(item => typeof item !== "string").length, 1);
  socket.bufferedAmount = 32 * 1024 + 1;
  view.worklets[0].emit(new Float32Array([0.2]));
  assert.equal(socket.sent.filter(item => typeof item !== "string").length, 1, "the frame that fell behind is not sent");
  assert.equal(view.voice.error.value,
    "The microphone connection fell behind. Review the unfinished recording before sending.");
  assert.equal(view.voice.state.value, "error");
  assert.equal(view.voice.ready.value, false);
  assert.equal(view.voice.listening.value, false);
  assert.equal(socket.readyState, 3);
  await until(() => view.media[0].stops === 1, "the microphone is released once the connection ends");
});
