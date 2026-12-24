import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import { noProcessState } from "../plugin/rules/noProcessState.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const processState = (name, kind) => ({ messageId: "processState", data: { name, kind } });

new RuleTester().run("jskit/no-process-state", noProcessState, {
  valid: [
    "const MAX_TICKETS = 20;",
    "const PURPOSES = Object.freeze([\"events\", \"socket\"]);",
    "const STATUS = Object.freeze({ open: 1, closed: 2 });",
    "const SKIPPED = new Set([\".git\", \"node_modules\"]);\nexport function skipped(name) { return SKIPPED.has(name); }",
    "const LIMITS = { entries: 500 };\nexport function limit() { return LIMITS.entries; }",
    "const operations = { list: 1 };\nfor (const name of [\"read\", \"write\"]) operations[name] = 2;\nexport { operations };",
    "const requestStates = new WeakMap();\nexport function remember(request, state) { requestStates.set(request, state); }",
    "const seen = new WeakSet();\nexport function mark(request) { seen.add(request); }",
    "export function createTickets() {\n  const tickets = new Map();\n  return { put(ticket, entry) { tickets.set(ticket, entry); } };\n}",
    "export function collect(rows) {\n  const byId = new Map();\n  for (const row of rows) byId.set(row.id, row);\n  return byId;\n}",
    "// readable-check: allow no-process-state - per-process: one compiled schema per distinct JSON schema, built from code\nconst schemas = new Map();\nexport function compiled(key, schema) { schemas.set(key, schema); }"
  ],
  invalid: [
    {
      code: "const tickets = new Map();\nexport function putTicket(ticket, entry) { tickets.set(ticket, entry); }",
      errors: [processState("tickets", "Map")]
    },
    {
      code: "export const sessions = new Set();\nexport function signIn(id) { sessions.add(id); }",
      errors: [processState("sessions", "Set")]
    },
    {
      code: "let pending = [];\nexport function flush() { const out = pending; pending = []; return out; }",
      errors: [processState("pending", "array")]
    },
    {
      code: "let userStates = {};",
      errors: [processState("userStates", "object")]
    },
    {
      code: "const challenges = [];\nexport const remember = (challenge) => challenges.push(challenge);",
      errors: [processState("challenges", "array")]
    },
    {
      code: "const tokens = {};\nexport function keep(user, token) { tokens[user] = token; }",
      errors: [processState("tokens", "object")]
    },
    {
      code: "const tokens = {};\nexport function forget(user) { delete tokens[user]; }",
      errors: [processState("tokens", "object")]
    },
    {
      code: "const seen = new Map();\nexport function drop(id) { seen.delete(id); }",
      errors: [processState("seen", "Map")]
    },
    {
      code: "const queue = [];\nexport function take() { return queue.splice(0, 1); }",
      errors: [processState("queue", "array")]
    },
    {
      code: "const counts = { total: 0 };\nexport function count() { counts.total++; }",
      errors: [processState("counts", "object")]
    },
    {
      code: "const state = { users: [] };\nexport function join(user) { state.users.push(user); }",
      errors: [processState("state", "object")]
    },
    {
      code: "const cache = {};\nexport function fill(entries) { Object.assign(cache, entries); }",
      errors: [processState("cache", "object")]
    },
    {
      code: "const LIMIT = 5, pausedUntil = new Map();\nexport function pause(kind, until) { pausedUntil.set(kind, until); }",
      errors: [{ ...processState("pausedUntil", "Map"), column: 18 }]
    },
    {
      code: "// readable-check: allow no-process-state - multi-instance gap: each copy keeps its own tickets, tracked\nconst tickets = new Map();\nconst sessions = new Map();\n" +
        "export function put(id, entry) { tickets.set(id, entry); sessions.set(id, entry); }",
      errors: [{ ...processState("sessions", "Map"), line: 3 }]
    }
  ]
});
