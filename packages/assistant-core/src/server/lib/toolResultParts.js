import { randomUUID } from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

// A tool result too long for the model comes as the first part of its JSON text, never as a refusal, and the
// catalogue keeps the whole text a while so the model can read on: with the assistant_result_read tool beside direct
// tools, or through discovery's execute tool as the action assistant.result.read, so a native thread's fixed discovery
// tools stay as they are. Kept results live in the catalogue's memory, bounded in characters and in time, for the
// person who was answered: a turn runs in one process (a restart interrupts it and never replays it), so its later
// reads, steered messages included, find them.

const RESULT_READ_TOOL_NAME = "assistant_result_read";
const RESULT_READ_ACTION_ID = "assistant.result.read";
// How much the catalogue keeps of all its cut results together, in characters of JSON text, and for how long.
const KEPT_RESULT_CHARACTERS = 4 * 1024 * 1024;
const KEPT_RESULT_MILLISECONDS = 15 * 60 * 1000;
const CODES = Object.freeze({ backslash: 0x5c, comma: 0x2c, quote: 0x22, space: 0x20, n: 0x6e, u: 0x75 });

const TOOL_RESULT_PART_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["toolResultPart"],
  properties: {
    toolResultPart: {
      type: "object",
      additionalProperties: false,
      required: ["note", "resultId", "offset", "nextOffset", "total", "text"],
      properties: {
        note: { type: "string" },
        resultId: { anyOf: [{ type: "string" }, { type: "null" }] },
        offset: { type: "integer", minimum: 0 },
        nextOffset: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
        total: { type: "integer", minimum: 0 },
        text: { type: "string" }
      }
    }
  }
});

const RESULT_READ_TOOL = Object.freeze({
  name: RESULT_READ_TOOL_NAME,
  description: "Read on in a tool result too long to come whole: give the resultId and the nextOffset its last part named. " +
    "Each part holds the next stretch of the result's JSON text and says where the one after starts (nextOffset, null at the end).",
  parameters: Object.freeze({
    type: "object",
    additionalProperties: false,
    required: ["resultId", "offset"],
    properties: {
      resultId: { type: "string", minLength: 1, maxLength: 100 },
      offset: { type: "integer", minimum: 0, description: "Where to read from: the nextOffset of the part before." }
    }
  }),
  outputSchema: TOOL_RESULT_PART_SCHEMA,
  hints: Object.freeze({ readOnly: true, destructive: false, sendsOutside: false })
});

/** Code units of the JSON text that make one piece no cut may split: an escape, a surrogate pair or one unit. */
function pieceWidth(json, index, inString) {
  const code = json.charCodeAt(index);
  if (inString && code === CODES.backslash) return json.charCodeAt(index + 1) === CODES.u ? 6 : 2;
  return code >= 0xd800 && code <= 0xdbff && index + 1 < json.length ? 2 : 1;
}

/** UTF-8 bytes a piece of JSON text takes once written inside a JSON string. */
function escapedBytes(json, index, width) {
  let bytes = 0;
  for (let offset = index; offset < index + width; offset += 1) {
    const code = json.charCodeAt(offset);
    if (code === CODES.quote || code === CODES.backslash) bytes += 2;
    else if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && width === 2) return 4;
    else bytes += 3;
  }
  return bytes;
}

/** Where the piece at or before `offset` starts, and whether it is inside a string. */
function pieceAt(json, offset) {
  let index = 0;
  let inString = false;
  while (index < offset) {
    const width = pieceWidth(json, index, inString);
    if (index + width > offset) break;
    if (width === 1 && json.charCodeAt(index) === CODES.quote) inString = !inString;
    index += width;
  }
  return { start: index, inString };
}

/**
 * Where the part of a JSON text from `start` ends: as far as `budget` bytes reach once it is written inside a JSON
 * string, at its last point between two items or members, else, when one value alone outruns half the part, after
 * the last space or line break inside a string, else after its last whole piece. A part always holds one piece.
 * Returns the end and whether it is inside a string, so the next part starts there without scanning from the start.
 */
function partEnd(json, start, inString, budget) {
  let index = start;
  let cost = 0;
  let between = -1;
  let space = -1;
  while (index < json.length) {
    const width = pieceWidth(json, index, inString);
    const bytes = escapedBytes(json, index, width);
    if (cost + bytes > budget && index > start) break;
    const code = json.charCodeAt(index);
    cost += bytes;
    index += width;
    if (width === 1 && code === CODES.quote) inString = !inString;
    else if (!inString && code === CODES.comma) between = index;
    else if (inString && (code === CODES.space || (width === 2 && json.charCodeAt(index - 1) === CODES.n))) space = index;
  }
  if (index >= json.length) return { end: json.length, inString };
  const half = start + (index - start) / 2;
  // A point between two items is outside every string; a space or line break the cut follows is inside one.
  if (between >= half) return { end: between, inString: false };
  return space >= half ? { end: space, inString: true } : { end: index, inString };
}

/** What a part says of itself: how much of the result it holds, how much is left out, and how to read on. */
function partNote({ offset, end, total, resultId, readOn }) {
  const holds = `This part holds characters ${offset} to ${end} of the tool result's ${total}-character JSON text`;
  if (end >= total) return `${holds}: it is the last part.`;
  const leftOut = `${holds}, so ${total - end} characters are left out`;
  return resultId
    ? `${leftOut}. Read on only if what you need may be further on: ${readOn} (resultId as here, offset ${end}).`
    : `${leftOut} and cannot be read on: ask for less, with a narrower filter, fewer fields or a smaller page.`;
}

function toolResultPart({ json, offset, end, resultId, readOn }) {
  const total = json.length;
  return {
    toolResultPart: {
      note: partNote({ offset, end, total, resultId, readOn }),
      resultId,
      offset,
      nextOffset: end < total ? end : null,
      total,
      text: json.slice(offset, end)
    }
  };
}

function resultUnknownError() {
  return new AppError(404, "This tool result is no longer kept. Call its tool again, asking for less if it was too long.", {
    code: "assistant_tool_result_unknown"
  });
}

/**
 * One catalogue's cut results: `fit` answers a result that fits as it is and cuts one that does not, keeping it for
 * `owner` when `keep` allows; `read` answers the next part to the same owner while `isReadable` (its action is still
 * available to them) holds. Each part's note says how to read on with the caller's tools (`readOn`). Kept results go
 * after KEPT_RESULT_MILLISECONDS, or sooner when newer ones need the room, oldest first; a result longer than all the
 * room is cut but not kept.
 * @param {{ maxResultBytes: number, now?: () => number }} options
 */
function createToolResultParts({ maxResultBytes, now = () => Date.now() }) {
  const kept = new Map();
  let keptCharacters = 0;

  function drop(resultId) {
    keptCharacters -= kept.get(resultId).json.length;
    kept.delete(resultId);
  }

  function dropExpired() {
    // Every result is kept for the same time, so the oldest kept expire first.
    for (const [resultId, entry] of kept) {
      if (entry.expiresAt > now()) return;
      drop(resultId);
    }
  }

  function keepResult(json, owner, source) {
    dropExpired();
    if (json.length > KEPT_RESULT_CHARACTERS) return null;
    for (const resultId of kept.keys()) {
      if (keptCharacters + json.length <= KEPT_RESULT_CHARACTERS) break;
      drop(resultId);
    }
    const resultId = randomUUID();
    // `cuts`: where each part handed out ends, and whether that end is inside a string; a reader reads on from one.
    kept.set(resultId, { json, owner, source, cuts: new Map(), expiresAt: now() + KEPT_RESULT_MILLISECONDS });
    keptCharacters += json.length;
    return resultId;
  }

  /**
   * The part from `offset`, as large as fits the result limit with what it says of itself: the part's fields with no
   * text yet, plus room for its end to be written in the most digits it can take in its four places (two in the
   * note, nextOffset and the count left out). A limit too small for those fields still gives one piece per part.
   */
  function partFrom(json, offset, resultId, readOn) {
    // A part handed out ended at `offset`, so its string state is known; any other offset is found by a scan.
    const cuts = resultId ? kept.get(resultId)?.cuts : null;
    const { start, inString } = cuts?.has(offset) ? { start: offset, inString: cuts.get(offset) } : pieceAt(json, offset);
    if (start >= json.length) return toolResultPart({ json, offset: json.length, end: json.length, resultId, readOn });
    const fields = Buffer.byteLength(JSON.stringify(toolResultPart({ json, offset: start, end: start, resultId, readOn })));
    const budget = maxResultBytes - fields - 4 * String(json.length).length;
    const cut = partEnd(json, start, inString, budget);
    cuts?.set(cut.end, cut.inString);
    return toolResultPart({ json, offset: start, end: cut.end, resultId, readOn });
  }

  /**
   * @param {unknown} result
   * @param {{ owner: string | null, source: unknown, keep: boolean, readOn: string }} options
   */
  function fit(result, { owner, source, keep, readOn }) {
    let json;
    try {
      json = JSON.stringify(result) ?? "null";
    } catch {
      throw new AppError(500, "Tool result could not be serialized.", { code: "assistant_tool_result_unserializable" });
    }
    if (Buffer.byteLength(json, "utf8") <= maxResultBytes) return result;
    return partFrom(json, 0, keep ? keepResult(json, owner, source) : null, readOn);
  }

  /**
   * @param {unknown} payload The read's input: `{ resultId, offset }`.
   * @param {{ owner: string | null, isReadable: (source: unknown) => boolean, readOn: string }} reader
   */
  function read(payload, { owner, isReadable, readOn }) {
    const { resultId, offset } = payload && typeof payload === "object" ? payload : {};
    if (typeof resultId !== "string" || !Number.isSafeInteger(offset) || offset < 0) {
      throw new AppError(400, "Read on with the resultId and nextOffset that the last part named.", { code: "assistant_tool_result_read_invalid" });
    }
    dropExpired();
    const entry = kept.get(resultId);
    if (!entry || owner === null || entry.owner !== owner || !isReadable(entry.source)) throw resultUnknownError();
    return partFrom(entry.json, offset, resultId, readOn);
  }

  return Object.freeze({
    fit,
    read
  });
}

export { KEPT_RESULT_CHARACTERS, KEPT_RESULT_MILLISECONDS, RESULT_READ_ACTION_ID, RESULT_READ_TOOL, createToolResultParts };
