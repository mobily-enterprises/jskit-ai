import { isRecord, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { readTextPart } from "./textParts.js";

// An action's long text (`extensions.assistant.longText`): its result's text fields that reach the model as their
// first part, each with a sibling `<field>Rest` that says how much is left out and the action and input that read on.
// A path names a field of the tool's result, the assistant output when the action declares one: field names joined
// by dots, with `[]` after a name for each item of that array (`messages[].bodyText`), or alone first when the result
// is itself an array (`[].bodyText`).

const PATH_SEGMENT = /^([^.[\]]*)((?:\[\])*)$/u;

/**
 * The steps from a result to the records a path's text field is in, and that field.
 * @param {string} actionId
 * @param {string} path
 */
function parseLongTextPath(actionId, path) {
  const segments = path.split(".");
  const steps = [];
  for (const [index, segment] of segments.entries()) {
    const match = PATH_SEGMENT.exec(segment);
    const [, name = "", arrays = ""] = match || [];
    const last = index === segments.length - 1;
    if (!match || (!name && (index > 0 || !arrays)) || (last && (!name || arrays))) {
      throw new TypeError(`Action "${actionId}" declares extensions.assistant.longText for "${path}": a path is field names joined by dots, ` +
        "with [] after a name for each item of an array, and ends in the text field.");
    }
    if (name && !last) steps.push(Object.freeze({ field: name }));
    for (let count = 0; count < arrays.length / 2; count += 1) steps.push(Object.freeze({ each: true }));
  }
  const field = segments.at(-1);
  return { steps: Object.freeze(steps), field, restField: `${field}Rest` };
}

/**
 * An action's long-text declarations, checked: a wrong one stops the catalogue, since leaving the action out would
 * hide the mistake. Each read action is a query on the automation channel, so reading on never changes anything.
 * @param {string} actionId
 * @param {unknown} value `extensions.assistant.longText`
 * @param {(actionId: string) => boolean} isReadAction Whether an id names an automation query.
 */
function normalizeLongTextDeclarations(actionId, value, isReadAction) {
  if (value === undefined) return Object.freeze([]);
  if (!isRecord(value) || Object.keys(value).length < 1) {
    throw new TypeError(`Action "${actionId}" sets extensions.assistant.longText: it must map each text field's path to { partLength, readAction, input }.`);
  }
  return Object.freeze(Object.entries(value).map(([path, declaration]) => {
    const where = `Action "${actionId}" declares extensions.assistant.longText for "${path}"`;
    const { partLength, readAction, input } = isRecord(declaration) ? declaration : {};
    if (!Number.isSafeInteger(partLength) || partLength < 1) throw new TypeError(`${where}: partLength must be a whole number of characters, 1 or more.`);
    if (typeof input !== "function") throw new TypeError(`${where}: input must be a function of the record that returns the read action's input.`);
    if (!normalizeText(readAction) || !isReadAction(readAction)) {
      throw new TypeError(`${where}: readAction must name a query action on the automation channel.`);
    }
    return Object.freeze({
      path,
      ...parseLongTextPath(actionId, path),
      partLength,
      readAction: normalizeText(readAction),
      input
    });
  }));
}

/**
 * What a tool's description adds for the model about its long text.
 * @param {readonly { path: string, restField: string }[]} declarations
 */
function longTextNote(declarations) {
  const fields = declarations.map(({ path, restField }) => `${path} (then ${restField})`).join(", ");
  return `Long text in ${fields} comes as its first part; its Rest field says how many characters are left out and gives the actionId and input that read the next part, whose nextOffset says where the one after starts (null at the end). Read on whenever what you need may be further on.`;
}

/** One record with its text cut to the first part and its Rest pointer beside it, or the record as it is. */
function cutRecord(record, declaration) {
  const text = isRecord(record) ? record[declaration.field] : undefined;
  if (typeof text !== "string" || text.length <= declaration.partLength) return record;
  const part = readTextPart(text, 0, declaration.partLength);
  if (part.nextOffset === null) return record;
  if (Object.hasOwn(record, declaration.restField)) {
    throw new TypeError(`A long-text field's record already has a ${declaration.restField} field, which its first part needs (${declaration.path}).`);
  }
  const input = declaration.input(record);
  if (!isRecord(input)) throw new TypeError(`The long-text input for ${declaration.path} must return the read action's input object.`);
  return {
    ...record,
    [declaration.field]: part.text,
    [declaration.restField]: {
      characters: part.total - part.nextOffset,
      actionId: declaration.readAction,
      input: { ...input, offset: part.nextOffset }
    }
  };
}

/** The value with every record a path reaches cut, copying only what changes. */
function cutRecords(value, steps, declaration) {
  if (steps.length < 1) return cutRecord(value, declaration);
  const [step, ...rest] = steps;
  if (step.each) {
    if (!Array.isArray(value)) return value;
    const items = value.map((item) => cutRecords(item, rest, declaration));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (!isRecord(value) || !Object.hasOwn(value, step.field)) return value;
  const next = cutRecords(value[step.field], rest, declaration);
  return next === value[step.field] ? value : { ...value, [step.field]: next };
}

/**
 * A tool result with each declared long text longer than its part cut to its first part, the rest left to the read
 * action; a result with none as it is.
 * @param {unknown} result
 * @param {readonly object[]} declarations
 */
function cutLongTextFields(result, declarations) {
  return declarations.reduce((value, declaration) => cutRecords(value, declaration.steps, declaration), result);
}

export { cutLongTextFields, longTextNote, normalizeLongTextDeclarations };
