import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import standInPackage from "../../assistant-voice/package.json" with { type: "json" };
import { createVoiceClientToken, readVoiceServiceCatalogue, voiceTokenSha256 } from "@jskit-ai/assistant-voice/server";
import { createStandInSpeechEngine } from "@jskit-ai/assistant-voice/stand-in";
import { argumentMap, runVoiceCli } from "../src/cli.js";
import { defaultWorkerCount } from "../src/sherpaSpeechEngine.js";

// runVoiceCli reads every JSKIT_VOICE_* setting from process.env: the shell's own
// values (a JSKIT_VOICE_HOST, a JSKIT_VOICE_CONFIG) must not steer these tests.
const shellVoiceSettings = {};
before(() => {
  for (const name of Object.keys(process.env).filter(key => key.startsWith("JSKIT_VOICE_"))) {
    shellVoiceSettings[name] = process.env[name];
    delete process.env[name];
  }
});
after(() => {
  for (const name of Object.keys(process.env).filter(key => key.startsWith("JSKIT_VOICE_"))) delete process.env[name];
  Object.assign(process.env, shellVoiceSettings);
});

async function captureStdout(work) {
  const write = process.stdout.write;
  let written = "";
  process.stdout.write = chunk => { written += String(chunk); return true; };
  try { await work(); } finally { process.stdout.write = write; }
  return written;
}

test("the voice CLI has no signing key or token command", async () => {
  const help = await captureStdout(() => runVoiceCli(["help"]));
  assert.match(help, /serve --models-root PATH --credentials-file PATH \[--hotwords-file PATH\] \[--spellings-file PATH\]/u);
  assert.match(help, /--workers N/u);
  for (const option of ["--stt-threads N", "--stt-active-paths N", "--tts-threads N", "--retain-downloads 1", "--archive-seed-root PATH"]) {
    assert.ok(help.includes(option), `help lists ${option}`);
  }
  assert.doesNotMatch(help, /key-file|token|tenant/u);
  await assert.rejects(runVoiceCli(["token", "--key-file", "/run/key", "--tenant", "app"]), /Unknown voice command: token/u);
});

test("serve requires a credentials file before it loads an engine", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-voice-cli-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await assert.rejects(runVoiceCli(["serve", "--models-root", root], {
    createEngine: () => assert.fail("No engine loads without credentials.")
  }), /requires --credentials-file/u);
});

test("serve refuses a hotwords or spellings file it cannot read, naming the file and line, before it loads an engine", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-voice-cli-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const spellingsFile = path.join(root, "spellings.txt");
  await writeFile(spellingsFile, "vibe sixty four => Vibe64\nmerc = Merc\n");
  const hotwordsFile = path.join(root, "hotwords.txt");
  await writeFile(hotwordsFile, "Mercbot\nVibe64.com\n");
  const serve = extra => runVoiceCli(["serve", "--models-root", root, "--credentials-file", path.join(root, "credentials.json"), ...extra], {
    createEngine: () => assert.fail("No engine loads with a bad hotwords or spellings file.")
  });
  await assert.rejects(serve(["--spellings-file", spellingsFile]),
    { name: "TypeError", message: `${spellingsFile}: Spellings line 2 must read "spoken phrase => Written form".` });
  await assert.rejects(serve(["--hotwords-file", hotwordsFile]), {
    name: "TypeError",
    message: `${hotwordsFile}: Hotwords line 2: Hotword "Vibe64.com": "." is not allowed; a hotword is 1 to 100 letters, digits, apostrophes and spaces, with an optional " :SCORE".`
  });
  assert.throws(() => createStandInSpeechEngine({ hotwords: ["Vibe64.com"] }), /^TypeError: Hotword "Vibe64\.com": "\." is not allowed/u,
    "the stand-in refuses a hotword as the native engine does");
});

test("serve refuses a count that is not a whole number of at least 1, naming its option, before it loads an engine", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-voice-cli-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const serve = extra => runVoiceCli(["serve", "--models-root", root, "--credentials-file", path.join(root, "credentials.json"), ...extra], {
    createEngine: () => assert.fail("No engine loads with a refused count.")
  });
  for (const [option, value] of [["--workers", "0"], ["--stt-threads", "abc"], ["--tts-threads", "2.5"], ["--max-connections", "-1"]]) {
    await assert.rejects(serve([option, value]), { name: "TypeError", message: `${option} must be a whole number of at least 1, not "${value}".` });
  }
  for (const value of ["80x", "-1", "65536"]) {
    await assert.rejects(serve(["--port", value]),
      { name: "TypeError", message: `--port must be a whole number from 0 to 65535, 0 letting the system choose, not "${value}".` });
  }
});

test("serve treats an empty count environment variable as unset, and refuses a malformed one, naming its option", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-voice-cli-"));
  t.after(async () => {
    for (const name of ["JSKIT_VOICE_PORT", "JSKIT_VOICE_WORKERS", "JSKIT_VOICE_STT_THREADS", "JSKIT_VOICE_TTS_THREADS"]) delete process.env[name];
    await rm(root, { force: true, recursive: true });
  });
  let engineOptions;
  const serve = () => runVoiceCli(["serve", "--models-root", root, "--credentials-file", path.join(root, "credentials.json")], {
    createEngine: options => { engineOptions = options; throw new Error("Engine options captured."); }
  });
  Object.assign(process.env, { JSKIT_VOICE_PORT: "", JSKIT_VOICE_WORKERS: "", JSKIT_VOICE_STT_THREADS: "", JSKIT_VOICE_TTS_THREADS: "" });
  await assert.rejects(serve(), /Engine options captured/u);
  assert.equal(engineOptions.recognizerThreads, 1);
  assert.equal(engineOptions.synthesizerThreads, 1);
  assert.equal(engineOptions.recognitionWorkers, defaultWorkerCount());
  process.env.JSKIT_VOICE_TTS_THREADS = "abc";
  await assert.rejects(serve(), { name: "TypeError", message: '--tts-threads must be a whole number of at least 1, not "abc".' });
});

test("serve runs the real daemon on a host's engine, with its credentials file, hotwords, spellings and worker counts", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-voice-cli-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const token = createVoiceClientToken();
  const credentialsFile = path.join(root, "credentials.json");
  await writeFile(credentialsFile, JSON.stringify({
    schema: "jskit.assistant-voice.credentials.v1",
    clients: { "lnk_test": { tokenSha256: [voiceTokenSha256(token)] } }
  }));
  const hotwordsFile = path.join(root, "hotwords.txt");
  await writeFile(hotwordsFile, "# Product words\nMercbot\n\nVIBE SIXTY FOUR :2\n");
  const spellingsFile = path.join(root, "spellings.txt");
  await writeFile(spellingsFile, "# Product spellings\nvibe sixty four => Vibe64\nmerc => Merc\nj s kit => J.S. Kit\n");
  let engineOptions;
  let engine;
  let service;
  const output = await captureStdout(async () => {
    service = await runVoiceCli([
      "serve", "--models-root", root, "--credentials-file", credentialsFile, "--hotwords-file", hotwordsFile, "--spellings-file", spellingsFile,
      "--port", "0", "--workers", "3", "--synthesis-workers", "2"
    ], {
      createEngine: options => {
        engineOptions = options;
        engine = createStandInSpeechEngine({ ...options, recognizedText: "MERC BUILT VIBE SIXTY FOUR WITH J S KIT" });
        return engine;
      }
    });
  });
  t.after(() => service.close());
  const { port } = service.address;
  assert.ok(Number.isInteger(port) && port > 0, "--port 0 lets the system choose a port, which the service returns");
  assert.deepEqual(engineOptions.hotwords, ["MERCBOT", "VIBE SIXTY FOUR :2"]);
  assert.deepEqual(engineOptions.spellings, { "vibe sixty four": "Vibe64", merc: "Merc", "j s kit": "J.S. Kit" });
  const listening = engine.createListeningSession();
  listening.acceptPcm(Buffer.alloc(320));
  assert.equal(listening.finish(), "Merc built Vibe64 with J.S. Kit", "the host's spellings write what is heard, its own winning over JSKIT's");
  assert.equal(engineOptions.recognitionWorkers, 3);
  assert.equal(engineOptions.synthesisWorkers, 2);
  assert.equal(engineOptions.modelsRoot, root);
  assert.match(output, new RegExp(`Assistant voice ready on 127\\.0\\.0\\.1:${port}`, "u"));
  const loaded = output.split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(record => record?.type === "voice.credentials");
  assert.deepEqual(loaded.clientsAdded, ["lnk_test"], "the credentials load is logged on standard output");
  const health = await fetch(`http://127.0.0.1:${port}/health`).then(response => response.json());
  assert.equal(health.ok, true);
  assert.equal(health.versions["@jskit-ai/assistant-voice/stand-in"], standInPackage.version, "health shows a stand-in engine runs");
  const catalogue = await readVoiceServiceCatalogue({ available: true, endpoint: `ws://127.0.0.1:${port}/v1/voice`, token });
  assert.deepEqual(catalogue.recognitionModels, [{ id: "stand-in", hotwords: 2, spellings: 43 }]);
  await service.close();
  // A new connection, not fetch's kept-alive one, which fails as the service closes it whether or not it still listens.
  await assert.rejects(new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => { socket.destroy(); resolve(); });
    socket.once("error", reject);
  }), { code: "ECONNREFUSED" }, "nothing listens once the service closes");
});

test("the arguments are --name value pairs after the command, and anything else is refused", () => {
  assert.deepEqual(argumentMap(["serve", "--port", "3092", "--host", "0.0.0.0"]), {
    command: "serve",
    options: { port: "3092", host: "0.0.0.0" }
  });
  assert.deepEqual(argumentMap([]), { command: "help", options: {} });
  assert.throws(() => argumentMap(["serve", "models"]), { message: "Unexpected argument: models." });
  assert.throws(() => argumentMap(["serve", "--port"]), { message: "Missing value for --port." });
  assert.throws(() => argumentMap(["serve", "--port", "--host", "0.0.0.0"]), { message: "Missing value for --port." });
});

test("prepare refuses a pack it does not know, naming the packs it has", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-voice-cli-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await assert.rejects(runVoiceCli(["prepare", "--models-root", root, "--pack", "whisper"]), {
    message: "Choose --pack cori, piper, kitten, piper-kitten, kokoro, kokoro-q8f16 or piper-kitten-kokoro-q8f16, or supply --sources-file for your own model pack."
  });
});

test("serve reads its configuration from --config or JSKIT_VOICE_CONFIG, refuses a named file that is missing, and its recognitionVocabulary replaces the host's", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-voice-cli-"));
  t.after(async () => {
    delete process.env.JSKIT_VOICE_CONFIG;
    await rm(root, { force: true, recursive: true });
  });
  let engineOptions;
  const serve = (extra = []) => runVoiceCli(["serve", "--models-root", root, "--credentials-file", path.join(root, "credentials.json"), ...extra], {
    recognitionVocabulary: { "jay ess kit": "JSKIT" },
    createEngine: options => { engineOptions = options; throw new Error("Engine options captured."); }
  });
  const missing = path.join(root, "missing.json");
  await assert.rejects(serve(["--config", missing]), { code: "ENOENT", path: missing });
  process.env.JSKIT_VOICE_CONFIG = missing;
  await assert.rejects(serve(), { code: "ENOENT", path: missing });
  delete process.env.JSKIT_VOICE_CONFIG;

  await assert.rejects(serve(), /Engine options captured/u);
  assert.deepEqual(engineOptions.configuration, { recognitionVocabulary: { "jay ess kit": "JSKIT" } },
    "with no speech.json and no --config, the host's vocabulary stands");

  const configFile = path.join(root, "voice.json");
  await writeFile(configFile, JSON.stringify({ recognitionVocabulary: { "vibe sixty four": "Vibe64" }, outputSampleRate: 22050 }));
  await assert.rejects(serve(["--config", configFile]), /Engine options captured/u);
  assert.deepEqual(engineOptions.configuration, { recognitionVocabulary: { "vibe sixty four": "Vibe64" }, outputSampleRate: 22050 });
  process.env.JSKIT_VOICE_CONFIG = configFile;
  engineOptions = null;
  await assert.rejects(serve(), /Engine options captured/u);
  assert.deepEqual(engineOptions.configuration.recognitionVocabulary, { "vibe sixty four": "Vibe64" });
});

test("serve closes the engine it loaded when the service cannot start", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jskit-voice-cli-"));
  const holder = net.createServer();
  await new Promise(resolve => holder.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => holder.close(resolve));
    await rm(root, { force: true, recursive: true });
  });
  const credentialsFile = path.join(root, "credentials.json");
  await writeFile(credentialsFile, JSON.stringify({
    schema: "jskit.assistant-voice.credentials.v1",
    clients: { "lnk_test": { tokenSha256: [voiceTokenSha256(createVoiceClientToken())] } }
  }));
  let closed = 0;
  await captureStdout(() => assert.rejects(runVoiceCli([
    "serve", "--models-root", root, "--credentials-file", credentialsFile, "--port", String(holder.address().port)
  ], {
    createEngine: options => {
      const engine = createStandInSpeechEngine(options);
      return { ...engine, async close() { closed += 1; await engine.close(); } };
    }
  }), { code: "EADDRINUSE" }));
  assert.equal(closed, 1, "the engine is closed once");
});
