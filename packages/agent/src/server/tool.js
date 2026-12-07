import { jsonSchema } from "ai";
import { toolSchema } from "./schema.js";

/**
 * A tool is a plain object: { id, description, inputSchema (zod), execute(input, context) }, or with
 * `parameters` (a JSON Schema) in place of `inputSchema` for a tool defined elsewhere, whose own
 * `execute` checks its input. Wrappers may replace `execute` later (repeat reminders, messages
 * heard mid-reply), so it's read at call time; the tool is a copy, so a frozen definition still
 * makes a tool they can wrap.
 */
export function createTool(definition) {
  return { ...definition };
}

/**
 * Tools as the model is offered them, by their key: the schema in the form the model is shown,
 * input checked against the original before `execute` runs. The call keeps the model's own
 * arguments, in its own key order, as the next request and the transcript replay them: the parsed
 * input (keys in the schema's order, defaults added) goes only to `execute`, so the prompt cache
 * matches what the model wrote.
 */
export function modelTools(tools = {}) {
  return Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, {
    description: tool.description,
    inputSchema: tool.parameters ? jsonSchema(tool.parameters) : jsonSchema(toolSchema(tool.inputSchema), {
      validate: (value) => {
        const checked = tool.inputSchema.safeParse(value);
        return checked.success ? { success: true, value } : { success: false, error: checked.error };
      }
    }),
    execute: (input, context) => tool.execute(tool.parameters ? input : tool.inputSchema.parse(input), context)
  }]));
}
