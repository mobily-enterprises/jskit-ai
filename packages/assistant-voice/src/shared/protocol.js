import { catalogMessage } from "@jskit-ai/kernel/shared/i18n";
import en from "../../locales/en.json" with { type: "json" };

const VOICE_PROTOCOL_VERSION = 1;
const VOICE_DAEMON_WEBSOCKET_PATH = "/v1/voice";
const VOICE_CATALOGUE_PATH = "/v1/catalogue";
const VOICE_VOICES_PATH = "/voices";
const VOICE_HEALTH_PATH = "/health";
const VOICE_INPUT_SAMPLE_RATE = 16_000;
const VOICE_OUTPUT_SAMPLE_RATE = 22_050;
const VOICE_MAX_CONTROL_BYTES = 16 * 1024;
const VOICE_MAX_AUDIO_FRAME_BYTES = 64 * 1024;
const VOICE_MAX_UTTERANCE_SECONDS = 60;
const VOICE_DEFAULT_SYNTHESIS_TIMEOUT_MS = 20_000;
const VOICE_MAX_SYNTHESIS_TIMEOUT_MS = 120_000;
const VOICE_MAX_SPEECH_TEXT_CHARACTERS = 4_000;
const VOICE_MAX_SPEECH_CHUNK_CHARACTERS = 280;
const VOICE_SPEECH_EM_DASH_PAUSE_MS = 140;
const VOICE_SPEECH_SENTENCE_PAUSE_MS = 220;
const VOICE_SPEECH_LINE_PAUSE_MS = 350;
const VOICE_SPEECH_PARAGRAPH_PAUSE_MS = 650;
const VOICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const VOICE_TURN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const VOICE_CLIENT_CONTROL_TYPES = new Set([
  "cancel",
  "ping",
  "listen.start",
  "listen.stop",
  "listen.commit",
  "listen.discard",
  "speak.start",
  "speak.append",
  "speak.end",
  "speak.stop-after"
]);

// code and the English message are the wire contract; params fill the code's
// catalogued sentence so a browser can show it in the user's language.
function voiceProtocolError(code, message, params) {
  const error = new Error(message);
  error.code = code;
  if (params) error.params = params;
  return error;
}

// What speech says in place of content it leaves on screen. The browser passes the
// wording of its active language; the default is JSKIT's English.
const VOICE_SPEECH_WORDING = Object.freeze({
  code: catalogMessage(en, "jskit.assistant.voice.speech.codeOnScreen"),
  sql: catalogMessage(en, "jskit.assistant.voice.speech.sqlOnScreen"),
  details: catalogMessage(en, "jskit.assistant.voice.speech.detailsInChat"),
  image: catalogMessage(en, "jskit.assistant.voice.speech.image"),
  link: catalogMessage(en, "jskit.assistant.voice.speech.link")
});

function voiceTurnId(value = "") {
  const turnId = String(value || "").trim();
  if (!VOICE_TURN_ID_PATTERN.test(turnId)) {
    throw voiceProtocolError(
      "voice_turn_id_invalid",
      "Voice control messages require a valid turn ID."
    );
  }
  return turnId;
}

function parseVoiceClientControl(raw = "") {
  const source = Buffer.isBuffer(raw) || raw instanceof Uint8Array
    ? Buffer.from(raw)
    : Buffer.from(String(raw || ""), "utf8");
  if (source.byteLength < 2 || source.byteLength > VOICE_MAX_CONTROL_BYTES) {
    throw voiceProtocolError(
      "voice_control_size_invalid",
      "Voice control message size is invalid."
    );
  }
  let input;
  try {
    input = JSON.parse(source.toString("utf8"));
  } catch {
    throw voiceProtocolError(
      "voice_control_json_invalid",
      "Voice control messages must be valid JSON."
    );
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw voiceProtocolError(
      "voice_control_object_required",
      "Voice control messages must be JSON objects."
    );
  }
  const type = String(input.type || "").trim();
  if (!VOICE_CLIENT_CONTROL_TYPES.has(type)) {
    throw voiceProtocolError(
      "voice_control_type_invalid",
      `Unsupported voice control type: ${type || "(missing)"}.`,
      { type: type || "(missing)" }
    );
  }
  const turnId = voiceTurnId(input.turnId);
  if (type === "listen.start") {
    const sampleRate = Number(input.sampleRate);
    if (sampleRate !== VOICE_INPUT_SAMPLE_RATE) {
      throw voiceProtocolError(
        "voice_input_sample_rate_invalid",
        `Voice input must be ${VOICE_INPUT_SAMPLE_RATE} Hz mono PCM.`,
        { sampleRate: VOICE_INPUT_SAMPLE_RATE }
      );
    }
    return Object.freeze({
      sampleRate,
      turnId,
      type,
      ...(input.continuous === true ? { continuous: true } : {})
    });
  }
  if (type === "speak.stop-after") {
    if (!Number.isSafeInteger(input.segmentIndex) || input.segmentIndex < 0) throw voiceProtocolError("voice_segment_invalid", "Choose the current spoken phrase.");
    return Object.freeze({
      type,
      turnId,
      segmentIndex: input.segmentIndex
    });
  }
  if (type === "listen.commit" || type === "listen.discard") {
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw voiceProtocolError("voice_revision_invalid", "Choose the current recognized utterance.");
    return Object.freeze({
      type,
      turnId,
      revision: input.revision
    });
  }
  if (type === "speak.start" || type === "speak.append") {
    if (input.voiceId !== undefined && (type !== "speak.start" || typeof input.voiceId !== "string" || !VOICE_ID_PATTERN.test(input.voiceId))) {
      throw Object.assign(voiceProtocolError("voice_selection_invalid", "Choose an available voice before starting speech."), {
        messageCode: "assistant.voice.protocol.chooseVoice", messageParams: {}
      });
    }
    const text = String(input.text || "");
    if ((!text.trim() && !/[\r\n]/u.test(text)) || text.length > VOICE_MAX_SPEECH_TEXT_CHARACTERS) {
      throw voiceProtocolError(
        "voice_speech_text_invalid",
        `Speech text must contain 1-${VOICE_MAX_SPEECH_TEXT_CHARACTERS} characters.`,
        { maximum: VOICE_MAX_SPEECH_TEXT_CHARACTERS }
      );
    }
    return Object.freeze({
      text,
      turnId,
      type,
      ...(input.stream === true ? { stream: true } : {}),
      ...(input.voiceId ? { voiceId: input.voiceId } : {})
    });
  }
  return Object.freeze({
    turnId,
    type
  });
}

function assertVoiceAudioFrame(frame = null) {
  const bytes = Buffer.isBuffer(frame)
    ? frame
    : frame instanceof Uint8Array
      ? Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength)
      : null;
  if (
    !bytes ||
    bytes.byteLength < 2 ||
    bytes.byteLength > VOICE_MAX_AUDIO_FRAME_BYTES ||
    bytes.byteLength % 2 !== 0
  ) {
    throw voiceProtocolError(
      "voice_audio_frame_invalid",
      "Voice audio frames must contain bounded 16-bit mono PCM."
    );
  }
  return bytes;
}

function pcm16LeToFloat32(frame = Buffer.alloc(0)) {
  const bytes = assertVoiceAudioFrame(frame);
  const samples = new Float32Array(bytes.byteLength / 2);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = Math.max(-1, bytes.readInt16LE(index * 2) / 32768);
  }
  return samples;
}

function float32ToPcm16Le(samples = new Float32Array()) {
  const source = samples instanceof Float32Array ? samples : Float32Array.from(samples || []);
  const bytes = Buffer.allocUnsafe(source.length * 2);
  for (let index = 0; index < source.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, Number(source[index]) || 0));
    const value = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
    bytes.writeInt16LE(value, index * 2);
  }
  return bytes;
}

const BUILT_IN_RECOGNITION_PHRASES = Object.freeze([
  [/\bc plus plus\b/giu, "C++"],
  [/\b(?:j|jay)\s+(?:s|ess)\s+kit\b/giu, "JSKIT"],
  [/\bnode\s+(?:(?:j|jay)\s+(?:s|ess)|js)\b/giu, "Node.js"],
  [/\bpostgres\s+(?:s\s+)?q\s+l\b/giu, "PostgreSQL"],
  [/\bweb socket\b/giu, "WebSocket"],
  [/\bsherpa onnx\b/giu, "sherpa-onnx"]
]);
const BUILT_IN_RECOGNITION_SPELLINGS = Object.freeze({
  acl: "ACL",
  ai: "AI",
  api: "API",
  cmake: "CMake",
  codex: "Codex",
  env: "ENV",
  erd: "ERD",
  fastify: "Fastify",
  git: "Git",
  github: "GitHub",
  http: "HTTP",
  https: "HTTPS",
  hmac: "HMAC",
  id: "ID",
  javascript: "JavaScript",
  jskit: "JSKIT",
  json: "JSON",
  mariadb: "MariaDB",
  mysql: "MySQL",
  npm: "npm",
  onnx: "ONNX",
  opencode: "OpenCode",
  openai: "OpenAI",
  playwright: "Playwright",
  postgresql: "PostgreSQL",
  pty: "PTY",
  sql: "SQL",
  systemd: "systemd",
  typescript: "TypeScript",
  uuid: "UUID",
  vitest: "Vitest",
  vue: "Vue",
  vuetify: "Vuetify",
  websocket: "WebSocket",
  zipformer: "Zipformer"
});
const BUILT_IN_RECOGNITION_WORD_PATTERN = new RegExp(
  `\\b(?:${Object.keys(BUILT_IN_RECOGNITION_SPELLINGS).join("|")})\\b`,
  "giu"
);

const MAXIMUM_RECOGNITION_HOTWORDS = 1000;
const MAXIMUM_HOTWORD_CHARACTERS = 100;
const HOTWORD_PATTERN = /^([A-Za-z0-9' ]{1,100}?)(?: +:(\d{1,2}(?:\.\d{1,3})?))?$/u;
const HOTWORD_RULE = 'a hotword is 1 to 100 letters, digits, apostrophes and spaces, with an optional " :SCORE"';
const MAXIMUM_RECOGNITION_SPELLINGS = 1000;
const MAXIMUM_SPELLING_CHARACTERS = 100;
const SPOKEN_PHRASE_PATTERN = /^[a-z0-9'](?:[a-z0-9' ]{0,98}[a-z0-9'])?$/u;
const recognitionVocabularyPatterns = new WeakMap();

function spokenPhrase(value = "") {
  return String(value).trim().replace(/\s+/gu, " ").toLowerCase();
}

function isBuiltInRecognitionSpelling(phrase = "") {
  const spoken = spokenPhrase(phrase);
  return Object.hasOwn(BUILT_IN_RECOGNITION_SPELLINGS, spoken) ||
    BUILT_IN_RECOGNITION_PHRASES.some(([pattern]) => new RegExp(`^(?:${pattern.source})$`, "iu").test(spoken));
}

/** How many spellings recognition applies: JSKIT's own and a host's, a host's replacing JSKIT's on a clash. */
function recognitionSpellingCount(vocabulary = {}) {
  return BUILT_IN_RECOGNITION_PHRASES.length + Object.keys(BUILT_IN_RECOGNITION_SPELLINGS).length +
    Object.keys(vocabulary).filter(phrase => !isBuiltInRecognitionSpelling(phrase)).length;
}

/**
 * A host's spellings checked: each spoken phrase (1 to 100 letters, digits,
 * apostrophes and single spaces, in any case) to the form it is written in (1
 * to 100 characters, no control characters or surrounding spaces), at most
 * 1000. Keyed by the phrase in lower case.
 * @param {Record<string, string>} value
 * @returns {Readonly<Record<string, string>>}
 */
function recognitionSpellings(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Spellings must map spoken phrases to their written forms.");
  }
  const entries = Object.entries(value);
  if (entries.length > MAXIMUM_RECOGNITION_SPELLINGS) {
    throw new TypeError(`Spellings are limited to ${MAXIMUM_RECOGNITION_SPELLINGS} phrases.`);
  }
  const spellings = {};
  for (const [phrase, written] of entries) {
    const spoken = spokenPhrase(phrase);
    if (!SPOKEN_PHRASE_PATTERN.test(spoken)) {
      throw new TypeError(`Spelling "${phrase}": the spoken phrase must be 1 to 100 letters, digits, apostrophes and spaces.`);
    }
    if (typeof written !== "string" || !written || written !== written.trim() ||
        written.length > MAXIMUM_SPELLING_CHARACTERS || /\p{Cc}/u.test(written)) {
      throw new TypeError(`Spelling "${phrase}": the written form must be 1 to 100 characters, with no control characters or surrounding spaces.`);
    }
    if (Object.hasOwn(spellings, spoken)) throw new TypeError(`Spelling "${phrase}" is given twice.`);
    spellings[spoken] = written;
  }
  return Object.freeze(spellings);
}

/**
 * Reads a spellings file: one `spoken phrase => Written form` per line; blank
 * lines and lines starting with # are skipped. A refusal names its line.
 * @param {string} text
 * @returns {Readonly<Record<string, string>>}
 */
function parseRecognitionSpellings(text = "") {
  const spellings = {};
  const lines = new Map();
  for (const [index, raw] of String(text).split("\n").entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const number = index + 1;
    const arrow = line.indexOf("=>");
    if (arrow < 0) throw new TypeError(`Spellings line ${number} must read "spoken phrase => Written form".`);
    const phrase = line.slice(0, arrow).trim();
    const written = line.slice(arrow + 2).trim();
    const spoken = spokenPhrase(phrase);
    if (lines.has(spoken)) throw new TypeError(`Spellings line ${number}: "${phrase}" is already spelled on line ${lines.get(spoken)}.`);
    try {
      recognitionSpellings({ [phrase]: written });
    } catch (error) {
      throw new TypeError(`Spellings line ${number}: ${error.message}`);
    }
    lines.set(spoken, number);
    spellings[spoken] = written;
    if (lines.size > MAXIMUM_RECOGNITION_SPELLINGS) {
      throw new TypeError(`Spellings line ${number}: spellings are limited to ${MAXIMUM_RECOGNITION_SPELLINGS} phrases.`);
    }
  }
  return Object.freeze(spellings);
}

/**
 * A hotword's words, in the upper case the recognizer's tokens use, and its line
 * as the recognizer reads it (the optional score keeps its spelling), or null
 * when it is not a hotword.
 * @param {string} value
 * @returns {{ words: string, line: string } | null}
 */
function recognitionHotword(value = "") {
  const match = HOTWORD_PATTERN.exec(String(value ?? "").trim().replace(/\s+/gu, " "));
  if (!match || !match[1].trim()) return null;
  const words = match[1].trim().toUpperCase();
  return { words, line: match[2] ? `${words} :${match[2]}` : words };
}

// Why a phrase is not a hotword, in words a host can act on.
function hotwordRefusal(value) {
  const text = String(value ?? "").trim().replace(/\s+/gu, " ");
  const scored = /^(.*?) +:(\S*)$/u.exec(text);
  const words = (scored ? scored[1] : text).trim();
  const character = /[^A-Za-z0-9' ]/u.exec(words)?.[0];
  const reason = scored && !/^\d{1,2}(?:\.\d{1,3})?$/u.test(scored[2])
    ? `the score "${scored[2]}" is not a number below 100 with at most three decimals`
    : !words ? "it has no words"
      : character ? `${JSON.stringify(character)} is not allowed`
        : words.length > MAXIMUM_HOTWORD_CHARACTERS ? `it is ${words.length} characters long` : "it is not a hotword";
  return `Hotword ${JSON.stringify(text.slice(0, 80))}: ${reason}; ${HOTWORD_RULE}.`;
}

/**
 * A host's hotwords checked, at most 1000, as the recognizer reads them: each
 * one's words in upper case and its optional score.
 * @param {string[]} value
 * @returns {readonly string[]}
 */
function recognitionHotwords(value = []) {
  if (!Array.isArray(value) || value.length > MAXIMUM_RECOGNITION_HOTWORDS) {
    throw new TypeError(`Hotwords must be a list of at most ${MAXIMUM_RECOGNITION_HOTWORDS} phrases.`);
  }
  return Object.freeze(value.map(phrase => {
    const hotword = recognitionHotword(phrase);
    if (!hotword) throw new TypeError(hotwordRefusal(phrase));
    return hotword.line;
  }));
}

/**
 * Reads a hotwords file: one hotword per line (1 to 100 letters, digits,
 * apostrophes and spaces, then optionally " :SCORE"); blank lines and lines
 * starting with # are skipped. A refusal names its line.
 * @param {string} text
 * @returns {readonly string[]} The hotwords as the recognizer reads them.
 */
function parseRecognitionHotwords(text = "") {
  const hotwords = [];
  for (const [index, raw] of String(text).split("\n").entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const number = index + 1;
    if (hotwords.length === MAXIMUM_RECOGNITION_HOTWORDS) {
      throw new TypeError(`Hotwords line ${number}: hotwords are limited to ${MAXIMUM_RECOGNITION_HOTWORDS} phrases.`);
    }
    const hotword = recognitionHotword(line);
    if (!hotword) throw new TypeError(`Hotwords line ${number}: ${hotwordRefusal(line)}`);
    hotwords.push(hotword.line);
  }
  return Object.freeze(hotwords);
}

// One pattern for a vocabulary's phrases, longest first, made once per vocabulary.
function recognitionVocabularyPattern(vocabulary) {
  let compiled = recognitionVocabularyPatterns.get(vocabulary);
  if (!compiled) {
    const spellings = new Map(Object.entries(vocabulary).map(([phrase, written]) => [spokenPhrase(phrase), written]));
    const phrases = [...spellings.keys()].filter(Boolean).sort((left, right) => right.length - left.length);
    compiled = {
      pattern: phrases.length ? new RegExp(`\\b(?:${phrases.map(phrase => (
        phrase.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/ /gu, "\\s+")
      )).join("|")})\\b`, "giu") : null,
      spellings
    };
    recognitionVocabularyPatterns.set(vocabulary, compiled);
  }
  return compiled;
}

function applyBuiltInRecognitionSpellings(text) {
  let result = text;
  for (const [pattern, spelling] of BUILT_IN_RECOGNITION_PHRASES) {
    result = result.replace(pattern, spelling);
  }
  return result.replace(BUILT_IN_RECOGNITION_WORD_PATTERN, (word) => (
    BUILT_IN_RECOGNITION_SPELLINGS[word.toLowerCase()] || word
  ));
}

/**
 * Makes an all-uppercase recognition readable: sentence case, JSKIT's spellings
 * and a host's `vocabulary` (spoken phrase to written form). A host's phrases,
 * longest first, take the words they match before JSKIT's spellings apply to the
 * rest, so a host's spelling wins on a clash. Mixed-case text is left intact.
 */
function normalizeRecognizedText(value = "", vocabulary = {}) {
  const text = String(value || "").replace(/\s+/gu, " ").trim();
  if (!text || text !== text.toUpperCase() || !/[A-Z]/u.test(text)) {
    return text;
  }
  const sentenceCase = text.toLowerCase().replace(/(^|[.!?]\s+)([a-z])/gu, (_match, prefix, letter) => (
    `${prefix}${letter.toUpperCase()}`
  ));
  const { pattern, spellings } = recognitionVocabularyPattern(vocabulary);
  if (!pattern) return applyBuiltInRecognitionSpellings(sentenceCase);
  let result = "";
  let start = 0;
  for (const match of sentenceCase.matchAll(pattern)) {
    result += applyBuiltInRecognitionSpellings(sentenceCase.slice(start, match.index)) + spellings.get(spokenPhrase(match[0]));
    start = match.index + match[0].length;
  }
  return result + applyBuiltInRecognitionSpellings(sentenceCase.slice(start));
}

function speechTextFromAssistant(value = "", maximumCharacters = VOICE_MAX_SPEECH_TEXT_CHARACTERS, wording = VOICE_SPEECH_WORDING) {
  let omittedCode = false;
  let omittedTable = false;
  const source = String(value || "");
  let text = source.slice(0, maximumCharacters * 2);
  // A cut inside a fenced block would leave its code to be read aloud: close
  // that fence so the block is replaced like any other.
  if (text.length < source.length && (text.match(/```/gu)?.length || 0) % 2) text += "\n```";
  text = text.replace(/```([a-z0-9_-]*)[^\n]*\n[\s\S]*?```/giu, (_match, language) => {
    omittedCode = true;
    return String(language || "").toLowerCase() === "sql"
      ? ` ${wording.sql} `
      : ` ${wording.code} `;
  });
  text = text.replace(/(?:^|\n)\s*\|[^\n]+\|\s*(?=\n|$)/gu, () => {
    omittedTable = true;
    return "\n";
  });
  text = text
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, () => ` ${wording.image} `)
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/https?:\/\/\S+/giu, () => ` ${wording.link} `)
    .replace(/`([^`\n]+)`/gu, "$1")
    .replace(/^[\t ]{0,3}#{1,6}[\t ]+/gmu, "");
  const lines = text.split(/\r?\n/u);
  text = lines.map((line, index) => {
    const marker = line.match(/^[\t ]*(?:[-*+]|\d+[.)])[\t ]+/u);
    // A new list item is a paragraph-strength speech boundary. Keep it as
    // whitespace through repeated cleanup; the daemon turns it into silence.
    const boundary = index ? (marker ? "\n\n" : "\n") : "";
    const words = line.slice(marker?.[0].length || 0)
      .replace(/_+/gu, " ").replace(/[*~>]/gu, "")
      .replace(/[^\S\r\n]+/gu, " ").trim();
    return boundary + words;
  }).join("").replace(/\n{3,}/gu, "\n\n");
  if (omittedTable && !/details (?:are|remain) in (?:the )?chat/iu.test(text) && !text.includes(wording.details)) {
    text = `${text}${text ? " " : ""}${wording.details}`;
  }
  if (omittedCode && !text) {
    text = wording.code;
  }
  return text.slice(0, maximumCharacters);
}

function speechPhrases(value = "") {
  const text = String(value || "");
  const phrases = [];
  let start = 0;
  const appendThrough = (end) => {
    const phrase = text.slice(start, end).replace(/^[\t ]+|[\t ]+$/gu, "");
    if (phrase) {
      phrases.push(phrase);
    }
    start = end;
  };
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "\n") {
      let end = index + 1;
      while (/\s/u.test(text[end] || "")) end += 1;
      appendThrough(end);
      index = end - 1;
      continue;
    }
    if (["—", "–"].includes(character)) {
      let end = index + 1;
      while (/\s/u.test(text[end] || "")) end += 1;
      if (!text.slice(index + 1, end).includes("\n")) end = index + 1;
      appendThrough(end);
      index = end - 1;
      continue;
    }
    if (![".", "!", "?"].includes(character)) {
      continue;
    }
    let end = index + 1;
    while ([".", "!", "?"].includes(text[end])) {
      end += 1;
    }
    while (["\"", "'", "”", "’", "»", ")", "]"].includes(text[end])) {
      end += 1;
    }
    if (end === text.length || /\s/u.test(text[end])) {
      let whitespaceEnd = end;
      while (/\s/u.test(text[whitespaceEnd] || "")) whitespaceEnd += 1;
      if (text.slice(end, whitespaceEnd).includes("\n")) end = whitespaceEnd;
      appendThrough(end);
      index = end - 1;
    }
  }
  appendThrough(text.length);
  return phrases;
}

function speechPauseDurationMs(value = "") {
  const raw = String(value || "").replace(/[\t ]+$/u, "");
  if (/\n\s*\n$/u.test(raw)) return VOICE_SPEECH_PARAGRAPH_PAUSE_MS;
  if (raw.endsWith("\n")) return VOICE_SPEECH_LINE_PAUSE_MS;
  const text = raw.trim();
  if (/[.!?]+["'”’»)\]]*$/u.test(text)) {
    return VOICE_SPEECH_SENTENCE_PAUSE_MS;
  }
  if (/[—–]+$/u.test(text)) {
    return VOICE_SPEECH_EM_DASH_PAUSE_MS;
  }
  return 0;
}

function splitSpeechText(value = "", maximumCharacters = VOICE_MAX_SPEECH_CHUNK_CHARACTERS) {
  const text = speechTextFromAssistant(value);
  const maximum = Number.isInteger(maximumCharacters) && maximumCharacters >= 80
    ? maximumCharacters
    : VOICE_MAX_SPEECH_CHUNK_CHARACTERS;
  if (!text) {
    return [];
  }
  const chunks = [];
  for (const phraseValue of speechPhrases(text)) {
    let phrase = phraseValue;
    while (phrase.length > maximum) {
      const boundary = Math.max(
        phrase.lastIndexOf(" ", maximum),
        phrase.lastIndexOf(",", maximum),
        phrase.lastIndexOf(";", maximum)
      );
      const splitAt = boundary >= Math.floor(maximum * 0.55) ? boundary : maximum;
      chunks.push(phrase.slice(0, splitAt).trim());
      phrase = phrase.slice(splitAt).replace(/^[\t ]+/u, "");
    }
    if (phrase) {
      chunks.push(phrase);
    }
  }
  return chunks;
}

// Consume only a speakable prefix. Incomplete Markdown stays buffered so code,
// link targets and revised last words never leak into speech a token at a time.
function takeStreamingSpeech(text = "", final = false, maximumCharacters = 140, wording = VOICE_SPEECH_WORDING) {
  const source = String(text);
  // Wait for the whole table before summarizing it. Splitting inside a long
  // row would read cells aloud and repeat the summary for every later row.
  if (/^\s*\|/u.test(source)) {
    const lines = source.split("\n");
    let consumed = 0;
    for (const [index, line] of lines.entries()) {
      if (line.trim() && !/^\s*\|/u.test(line)) break;
      if (index === lines.length - 1 && !final) return null;
      consumed += line.length + (index < lines.length - 1 ? 1 : 0);
    }
    if (consumed) {
      const boundary = source.slice(0, consumed).match(/(?:\r?\n[\t ]*)+$/u)?.[0] || "";
      return { text: speechTextFromAssistant(`${wording.details}${boundary}`, undefined, wording), consumed };
    }
  }
  let fence = false;
  let inline = false;
  let link = 0;
  let target = false;
  let end = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (source.slice(index, index + 3) === "```") { fence = !fence; index += 2; continue; }
    if (fence) continue;
    if (character === "`") { inline = !inline; continue; }
    if (inline) continue;
    if (character === "[") link += 1;
    if (character === "]" && link) {
      link -= 1;
      if (source[index + 1] === "(") target = true;
      else if (index === source.length - 1 && !final) break;
    }
    if (target && character === ")") target = false;
    if (link || target) continue;
    if (!/\s/u.test(character)) continue;
    let whitespaceEnd = index + 1;
    while (/\s/u.test(source[whitespaceEnd] || "")) whitespaceEnd += 1;
    // Wait for the next word/marker so a streaming newline cannot be consumed
    // before we know whether it introduces a paragraph or a list item.
    const hasLineBreak = source.slice(index, whitespaceEnd).includes("\n");
    if (!final && hasLineBreak && (whitespaceEnd === source.length ||
        /^(?:[-*+]|\d+[.)]?)$/u.test(source.slice(whitespaceEnd)))) break;
    const prefix = source.slice(0, index).trimEnd();
    if (/[.!?]["'”’»)\]]*$/u.test(prefix) ||
        (prefix.length >= Math.min(40, maximumCharacters / 2) && /[,;:—–]$/u.test(prefix)) ||
        prefix.length >= maximumCharacters || hasLineBreak) {
      end = whitespaceEnd;
      break;
    }
    index = whitespaceEnd - 1;
  }
  if (!end && final) end = source.length;
  if (!end) return null;
  let raw = source.slice(0, end);
  if (/\n[\t ]*$/u.test(raw) && /^(?:[-*+]|\d+[.)])[\t ]+/u.test(source.slice(end))) {
    raw = `${raw.trimEnd()}\n\n`;
  }
  // Only the last fence is open: the prose between earlier, closed blocks stays.
  if (final && fence) raw = `${raw.slice(0, raw.lastIndexOf("```"))} ${wording.code} `;
  return { text: speechTextFromAssistant(raw, undefined, wording), consumed: end };
}

function voiceServerMessage(type = "", fields = {}) {
  return JSON.stringify({
    ...fields,
    protocolVersion: VOICE_PROTOCOL_VERSION,
    type
  });
}

export {
  VOICE_CATALOGUE_PATH,
  VOICE_DAEMON_WEBSOCKET_PATH,
  VOICE_HEALTH_PATH,
  VOICE_DEFAULT_SYNTHESIS_TIMEOUT_MS,
  VOICE_ID_PATTERN,
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_MAX_AUDIO_FRAME_BYTES,
  VOICE_MAX_CONTROL_BYTES,
  VOICE_MAX_SPEECH_CHUNK_CHARACTERS,
  VOICE_MAX_SPEECH_TEXT_CHARACTERS,
  VOICE_MAX_UTTERANCE_SECONDS,
  VOICE_MAX_SYNTHESIS_TIMEOUT_MS,
  VOICE_OUTPUT_SAMPLE_RATE,
  VOICE_PROTOCOL_VERSION,
  VOICE_VOICES_PATH,
  assertVoiceAudioFrame,
  float32ToPcm16Le,
  normalizeRecognizedText,
  parseVoiceClientControl,
  parseRecognitionHotwords,
  parseRecognitionSpellings,
  pcm16LeToFloat32,
  recognitionHotword,
  recognitionHotwords,
  recognitionSpellingCount,
  recognitionSpellings,
  speechPauseDurationMs,
  speechPhrases,
  speechTextFromAssistant,
  splitSpeechText,
  takeStreamingSpeech,
  voiceProtocolError,
  voiceServerMessage,
  voiceTurnId
};
