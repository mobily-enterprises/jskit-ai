---
id: assistant/model-sized-results
title: Model-sized tool results
summary: Keep what an action gives the assistant within its result limit with text over markup, the first part of long text and the action that reads the rest, and paged lists, so the catalogue's own cut stays the last resort.
keywords: ai, assistant, tool, result, size, limit, long text, read on, paging, email, document, maxToolResultBytes
requires: @jskit-ai/assistant-core
---

# Model-sized tool results

## Use when

Use this pattern when an action the assistant calls can answer with more than
its surface's `maxToolResultBytes` (48 KiB by default, 256 KiB on the MCP
endpoint): an inbox conversation whose emails quote each other, a document, a
log, a long settings record, or a list read without a page size.

## Do not use when

Do not use it for a result that is always small, such as one record by id or
a count. Do not use it to keep data from the model: what the model may read is
the action's permission and its assistant output. A screen that needs the whole
value keeps its route's result; this pattern shapes only what the assistant
reads.

## Product decisions

- Which fields the model reads, and which stay on the screen: an email's
  HTML body, its raw source and its attachments' bytes are the screen's.
- Each long text's first part (`partLength`): enough to answer most questions
  without reading on, and small enough that the largest record's first parts
  fit together. An inbox whose surface allows 128 KiB gives 2,000 characters
  of each email, so a conversation of 35 emails that each quote all the ones
  before, about 900 KB stored, fits whole.
- How much one read-on part holds (16,000 characters in the example).
- Each list's page size, and the filters a model narrows it with.

## Invariants

- The model reads text, not markup. An action's assistant output carries an
  email's or a page's plain text once, never its HTML beside it.
- A long text field is declared in `extensions.assistant.longText`. The
  catalogue cuts it to its first part and adds `<field>Rest` beside it:
  `{ characters, actionId, input }`, where `input` is the record's own keys
  (`input(record)`) and the `offset` the next part starts at. A record never
  holds a field of that name itself.
- The read action is a query on the automation channel, with the same
  permission and surfaces as the action whose text it reads on. It reads the
  same stored text the first part came from, from the offset given, with
  `readTextPart`, which the catalogue cuts with too, so the offsets agree.
- The catalogue cuts the text the model receives: after the action, its
  policy and its `transformResult` have run. A text marked or rewritten
  before then, such as an email's text wrapped in markers that say it is
  untrusted, is cut as marked, and the Rest pointer's offset counts the
  marked text. So either the read action slices that same marked text (it
  marks the stored text exactly as the policy does, then calls
  `readTextPart`), or the marking sits outside the text field (a sibling
  field, or a wrapper around the record), so the text field holds the stored
  text unchanged. A read action that slices the stored text while the first
  part was cut from marked text reads on from the wrong place: a marker
  that adds 20 characters skips or repeats 20 characters at every part's
  edge. A change that keeps the text's length, such as defusing `[` as `(`,
  leaves the offsets aligned; the read action applies it too, so every part
  reaches the model defused alike.
- Both text fields are `noTrim: true`. json-rest-schema trims strings, so a
  trimmed part loses the spaces at its edges, and a text trimmed at its start
  moves every offset after it.
- A list is paged in the query: a limit, and the cursor or offset of the next
  page, which the model asks for when it needs more.
- `maxToolResultBytes` is not raised to fit the largest record. Every byte of
  a result is read by the model on every later step of the turn and, in the
  API engine, in later turns' history, and the largest record keeps growing;
  a raised limit only moves where the result is cut.
- A result still over the limit is cut by the catalogue, never refused: the
  model reads its first part, with a note saying how much is left out, and
  reads on only if what it needs may be further on.

## Framework APIs

`extensions.assistant.longText` maps each long text's path in the tool's
result (the assistant output when the action declares one) to
`{ partLength, readAction, input }`. A path is field names joined by dots, with
`[]` after a name for each item of an array (`messages[].bodyText`) or alone
first when the result is an array (`[].bodyText`). `partLength` is a whole
number of characters; `readAction` names an automation query; `input(record)`
returns the read action's input without its `offset`. A wrong declaration stops
the catalogue with an error naming the action and the path. The tool's
description tells the model how its long text comes.

`readTextPart(text, offset, length)` from `@jskit-ai/assistant-core/server`
returns `{ text, offset, nextOffset, total }`. Offsets count JavaScript
characters; a part never splits a character outside the Basic Multilingual
Plane, so it may end one character early, or take that one character whole
when it is all the part would hold. `nextOffset` is `null` on the last part;
an offset at or past the end gives an empty last part at `total`.

A result over the limit comes as `{ toolResultPart: { note, resultId, offset,
nextOffset, total, text } }`, where `text` is the next stretch of the result's
JSON text, cut between two items or members when one is near, else after a
space in a long string, and never inside an escape or a character. Direct tool
sets read on with the `assistant_result_read` tool (`{ resultId, offset }`);
discovery tool sets with `assistant_action_execute` and
`actionId: "assistant.result.read"`. The catalogue keeps a cut result in its
process's memory for 15 minutes, up to 4 Mi characters of all its cut results,
oldest first, for the same signed-in person, surface and workspace while the
action is still theirs; a result it no longer keeps answers `assistant_tool_result_unknown`
(404), and the model calls the tool again. An unsaved action's result and one
for a caller that resolved its tool set with `offerResultReader: false` are cut
with nothing kept, and the note says to ask for less.

## Example files

`example/packages/inbox/src/server/inboxActions.js` declares a conversation
read whose emails' text is long text, and the read action that reads an
email's text on from an offset. `example/packages/inbox/src/server/inbox.js`
is the service: the conversation read gives each email's plain text, and the
text read answers one part with `readTextPart`. `types.js` names the
repository the service reads.

## Variation points

Change the paths, part lengths, read action ids and their input keys. A result
whose long text sits at its top (`bodyText`) or in an array result
(`[].bodyText`) declares that path. One read action can serve several fields
when its input says which. A list action pages instead of declaring long text,
and one whose items hold long text does both.

## Verification

- call the action with the largest real record, not a test's small one, and
  see its result within the surface's `maxToolResultBytes`
- read every long text on from its Rest pointer to `nextOffset: null` and see
  the parts join to the stored text exactly, with a space and a character
  outside the Basic Multilingual Plane at a part's edge
- see a short text come whole, with no Rest field
- see the read action refuse a person without the permission

## Avoid

- raising `maxToolResultBytes` to fit the largest record
- HTML, raw source or base64 beside the text the model reads
- a read action that slices the stored text while the first part was cut
  from text the action or its policy marked or rewrote, so its offsets point
  elsewhere
- trimmed text fields on either side
- a Rest field the action writes itself
- a list read without a limit
