---
title: Typed features
description: How JSKIT server code is written, rule by rule with a good and a bad example, and the lint rules that check it.
---

# Typed features

Read this page before writing or reviewing JSKIT server code: a feature,
provider, action, service, repository, route, error or test. Each rule says
what to do, why in one line, and shows good and bad code. `npm run lint`
reports the rules a machine can see ([checks](#checks)); the others are
checked by reading. The `server/feature-package` pattern in the
[source pattern library](/patterns/) is the smallest complete feature to copy.
Code that reads or writes a table starts from [data access](/guide/framework/data-access):
the table resource and its owner feature come first, and this page shapes the
code around them.

The [typed features heuristic](https://github.com/mobily-enterprises/jskit-ai/blob/main/packages/agent-docs/heuristics/typed-features.md)
maps keywords and lint findings to the section that fixes them. Client code
(composables, components, client factories and providers) follows the same
rule in [client features](/guide/framework/client-features).

## The rule

> Every collaborator a feature uses arrives through its declared JSKIT
> capabilities, and is typed where it is received and required, never probed,
> so each call has exactly one visible destination for a reader and for the
> code map.

- A **capability** is a value a feature `provides`, `requires`, may use
  (`optional`) or requires once every feature has booted (`late`), named by a
  **token** such as `"feature.invoices"`.
- A **collaborator** is an object or function with behaviour that code calls:
  a service, store, repository, runtime, router, publisher, catalogue, logger
  or clock. Plain data (an input, a record, a list, an options bag) is not one.
- A **slot** is a place that holds one value someone else supplies.
- A **refusal** is an error meant for the caller: bad input, not found,
  forbidden, conflict.

Following a call then takes one step: the parameter names its type, the type
names its file. The architecture inspector's code map takes the same step, so
it reports the call as exact instead of guessing from the method name.

## Features

### Feature files

**A `defineFeature` lives in `<Name>Feature.js`, its keys in one order, one
per line: `id, domain, owns, systemScope, requires, optional, late, hints,
provides, setup, actions, boot, shutdown`.** A `defineProvider` lives in `<Name>Provider.js`.

- `hints`, when present, maps the id of a required or late capability to
  the text boot prints when nothing provides it (what to register), so it
  follows the dependencies it explains.
- `defineFeature` also accepts `actionDefaults`; a feature does not use it:
  the fields its actions share come from one frozen constant, as
  [shared action fields](#shared-action-fields) says.

- `setup` builds each provided value with a named `create<Name>` factory from
  a module of its own, never inline. It returns exactly the keys `provides`
  names, or boot refuses it; a value only `actions` needs is built in
  `actions`, which receives the requires.
- `actions` is a method that returns `create<Name>Actions({ … })`.
- The hooks take `capabilities`, destructured and typed.

Why: every feature reads the same way, top to bottom.

```js
// good
const InvoicesFeature = defineFeature({
  id: "feature.invoices",
  owns: [invoiceResource],
  provides: {
    invoices: "feature.invoices"
  },
  /** @param {{ resources: { invoices: import("@jskit-ai/resource-runtime/server/types").ResourceHandle } }} capabilities */
  setup({ resources }) {
    return { invoices: createInvoices({ invoices: resources.invoices }) };
  },
  actions({ invoices }) {
    return createInvoiceActions({ invoices });
  }
});

// bad: the value built inline, the actions an inline array
setup: ({ resources }) => ({ invoices: { list: (options) => resources.invoices.queryAll({}, options) } }),
actions: ({ invoices }) => [{ id: "invoices.list", execute: () => invoices.list() }]
```

### Package manifest

**A package's manifest, `jskit.capabilities` in its `package.json`, lists
exactly what its features provide, and every capability they require beyond
the kernel's own (`runtime.actions`, `runtime.events`, `runtime.http`,
`runtime.bootstrap`) and those the package provides itself.** Late
capabilities are required; optional ones are not. A requirement no feature has stays only when
the package needs it at install time, such as the database its migrations
need, and `installRequires` marks it so; it stays in `requires` too.

Why: start-up resolves every package's requirements from the manifests, and
refuses a manifest that disagrees with the package's features, including an
`installRequires` mark on a capability a feature requires or `requires` does
not list. It logs, at every start, each requirement no feature has that
`installRequires` does not mark. Plain `jskit check` loads each application
package's features (the server providers `jskit.runtime.server.providers`
declares) and reports the drift before that (`manifest/capabilities`), each
capability to add or remove; it lists the unmarked requirements no feature has
for review.

```jsonc
// good: BooksFeature provides app.books and requires crud.contracts and runtime.actions
"capabilities": { "provides": ["app.books"], "requires": ["crud.contracts"] }

// good: the migrations need the database, which no feature requires
"capabilities": { "provides": ["app.books"], "requires": ["crud.contracts", "runtime.database"], "installRequires": ["runtime.database"] }

// bad: app.books missing from provides, crud.contracts from requires
"capabilities": { "provides": ["app.book"], "requires": [] }
```

### Capability types

**Each provided token has one `@typedef` in its package's `src/server/types.js`,
exported as `./server/types`. A type used in two or more files is named once
there.**

- Derive it from the factory, `ReturnType<typeof createInvoices>`, and name it
  after the token in PascalCase (`feature.invoices` is `Invoices`). Each token
  gets its own name, even when it aliases another type.
- Import a type from the package that owns it; never re-alias it through
  another module. A JSDoc `import("…")` is type-only, so a package cycle is no
  reason to hand-write one.
- Hand-write a contract only for a token with several implementations (such as
  `auth.service`), in its owning package, with optional operations marked
  optional.
- JSKIT's names: `ResourceHandle`, `ResourceCallOptions`, `SystemContext`
  (`@jskit-ai/resource-runtime/server/types`), `RuntimeKnex`,
  `RuntimeKnexQueryBuilder`, `RuntimeRouter`, `RuntimeLogger`, `RuntimeEnv`,
  `CrudService`, `CrudRepository`.

Why: a typed parameter tells a reader and the code map which file a call
reaches.

```js
// good: src/server/types.js
/** @typedef {ReturnType<typeof import("./invoices.js").createInvoices>} Invoices */
export {};
// a consumer in another package
/** @param {{ invoices: import("@local/invoices/server/types").Invoices }} dependencies */

// bad: spelled out at every use, or a hand-written interface of `any`
/** @param {{ invoices: ReturnType<typeof import("../../invoices/src/server/invoices.js").createInvoices> }} dependencies */
/** @typedef {{ list: (...args: any[]) => Promise<any> }} InvoiceReads */
```

### Typed collaborators

**Every factory, constructor, hook and helper that calls a collaborator
destructures it in its signature and types it with a JSDoc `@param`.**

- That includes `setup()`, `boot()` and `shutdown()`, route registrars,
  formatters and repository helpers. A hook that only passes capabilities on
  needs no type.
- Pure helpers (validators, mappers, id builders) are imported, never passed
  in.

Why: the type is what turns a call into one step.

```js
// good
/**
 * The invoices the feature provides.
 * @param {{ invoices: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }} dependencies
 */
function createInvoices({ invoices }) {

// bad: untyped, read from a bag in the body
function createInvoices(dependencies) {
  const invoices = dependencies.invoices;
```

### Required collaborators

**A collaborator is required: no `= null`, `= {}` or no-op default, no `typeof
x.method === "function"` probe, no `x?.method?.()` and no "x is required"
guard.**

- A default that is the production implementation stays: `fetchImpl =
  globalThis.fetch`, `now = Date.now`. One clock per factory.
- An *optional operation* is a contract method some real implementer lacks.
  An operation every implementer has, including one that refuses while its
  feature is switched off, is required and never probed.
- A per-call callback in an options bag is data: resolve it once with a named
  no-op, `const { onProgress = reportNoProgress } = options`.
- A public entry point that checks what an application hands it, such as
  `defineFeature()` checking a definition, is input validation and stays, with
  its [exception comment](#exceptions).

Why: the capability runtime already refuses to start without a required
token; a probe gives each call a second, invisible outcome.

```js
// good
function createReminders({ mailer, now = Date.now }) {
  async function send(invoice) {
    await mailer.send(invoice.email, { sentAt: now() });
  }

// bad
function createReminders({ mailer = null, onSent }) {
  async function send(invoice) {
    if (typeof mailer?.send !== "function") return;
    await mailer.send(invoice.email);
    onSent?.(invoice);
  }
```

### One shape per value

**A value arrives in one shape. Never accept `capability.service ||
capability` or `x?.value ?? x`.**

Why: production takes one branch and the tests take the other, so a reader
follows two.

```js
// good: a CRUD capability's service, and a test double with the same shape
const audits = auditsCapability.service;
createAuditing({ auditsCapability: { service: auditsDouble } });

// bad
const audits = auditsCapability.service || auditsCapability;
```

### Environment from the caller

**Code reads the environment its caller passes, typed `RuntimeEnv`. Only the
application's entry point reads `process.env`, and passes it on.**

- A third-party client is a named default resolved once in the factory that
  owns it: `mailClient = createMailClient(config)`.
- An application loads `.env` once per process, in one module every entry
  point calls.

Why: a function that falls back to the process environment hides a caller
that forgot to pass one, and every test inherits the developer's shell.

```js
// good
/** @param {{ env: import("@jskit-ai/kernel/server/types").RuntimeEnv }} options */
function createMailer({ env }) {
// server.js, the entry point
const mailer = createMailer({ env: resolveRuntimeEnv() });

// bad
function createMailer({ env = process.env } = {}) {
```

### Optional tokens

**A slot is an `optional` token with a named default, resolved once in
`setup()` with `??`.**

- The declaring package names the default beside the slot's type
  (`sequentialNumbering`).
- `X | null` appears only at the receiving hook; what `setup()` builds
  receives the value as required. A disabled implementation is a named value
  (`DISABLED_MAILER`), never `null`.
- Anything that holds one value is a slot, however it is named (`set*`,
  `register*`, `attach*`). Catalogues stay catalogues: routes on
  `http.router`, contributors on `runtime.bootstrap`, listeners on
  `runtime.events`, actions and placements.
- When the slot's supplier requires the slot's owner, the two form a cycle.
  Split the part of the owner the supplier needs into its own feature. Until
  then the setter stays, with a `cycle:` [exception comment](#exceptions), and
  is cleared at shutdown. A value with no default that the owner reads only
  when called is no slot: it is a [late requirement](#late-requirements).

Why: a slot filled later makes a call's destination depend on what ran
before.

```js
// good: the owner declares the slot and resolves it once
optional: {
  numbering: "feature.invoices.numbering"
},
/** @param {{ numbering: import("./types.js").InvoiceNumbering | null }} capabilities */
setup({ numbering }) {
  return { invoices: createInvoices({ numbering: numbering ?? sequentialNumbering }) };
},
// another package fills it by providing the token
const YearlyNumberingFeature = defineFeature({
  id: "feature.yearly-numbering",
  provides: {
    numbering: "feature.invoices.numbering"
  },
  setup: () => ({ numbering: yearlyNumber })
});

// bad
let numbering = sequentialNumbering;
function setNumbering(next) {
  numbering = next;
}
```

### Late requirements

**A capability that closes a ring and is read only when called, such as by a
row policy, is `late`: the kernel resolves it once every feature has booted,
and code reads it from the capabilities object at call time, never in
`setup()` or `boot()`.**

- Split the ring first ([capability cycles](/guide/framework/data-access#capability-cycles)).
  A late requirement is for a ring a call-time read closes, after splitting
  is not possible or not wanted.
- `late` maps local names to tokens, as `requires` does, with names no other
  map of the feature uses. It never names a token the feature provides,
  requires or takes as optional.
- It is required: when nothing provides it, start-up fails at the end of
  boot, naming the feature and the token, and the package manifest lists it.
- A row policy reads it from `requires`
  ([data access](/guide/framework/data-access#late-requirements)). A value
  `setup()` builds receives the capabilities object, typed, and reads the
  late name in its methods; `setup()` never destructures it. A read before
  every feature has booted throws, naming the feature, the name and the token.

Why: the token is declared and the kernel resolves it once, so a call's
destination never depends on what ran before, as it does with a setter.

```js
// good: the token declared late; the factory reads it when a report runs
late: {
  evidence: "evidence.files"
},
/** @param {{ resources: { auditEntries: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }, evidence: import("@local/evidence/server/types").EvidenceFiles }} capabilities */
setup(capabilities) {
  return { reports: createAuditReports({ capabilities }) };
},

// bad: destructured in setup, before every feature has booted; start-up fails
setup({ resources, evidence }) {
  return { reports: createAuditReports({ entries: resources.auditEntries, evidence }) };
},
```

### Owned state

**A capability owns its state: built in `setup()`, started in `boot()`,
stopped in `shutdown()`. No module-level registry, and no module state
filled after construction.**

- A private memo cache that nothing fills after construction is fine, and so
  is a private concurrency guard over a process-wide resource, with a comment
  saying so.
- No late-bound closures between two tokens of one feature: the consumer
  requires the other token.
- `boot()` and `shutdown()` receive what the feature requires, as `setup()`
  does, and its own setup's values second, as `outputs`:
  `boot(capabilities, { outputs })`.
- A periodic job is such a capability; JSKIT ships no scheduler. `setup()`
  builds the job, `boot()` starts its timer (`setInterval(runOnce,
  everyMs).unref()`), `shutdown()` clears it and awaits a run in progress, and
  tests call `runOnce()` itself. Every server runs the timer, so a run takes
  its rows with `claim()` ([data access, Layer 4](/guide/framework/data-access#layer-4-locks)).

Why: module state is shared by every runtime in the process and outlives
`shutdown()`.

```js
// good
setup() {
  return { jobs: createJobQueue() };
},
boot(_capabilities, { outputs }) {
  outputs.jobs.start();
},

// bad
const handlers = new Map();
export function registerHandler(name, handler) {
  handlers.set(name, handler);
}
```

### Multi-instance state

**State a later request must find (a single-use ticket, a challenge, a
session, a user's or a token's state, a pause) lives in the database or
another store every copy shares, never in a module-level collection. Only
data that is truly the process's own stays in its memory.**

- Every JSKIT app is multi-instance by default: several copies behind a load
  balancer, with no sticky routing
  ([more than one server](/guide/app-setup/more-than-one-server)).
- `jskit/no-process-state` reports a module-level `new Map()`, `new Set()`,
  array literal or object literal declared with `let` or `var`, or declared
  with `const` and changed by a function in the module: a mutating method
  (`set`, `add`, `delete`, `clear`, `push`, `splice` and the like), a written,
  incremented or deleted member, or `Object.assign` onto it.
- Not reported: a frozen value, a lookup table nothing changes, a table the
  module's own top-level statements fill while it loads, and a `WeakMap` or
  `WeakSet`, which is keyed by objects that die with their request.
- Truly per-process data (a cache built from code, a registry filled at
  boot, a per-process connection pool, a process's own child processes) says
  so: `// readable-check: allow no-process-state - per-process: <what it is>`.
  A known gap, state a later request must find that one process still keeps,
  says `multi-instance gap: <what>, tracked` instead, and is listed in
  [more than one server](/guide/app-setup/more-than-one-server).
- The rule reads module scope only. A `create*` factory's own `Map` or `Set`
  is not reported: most belong to one call, one child process or a registry
  filled at boot, and the code alone cannot tell them from a factory built
  once per process that keeps request state. Review a factory's collections
  by reading them, against the same rule: a factory's own collection is
  per-process when it holds a connection, client or token cache, a registry
  filled at boot, the state of one call or one socket, or a flag that only
  skips a check the database still makes; it is a gap when a later request on
  another copy must find what it holds (a ticket, a used token, a lock, a due
  mark) or when it alone decides access.

Why: what one copy keeps in its memory, the other copies never see, so a
ticket asked for on one copy is refused on another, and a stop sent to
another copy stops nothing.

```js
// good: the ticket is in a store every copy shares
function createConnectionTickets({ store }) {
  return Object.freeze({
    put: (ticket, entry) => store.put(ticket, entry),
    take: (ticket) => store.take(ticket)
  });
}

// good: per-process data that says so
// readable-check: allow no-process-state - per-process: one compiled schema per distinct JSON schema, built from code
const validationSchemas = new Map();

// bad: a ticket put on one copy is missing on the others
const tickets = new Map();
export function putTicket(ticket, entry) {
  tickets.set(ticket, entry);
}
```

### Shutdown mirrors setup

**`shutdown()` releases exactly what `setup()` registered, with no `?.()` or
`?? []` guard, and returns early only where `setup()` returned without
building anything.**

- When a `register()` returns its release, keep it and call it at shutdown.
- A feature whose capability can be switched off still returns the key
  `provides` names, as its named disabled value (`DISABLED_REMINDERS`), so
  boot accepts it and `shutdown()` stops it either way; an early return that
  provides nothing belongs only to a feature whose `provides` is empty.

Why: a guarded release hides a setup that never ran, or one that ran twice.

```js
// good
setup({ events }) {
  if (!config.remindersEnabled) return { reminders: DISABLED_REMINDERS };
  return { reminders: createReminders({ events }) };
},
shutdown(_capabilities, { outputs }) {
  return outputs.reminders.stop();
}

// bad
shutdown(_capabilities, { outputs }) {
  return outputs.reminders?.stop?.();
}
```

### Loggers

**The logger is required, typed `RuntimeLogger`, and called pino-style:
`logger.warn({ error, ...fields }, "Sentence.")`.**

- Only where a real caller may omit it does it default to the kernel's
  `silentLogger` (`@jskit-ai/kernel/server/runtime/logger`). Never `logger =
  null` with `if (!logger) return`, and never `logger = console`.
- The foundations' logger options serialize `error` like `err`, so the message
  and stack are kept.

Why: one shape keeps every log line searchable by its fields.

```js
// good
logger.warn({ error, invoiceId }, "The reminder failed; the next run retries it.");

// bad
logger?.warn?.(`Reminder failed: ${error.message}`);
```

## Actions

### Action creators

**A feature's actions come from one `create<Name>Actions({ <capability> })`,
destructured, in `<name>Actions.js`. Each definition is a frozen literal
inside it, and so is the list.**

- Each id is a string literal or an `ACTION_*` module constant, exported for
  the routes that run it.
- Actions of another concern live in a file named after that concern.
- The capability keeps the provider's name (`invoices`, not
  `invoicesService`); only a second version of one capability gets a role name
  (`unauditedInvoices`).

Why: a reader finds every action, and the method it reaches, in one place.

```js
// good
const ACTION_LIST_INVOICES = "invoices.list";

/** @param {{ invoices: import("./types.js").Invoices }} dependencies */
function createInvoiceActions({ invoices }) {
  return Object.freeze([
    Object.freeze({
      ...QUERY_ACTION,
      id: ACTION_LIST_INVOICES,
      input: listInvoicesInput,
      execute: (input, context) => invoices.list(input, { context })
    })
  ]);
}

export { ACTION_LIST_INVOICES, createInvoiceActions };

// bad: positional, and built by a helper
function createInvoiceActions(invoices) {
  return [queryAction("invoices.list", invoices.list)];
}
```

### One-line execute

**`execute: (input, context) => service.method(…)` makes exactly one call:
no `async` or `await`, no body, no envelope, no helper that builds or strips
it, and no `input || {}`.**

- The service returns the final result, its JSON:API document included.
- A key that must not reach the service is destructured in the parameters:
  `execute: ({ workspaceSlug, ...changes }, context) => invoices.update(changes, { context })`.
- Flags go into the input or the context, never into a third argument.
- A CRUD custom action keeps its declaration's own
  `execute: ({ input, context, service }) => service.method(…)`, and its map
  key names it; never write an id equal to the default crud-core builds.

Why: each action shows the one method it reaches.

```js
// good
execute: (input, context) => invoices.send(input, { context })

// bad
execute: async (input = {}, context) => {
  const invoice = await invoices.send(input || {}, { context });
  return { data: invoice };
}
```

### Shared action fields

**Fields many actions share (`version`, `kind`, `channels`, `surfaces`) come
from one frozen constant per kind, spread first into each literal. The other
keys follow in this order: `id, input, output, permission, events, execute`.**

- An application keeps one query and one command constant in its shared
  package; a package defines its own only when its values differ.
- An empty `events` is left out.

Why: each literal reads complete, and one edit changes every action's
channels.

```js
// good
const QUERY_ACTION = Object.freeze({
  version: 1,
  kind: "query",
  channels: ["api", "automation", "internal"],
  surfaces: ["app"]
});

// bad: half the fields in the feature's actionDefaults, half in each literal
defineFeature({ actionDefaults: { channels: ["api"] }, … });
Object.freeze({ id: ACTION_LIST_INVOICES, kind: "query", … });
```

### Action permission

**An action's `permission.require` is `"none"`, `"authenticated"`, `"all"` or
`"any"`. A `permission` object without `require` means `"authenticated"`; an
action with no `permission` at all requires nothing (`"none"`). A list of
permissions needs `require: "all"` or `"any"`.**

- The kernel refuses at startup a list with any other `require`, and `"all"`
  or `"any"` with an empty list, since either would let every signed-in caller
  run the action.

Why: a list nothing reads looks like a check and checks nothing.

```js
// good
permission: { require: "all", permissions: ["invoices.write"] }

// bad: refused at startup; without "all" or "any" the list would not be read
permission: { permissions: ["invoices.write"] }
```

### Strict action inputs

**An action's input is validated in create mode, the default: `required` is
enforced and defaults are applied. Only an action that updates part of a
record declares `mode: "patch"`; a command never does.**

- Patch mode skips `required`, so a service keeps its guard for a field a
  patch input lists as required.
- An input field lists its allowed values with `enum`; the kernel refuses
  `oneOf` on an input field at startup, because json-rest-schema checks no
  `oneOf` and the field would accept any value.
- A check of the input that the schema cannot make until the application
  runs (a value only boot resolves, such as the types a CRUD read's includes
  reach) is the definition's `checkInput(input)`, never a check inside
  `execute`. The kernel runs it on the validated input before the action and
  answers the field errors it throws (`createValidationError`) as an
  `ACTION_VALIDATION_FAILED`, exactly as a schema refusal, so HTTP clients and
  assistant tools are told the field to correct.

Why: a command whose required field is never enforced reaches the service
without it.

```js
// good
input: { schema: sendInvoiceSchema }                  // a command: invoiceId is enforced
input: { schema: invoiceChangesSchema, mode: "patch" } // a partial update

// bad: a command in patch mode, so its required invoiceId is never enforced
input: { schema: sendInvoiceSchema, mode: "patch" }
```

### No idempotency

**An action declares no idempotency; the kernel refuses the field at startup.
An action that must tolerate a repeated request handles it in its own domain
(a unique key, an upsert, a state check) and says so in a comment where that
is not obvious.**

Why: a label nothing enforces promises a guarantee nobody keeps.

```js
// good: the service returns an invoice that is already sent unchanged
execute: (input, context) => invoices.send(input, { context })

// bad
idempotency: "optional",
```

### The action policy

**A rule every action of an application obeys (who may run it, the record it
acts within, the scope it runs in) is data in each definition's
`extensions`, applied by the application's one `runtime.actions.policy`.
Never a helper that wraps every definition.**

- `input(definition)` runs once, when the action is registered, and returns
  the input schema the action is validated and listed with.
- `execute({ definition, input, context, run })` runs on every execution,
  after the kernel's channel, surface, permission and input checks, and calls
  `run(input, context)` with what the action should receive. It can refuse,
  adjust the input or context, or run the action inside a scope.
- The policy comes from a provider (a feature requires `runtime.actions`,
  which would close a cycle), and passes every action whose `extensions` it
  does not recognise straight to `run`.

Why: a wrapper makes every definition's `execute` the wrapper's, so neither a
reader nor the code map sees the call it makes.

```js
// good
Object.freeze({ ...COMMAND_ACTION, id: ACTION_UPDATE_NOTE, extensions: { records: OWNER_ONLY }, execute: (input) => notes.update(input) })
const RecordScopePolicyProvider = defineProvider({
  id: "app.action-policy",
  provides: {
    policy: "runtime.actions.policy"
  },
  setup: () => ({ policy: recordScopePolicy })
});

// bad
withRecordScope({ id: ACTION_UPDATE_NOTE, …, execute: (input) => notes.update(input) }, { ownerOnly: true })
```

### Request context

**A package reads the request, the actor and the workspace from an action
context one way, through the kernel's readers, and its actions pass the
context one way.**

- `resolveRequest(context)`, `resolveActor(context)` and
  `resolveActorId(context)`, from
  `@jskit-ai/kernel/server/actions/actionContributorHelpers`.
- The workspace comes from the context only. A record's workspace may be
  checked against it, never used as a fallback.
- `?.` and `|| null` variants count as different forms.

Why: each form treats an absent actor differently, so one action behaves
differently depending on its path.

```js
// good
const actorId = resolveActorId(context);

// bad
const actorId = context?.actor?.id || options.context?.user?.id || null;
```

## Services and repositories

### Resource first

**Every table has one table resource, and only its owner feature reads or
writes it, through the handle it lists in `owns`. A repository holds the
owner's queries on its handles (a plain CRUD feature's repository is the
handle itself); a service calls repositories and other features' services or
capabilities, and never builds a query or reaches another feature's table.** [Data access](/guide/framework/data-access)
gives the five layers, from one record to reports.

Why: ownership, the row policy, validation and audits run only on the
resource's path; Knex in a repository skips all of them.

```js
// good

/**
 * The owner's repository, on its handle.
 * @param {{ receivals: import("@jskit-ai/resource-runtime/server/types").ResourceHandle }} handles
 */
function createReceivalsRepository({ receivals }) {
  /**
   * @param {string} id
   * @param {string} arrivedAt
   * @param {import("@jskit-ai/resource-runtime/server/types").ResourceCallOptions} options
   */
  function markArrived(id, arrivedAt, options) {
    return receivals.patch(id, { status: "arrived", arrivedAt }, options);
  }

  return Object.freeze({ markArrived });
}

// bad
function markArrived(id, arrivedAt) {
  return knex("receivals").where({ id }).update({ status: "arrived", arrived_at: arrivedAt });
}
```

### Validated input as is

**A method that receives an action's validated input takes it as it is: no
`input = {}`, no `input?.x` and no second parse of what the schema checked.**

- Destructure with the schema's absent value: `{ name, note = "" }`.
- A contract operation other callers reach drops `= {}` and `?.` too, since
  the contract types its input, and still validates what it receives.

Why: two validators drift apart, and the service seems to accept values the
action refuses.

```js
// good
async function rename({ invoiceId, name }, { context }) {

// bad
async function rename(input = {}, options = {}) {
  const name = String(input?.name || "").trim();
```

### Options and defaults

**Resolve each default once, at the feature or the public entry point; below
it, destructure and use.**

- An options bag whose fields are optional by contract keeps `options = {}`,
  with no `?.` or second `|| {}` on it. Pass it on as `options`, or as the
  `txOptions` that `withTransaction` hands its work inside a transaction.
- A parameter or bag no caller passes is dropped and its values written in
  place. A helper's argument takes no default unless a real caller omits it,
  and a default never comes before a required parameter.
- Two behaviours are two methods: no boolean mode parameter and no `skip*`
  flag. A construction-time setting, and a boolean that is column data
  (`setArchived({ archived })` behind `archive` and `restore`), are fine.

Why: a value with two defaults has two meanings, and a mode flag hides a
second method inside the first.

```js
// good: one page, as a list shows it
async function list(filters, page, options = {}) {
  return invoices.query({ filters, page }, options);
}

// bad
async function list(filters = {}, options = {}) {
  const context = options?.context || null;
}
async function save(invoice, skipAudit = false) {
```

### Frozen results

**Every `create*` returns `Object.freeze({ … })` of named inner functions.
Action definitions and their lists are frozen too.**

Why: a caller cannot replace a member, and each member has a name the code
map shows.

```js
// good
function createInvoices({ invoices }) {
  async function list(filters, options) { … }
  async function send(input, options) { … }
  return Object.freeze({
    list,
    send
  });
}

// bad
return { list(query) { … }, send: async (input) => { … } };
```

### Named members

**A factory exposes another factory's functions by name, never by spreading
its result.**

- Spreading is for a `decorateService` or `decorateRepository` over the JSKIT
  CRUD service or repository, whose members are the contract's, and for data.

Why: a spread hides where a member comes from, and a later spread silently
replaces an earlier member.

```js
// good
return Object.freeze({
  list: reads.list,
  send: writes.send
});

// bad
return Object.freeze({ ...createInvoiceReads(dependencies), ...createInvoiceWrites(dependencies) });
```

### One helper per package

**Each pure helper exists once per package and is imported. A helper the
kernel owns is imported from it. A non-pure check two packages make the same
way (is this user an operator) is a member of its owner's capability.**

- The kernel's `@jskit-ai/kernel/shared/support/normalize` holds
  `normalizeText` (every falsy value is empty), `toText` (only `null` and
  `undefined` are), `isRecord` and their siblings; check each call site's
  meaning of 0 and false before replacing a copy.
- A helper two packages of an application use lives in its shared package,
  never inside one of them.
- A component's closure over its own state is not a helper: a function of at
  most two statements in `<script setup>` whose every outside name is a
  binding `<script setup>` declares (not an import or a global). Two pages
  that reload their own resources the same way keep their own `reload()`;
  sharing it would take a module that receives each page's state.

Why: the kernel's helpers fix one meaning of empty, and a copy brings its own.

```js
// good
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

// bad: a third copy, with its own idea of empty
function normalizeText(value) {
  return String(value || "").trim();
}
```

### One reader per fact

**A fact that a call's options or context carry is read through its owner's
helper, never by hand.**

| Fact | Reader |
| --- | --- |
| the signed-in user | `resolveActor(context)`, `resolveActorId(context)` |
| a tagged result's records, or its document | `simplifyJsonApiResult(result)`, `jsonApiResultValue(result)` (`@jskit-ai/http-runtime/shared`) |
| a collection's next-page cursor | `jsonApiNextCursor(document)` (`@jskit-ai/http-runtime/shared`) |
| a created record's id | `resolveCrudJsonApiEntityIdFromResult(result)` (`@jskit-ai/crud-core/server/serviceEvents`) |
| a CRUD record change's event | `buildCrudRecordChangedEvent({ namespace, operation, entityId, audience })` (`@jskit-ai/crud-core/server/serviceEvents`) |
| the workspace a request asks for, before any action context | `requestedWorkspaceScope(request)` (`@jskit-ai/workspaces-core/server/support/workspaceRouteInput`) |
| a context's workspace id | `resolveWorkspaceScopeValue(context)` (`@jskit-ai/resource-runtime/server`) |

A call's transaction is not a fact to read: pass `options` on, and inside a
transaction the `txOptions` that `withTransaction` hands its work
([Transactions](/guide/framework/data-access#transactions)).

Why: each reader knows every place JSKIT keeps its fact (a tagged result's
wrapper, the actor in a context), and a hand read misses one.

```js
// good
const actorId = resolveActorId(context);

// bad
const actorId = context?.actor?.id || context?.auth?.userId || null;
```

### Every row

**A server-side read that needs every row it matches reads them with the
handle's `queryAll(params, options)`. A `query()` names its page size, and
answers one page.** [Reads shaped for the screen](/guide/framework/data-access#reads-shaped-for-the-screen)
gives the rules and examples.

### Narrow in the query

**A read asks for exactly the rows the code uses: its filter, sort, limit,
existence check and count go in the read, never in code over the rows it
answered.** [Narrow in the query](/guide/framework/data-access#narrow-in-the-query)
gives the rules and examples.

### Lists read related rows in batches

**A read that builds a list fetches its related rows in batches, an id-list
query per related table, and groups them in memory, so its query count follows
the tables and pages it reads, not the rows.** [Reads shaped for the
screen](/guide/framework/data-access#reads-shaped-for-the-screen) shows how.

### Bounded access checks

**A row policy costs what the rows its query reads cost, never what the
subject's stored history costs, and a write decides access once instead of
paying a read policy for every row it writes.** [Layer
1](/guide/framework/data-access#layer-1-the-table-resource) has the policy's
shape and [Layer 3](/guide/framework/data-access#layer-3-many-rows-at-once)
the batch writes.

### Routes

**A route does HTTP work only (status, cookies, redirects) and runs an action
for anything that reads or writes the domain.**

- Registration lives in `registerRoutes.js`, or in `<concern>Routes.js`
  exporting `register<Concern>Routes` when there are several.
- One handler shape: a named async function that sends what
  `request.executeAction({ actionId: ACTION_X, input })` returns.
- A route that runs one action names it in `actionId`, as an `actionRoute`
  always does. On a route the auth policy signs in (`auth: "required"` or `"own"`), the kernel then checks that
  action's channel, surface and permission before anything the request sends
  is validated or read, so a caller the action refuses gets its 401 or 403,
  never the field errors of the query, path or body: it checks them in the
  context the route's `executeAction()` gives the action, with the route's
  params as the input the context contributors read (a workspace route's
  `workspaceSlug`). Never repeat the action's `permission` on the route to get
  that order. A route whose handler gives its action a surface, channel or
  context of its own (`executeAction({ surface })`, `{ context }`) names no
  `actionId`, since the check before validation would not have them, nor does
  one whose action finds its scope in the query or body, excused with
  `readable-check: allow route-action-id - action scope: <where>`. A public
  route's action is checked where its handler runs it. `jskit/route-action-id`
  reports a route that runs one action and names none.
- The auth policy signs the caller in before validation: a signed-out caller
  of a route with `auth: "required"` or `"own"` gets 401
  `auth.session.required`, whatever its query, path or body. A policy context
  resolver and an `ownerResolver` read `request.params` as the request sent
  them, before validation. An application hook that signs the caller in runs
  before the policy: an `onRequest` hook, or a `preValidation` hook registered
  before the policy's plugin loads; a `preHandler` hook runs after it.
- A route that bypasses actions (a provider's callback) gets its own named
  registrar and reads with `await request.callOptions()`
  ([data access](/guide/framework/data-access#layer-1-the-table-resource)).
  Summaries are sentences.
- A route that repetition can abuse (sign-in, codes, sending email) declares
  `rateLimit: { max, timeWindow }`, which the kernel enforces per client
  address and refuses with 429, `kernel.http.rateLimited` and `Retry-After`,
  the wait worded in seconds under a minute, in minutes under an hour and in
  hours from an hour, rounded up (`params.count` in `params.unit`, with the
  `messageCode` `kernel.http.rateLimitedMinutes` or
  `kernel.http.rateLimitedHours`; `params.retryAfterSeconds` the seconds).
  A limit worth changing per application is read from its config, as
  `config.auth.rateLimits` is.
- A route's `body` is validated by the kernel, on every method, DELETE
  included. A request without a body is validated as an empty one: a body
  validated in `create` or `replace` mode answers 400 `validation_failed`
  naming its required fields, and one in the default `patch` mode, or with no
  required fields, reaches the handler as `{}`. A body that is not a JSON
  object answers 400 with the field error `request: "must be object"`. On the
  client, a `useCommand()` DELETE sends its parsed input as the body when the
  command declares `input` or `buildRawPayload`.

Why: an action is the one place a domain operation's policy, input and
events are declared.

```js
// good
router.register("POST", "/api/invoices/:invoiceId/send", { auth: "required", actionId: ACTION_SEND_INVOICE, meta: { summary: "Sends an invoice." } },
  async function sendInvoice(request, reply) {
    reply.code(200).send(await request.executeAction({ actionId: ACTION_SEND_INVOICE, input: request.input.params }));
  });

// bad: the route reads storage itself
router.register("GET", "/api/invoices", {}, async (request, reply) => reply.send(await invoices.queryAll({}, { context: request })));

// bad: the action's permission repeated on the route, which still answers a caller without it with field errors
router.register("POST", "/api/invoices/:invoiceId/notes", { auth: "required", permission: "invoices.write", body: noteBody }, addNote);
```

## Errors

### Refusals carry their own code

**A refusal is `new AppError(status, message, { code, params })`, or a
subclass of `AppError`, with a code of its own: one code per distinct
sentence, and `params` for the values in it.**

- One code convention per package (`billing.invoice.notFound`); codes are
  stable and never numbered.
- Where callers branch on a shared code, keep it and add a `messageCode` (and
  `messageParams`) per sentence. Input validation that carries per-field
  `details` may share one code.
- An error class extends `AppError` and gives each refusal its own code. One
  that takes extra fields destructures them and forwards the rest to `super`
  (`constructor(message, { approval, ...options })`), so each construction
  passes its own code. A project's coded builder, such as
  `billingError(message, code)`, is fine when every call passes its own code. A function converting a caught error is
  `to<What>Error(error, …)`; one returning refusal text is `*Message`.
- The kernel's `NotFoundError`, `ConflictError` and `DomainError` default to
  one shared code, so each call passes its own.

Why: a client tells refusals apart by their code and shows each in the
user's language ([translation](/guide/framework/translation)).

```js
// good
throw new AppError(409, "The invoice is already sent.", { code: "billing.invoice.alreadySent" });
throw new AppError(422, "The note is too long.", { code: "billing.note.tooLong", params: { max: 500 } });

// bad
throw new AppError(409, "The invoice is already sent.");
throw new NotFoundError("Invoice not found.");
```

### Internal failures are plain errors

**An internal invariant or an unexpected failure is `throw new Error(message)`.
The caller sees "Internal server error." and the message stays in the log.**

- JSKIT's HTTP handler shows an `AppError`'s message at any status, so an
  `AppError` at 5xx is only for a failure the caller can act on.

Why: an internal failure dressed as a refusal leaks its details and promises
the caller a fix it cannot make.

```js
// good
throw new Error(`Invoice ${invoiceId} has no ledger entry.`);

// bad
throw new AppError(500, `Invoice ${invoiceId} has no ledger entry.`, { code: "billing.ledger.missing" });
```

### One construction per error

**An error gets its status and code when it is constructed, never patched on
afterwards.**

Why: a patched `Error` is neither a coded refusal nor a hidden failure, and
the next edit drops the patch.

```js
// good
throw new AppError(404, "Invoice was not found.", { code: "billing.invoice.notFound" });

// bad
throw Object.assign(new Error("Invoice was not found."), { statusCode: 404 });
```

### Failures are logged, not swallowed

**A best-effort `.catch` around a collaborator call logs the error and
carries on.**

- A silent catch stays only for cleanup on platform objects
  (`response.body.cancel()`), for queue tails whose error reaches the queued
  caller, and for client best effort, each with a short comment saying so.

Why: a collaborator call's failure can be a wiring `TypeError`, and
`() => {}` hides it with the rest.

```js
// good
publisher.publish(event).catch((error) => logger.warn({ error, eventId: event.id }, "Publishing failed; the record is saved."));

// bad
publisher.publish(event).catch(() => {});
```

## Tests

### Doubles use documented seams

**A test double replaces an owner only through its documented seams (an
injected collaborator, a provider client, an option), with the real shape.
It never copies an internal protocol such as an id format or a stream
frame.**

- Complete a double with the method the code calls, returning its neutral
  value; never shape production code around a double.

Why: an owner's seams are its contract; its id formats and stream frames
change with its package.

```js
// good
const invoices = createInvoices({ invoices: resources.invoices, mailer: { send: async () => ({ accepted: true }) } });

// bad: production code that exists for the double
if (typeof mailer.send !== "function") return;
```

### Tests are not callers

**A parameter, option or default that only tests pass, or a method only test
doubles lack, is no reason to keep it: drop the seam and complete the
double.**

- One named clock per factory (`now = Date.now`) is a platform default, not a
  test seam.

Why: a factory's parameters are its contract with the features that call it,
and a test is not one of them.

```js
// good
function createReminders({ mailer, now = Date.now }) {

// bad
function createReminders({ mailer, now = Date.now, skipDelay = false, testHooks = {} }) {
```

### No test-only exports

**A module exports only what other production modules import; an actions
file exports its creator and its `ACTION_*` ids. Tests reach everything else
through the feature, and pure helpers through `__testables`.**

- `__testables` holds pure helpers only, never one that touches a
  collaborator or reads request facts.

Why: `__testables` is the one way a test reaches inside a module, so every
other export is production API.

```js
// good
const __testables = Object.freeze({ nextInvoiceNumber });
export { createInvoices, __testables };

// bad
export function resetInvoiceCacheForTests() {
  cache.clear();
}
```

### Query counts at realistic sizes

**A list, batch or write path's database test proves with
`expectFlatQueries()` that its statements follow the tables and pages it
reads, not the rows.** [Tests](/guide/framework/data-access#tests) gives the
one-line test.

### Test files run in parallel

**A test suite runs its files in parallel, as many at a time as the machine's
test budget allows: never one file at a time, and never more than the machine
can take. Node's test runner runs through `jskit test`; Vitest's `maxWorkers`
comes from `testConcurrency()`, and Playwright's `workers` from
`browserTestWorkers()`, half of it, as each worker drives a browser and often
its own app server, and no more than the memory available holds at the peak
the last run's largest app server reached.**

- The budget is `V64_TEST_CONCURRENCY` when it is a positive whole number (a
  host's variable, not JSKIT's: the budget a host or test runner sets for the
  machine's test slots, read when set), otherwise half of
  the CPUs the process may use, rounded down and at least 1: a 2-vCPU VPS runs
  one file at a time, an 8-thread machine four, and a container or slice whose
  cgroup `cpu.max` quota gives it 3 CPUs of a 16-thread machine one
  (`availableCpus()`).
- `jskit test` (from `@jskit-ai/jskit-catalog`) takes `node --test`'s
  arguments and sets `--test-concurrency` to the budget.
  `testConcurrency()` from `@jskit-ai/jskit-catalog/test-budget` returns the
  same number for a config.
- `jskit test` starts the files whose last run took longest first, from the
  times it records, and a file with no recorded time before them all, so a
  long file never starts last and runs on alone; `node --test` itself starts
  them by name. With `--test-shard=<index>/<total>` it picks each shard's
  files by name, as `node --test` does, so a shard is the same files on every
  machine.
- A Node test file is named `<name>.test.js`, and a database test
  `<name>.integration.test.js`: given no files, `jskit test` runs node's
  default pattern, less the files under a `support/` or `fixtures/` folder or
  `src/test/` not named as tests and the browser test files
  (`<name>.browser.test.js`, which are Playwright specs), and fails on a
  `tests/` file it would leave out, such as `<name>.integration.js` or
  `<name>.spec.js`, and on a run that takes no test file at all, before it
  prepares any test database.
- Given files or globs (`npm test -- tests/server/orders.test.js`), it runs
  those, less another runner's: browser test files, and files not named as
  Node tests that sit in an `e2e/` or `browser/` folder or import Vitest or
  Playwright (`<name>.vitest.js`, `<name>.spec.ts`). So `--list` names only its
  own, and a host sends the rest to their runner; naming only another runner's
  files is refused. A file or glob that matches no file fails the run before
  anything runs, naming it, so a mistyped or moved file never runs the whole
  suite in its place.
- A helper or fixture that tests import goes under `test/support/` or
  `test/fixtures/`, named as no test is (not `test-*.js`, `*.test.js`,
  `*_test.js` or `*-test.js`): `jskit test` fails a file it takes that declares
  no tests, naming it.
- No script passes a fixed concurrency or worker count. `jskit check` fails a
  package script that runs `node --test` directly or passes one, a Vitest
  config those scripts use whose `maxWorkers` does not come from
  `testConcurrency()`, and a Playwright config whose `workers` do not come from
  `browserTestWorkers()` of `@jskit-ai/jskit-catalog/browser-tests` or
  `browserTestConfig()`: one worker for each budget thread started twice the
  browsers and servers the runner gave ([test-run rules](#test-run-rules)).
- The servers `browserTestConfig()` starts for a local run record, as they
  stop, the peak resident memory (`VmHWM`, with every process under it) of
  the largest of them still running, on Linux. The next run takes no more
  workers than the memory available (its cgroup's limit where one applies)
  holds at that peak, at least one, and prints why: `[browser-tests] 2
  workers, not the 4 the test budget allows: 5.0 GiB of memory is available,
  and the largest app server peaked at 2.0 GiB in the last run (only the app
  servers are measured, not the browsers or Playwright's own processes).`
  Only the app servers are measured: a browser, a Playwright worker or a Node
  test process that grows is not held back by it.
- Each file isolates what it shares: a port the system picks (`listen(0)`), a
  directory from `mkdtemp`, its own database or schema with a name no other
  file uses, its own Vite `cacheDir` for each dev server it starts (Vite
  replaces a shared dependency cache under servers still reading it), and no
  writes into the source tree. Files that collide are isolated, never
  serialised. A database test file gets its own copy of `TEST_DB_NAME` from
  `jskit test --databases`, and a scratch database beside it from
  `createPackageTestKnex()`; a run whose databases let fewer files run at
  once than the budget says why and fails
  ([integration test databases](../app-setup/database-layer.md#integration-test-databases)).
- A test run never writes the files an app keeps in its own folder by default,
  its uploads (`JSKIT_STORAGE_FS_BASE_PATH`, `data/storage`) and sign-in's
  files (`AUTH_LOCAL_STORE_DIR` and `AUTH_OIDC_STORE_DIR`, `.jskit/auth`),
  into that folder. `jskit test` gives each test file's process, and the
  browser test servers each worker's server, a folder of its own for them in
  the run's folder under the system's temporary folder, whatever the
  environment named: a process started with that environment shares it, and
  a Playwright worker gets its own server's. The run removes its folder however
  it ends; a run that was killed leaves its own, which a later run removes once
  nothing has touched it for a day. Development, staging and production keep
  their configured folders.
- An application's `playwright.config.mjs` is
  `defineConfig(browserTestConfig({ testDir: "./tests/e2e" }))` from
  `@jskit-ai/jskit-catalog/browser-tests`. It builds the production frontend
  once (reused while the files it read are unchanged, so an edit to server
  code alone does not rebuild it) and gives each worker its own server, port
  and, through its `prepare` module, its own seeded database; a
  spec file's tests run in order in one worker. With `PLAYWRIGHT_BASE_URL`, the
  tests use that managed target as its host serves it. A local run takes free
  ports of its own, so two runs on one machine never meet. Every run is bounded
  by a `globalTimeout` (80 worker-minutes, never under 20 minutes: 20 on 4
  workers, 80 on one; or the suite's own measured bound) and ends
  with its 10 slowest tests. Each action and navigation is bounded too
  (`actionTimeout` 15 s, `navigationTimeout` 30 s): a stale locator should
  fail in seconds, not minutes, so a test waiting on something that never
  comes fails with that action's own error. An app sets a longer bound only
  for a measured need, never 0. With a `signIn` module, each worker's server is
  signed in once and every test of that worker starts signed in, instead of
  each test signing in. `jskit check` fails a webServer that runs the development server
  (`npm run develop`, `vite`), one webServer shared by every worker, and a
  config without a `globalTimeout`.
- Each browser test has a time budget: `browser.testMs` in
  `test-time-bounds.json`, 30 s unless the file says otherwise (of 751
  browser tests in one app's six green CI runs, 749 took under 20 s), or the
  test's own measured exception in `browser.tests`, by spec path and title
  (its describe titles and its own, joined by ` › `, as Playwright prints
  them). The run's Playwright timeout is 3 times the largest budget, which
  stops a test that hangs; when a test ends, the run's reporter holds it to
  its own budget, whatever timeout it ran under (`test.setTimeout()`,
  `test.slow()`, `--timeout`): a test past it warns, and the run fails naming
  each test at 3 times its budget or more, with its time, its budget and the
  fix:
  `tests/e2e/x.spec.ts:12 › opens › signs in took 91.2 s, past 3 times its 30.0 s budget (…)`.
  The budget lives in `test-time-bounds.json`, not in the spec. A test that
  hangs runs until its Playwright timeout: 3 times the largest budget, or the
  longer one it set itself. A test is judged by the time Playwright's test timeout
  covers (its beforeEach hooks, its test fixtures' setup and its body; not
  beforeAll or afterAll hooks, worker fixtures or a test fixture with a
  timeout of its own, nor afterEach hooks and fixture teardown, each timed on
  its own) on its last attempt, its spec named by its path from the config's
  directory; an earlier
  attempt that failed is Playwright's to report, as flaky. The run's timeout
  is also each beforeAll and afterAll hook's and each worker fixture's: a
  slower one sets its own (`test.setTimeout(ms)` inside the hook,
  `{ scope: "worker", timeout: ms }` on the fixture), with its measurement
  beside it. Every run ends with its 10 slowest tests, time against budget,
  and keeps each test's time from the latest run that ran it, and which run
  was the last, in `node_modules/.cache/jskit-browser-tests/test-times.json`.
  A `--reporter` on the command line replaces the config's reporters, and
  with them the budgets: keep JSKIT's with
  `--reporter=list,@jskit-ai/jskit-catalog/browser-test-times`; a run without
  it says so, before its count of passed tests, and `jskit check` fails a
  config whose own `reporter` leaves it out in any case it chooses between, or
  whose own `globalTeardown` leaves out the harness's
  (rule `test/playwright-time-reporter`): keep both,
  `reporter: [...harness.reporter, ["./mine.mjs"]]` and
  `globalTeardown: [...harness.globalTeardown, "./mine.mjs"]`. A test whose work truly
  needs longer gets its measured exception from a run that lets it finish,
  with Playwright's `--timeout=0` (through the host's managed browser runner
  where it provides one, as
  [browser verification](/guide/framework/ui-operations#browser-verification)
  says; otherwise `npx playwright test <spec> --timeout=0`), then, right
  after it,
  `npx jskit test-bounds record --browser --reason "<why its work needs it>"`
  (given the run's times file when the run wrote it elsewhere), which writes,
  for each test of that last run that passed in more than half its budget,
  twice its longest time rounded up to the next 5 s, that time and the
  reason, raising an exception its test outgrew:
  `"browser": { "tests": { "tests/e2e/x.spec.ts": { "opens › signs in": { "ms": 50000, "measuredMs": 22800, "reason": "…" } } } }`.
  It records only the last run's tests, and refuses after a run that had no
  time reporter. It never removes an entry: it names, for each spec the last
  run ran, the entries whose test that run did not report, for a person to
  remove when the test was renamed or deleted (a test declared only under a
  condition, or left out by a filter, keeps its entry). A test that got slow
  is fixed instead.
- A file that truly cannot run beside others, because it holds a resource of
  the whole machine, says why on its first line,
  `// jskit-test: alone - <reason>`. `jskit test` runs it after the others,
  one such file at a time, and fails on a marker without a reason or below the
  first line.
- Tests never reach an outside service, even when a developer's real keys sit
  in the environment they inherit. Every Node process `jskit test` and the
  browser test servers start, and every one those start, connects only to
  loopback, `localhost`, unix sockets and the database host the environment
  names (`DB_HOST`, `DATABASE_URL`); any other connection fails before its
  name is looked up, with `JSKIT_TEST_NETWORK_REFUSED` naming the host. Stub
  the service at the seam the app already uses: an injected client or provider
  double, or a test-only env value pointing at a local fake. A test file that
  must reach one says why on its first line,
  `// jskit-test: network - <reason>`, and `jskit test` runs it without the
  guard, after the others; a marker without a reason fails the run. The
  guard is loaded into Node processes only: a program of another kind that a
  test starts (`curl`, a Python script) is not guarded and inherits the
  developer's keys, so the test gives it an environment of its own, holding
  only what that program needs. A test runner whose workers `jskit test` does not start, such as Vitest's (its
  `test.setupFiles`), installs the guard itself in a setup file:
  `import { installNetworkGuard } from "@jskit-ai/jskit-catalog/network-guard";`
  then `installNetworkGuard({ command: "npm run test:client" })`, where
  `command` names the run in the refusal.
- `jskit test` gives each test and each hook the command's
  `--test-timeout`, else 3 times `testMs` in `test-time-bounds.json` (10 s
  unless the file says otherwise; a test past `testMs` itself warns, below),
  so a test that hangs fails by name in seconds. Every
  hook, top-level or in a `describe` (`before`, `after`, `beforeEach`,
  `afterEach`), gets it on its own, and a test with its subtests together; a
  file's `before` hook's time shows as its first test's. A test or hook that
  needs more sets its own `{ timeout }` (`before(fn, { timeout })`), about
  twice its longest measured time, with the measurement in a comment beside
  it: node:test lets nothing outside a test file give one test a timeout. An
  app whose node tests are slow runs its whole suite once, then gives each
  test or hook over about 5 s its own `{ timeout }`, or for the time that
  takes sets a ceiling of about twice its longest measured test, with its
  reason,
  `"testMs": { "ms": 30000, "reason": "<the longest test took 14.2 s; it comes down as tests get their own>" }`,
  and lowers it as the tests get their own.
- `jskit test` ends with its 10 slowest test files and tests, records each
  file's time in `node_modules/.cache/jskit-test/file-times.json`, and warns
  when a file takes more than 10 minutes or the whole command more than 45,
  failing at 3 times them: bounds only a clearly broken suite reaches, such as a file waiting out its
  timeouts. A suite whose measured work needs more sets `runMs`, `fileMs` or a
  file's own bound in `test-time-bounds.json`, with the measurement in the
  commit that raises it; a file that got slow is fixed instead. A run whose
  files took more than 20% and 30 s longer in all than the last time each
  ran warns, naming the five that grew most (a browser run does
  the same for its tests); it does not fail.
- A time limit warns before it fails. A test, file or run that takes longer
  than its limit (a test's `testMs`, a file's own bound or `fileMs`, the
  run's `runMs`, a browser test's budget) prints one warning line with its
  name, its time, its limit and how many times the limit it took
  (`jskit test: warning: test/x.test.js took 1.5 s, past its 1.0 s limit (×1.5)`)
  and passes; at 3 times its limit or more it fails, by name. A limit is
  measured on one machine and held on others, such as a test machine's 2-CPU
  slot running one file at a time, so a little over is a warning for a later
  Speed pass to work from, while a hang or real slowness still fails. So a
  test can reach 3 times its limit, `jskit test` gives each test 3 times
  `testMs` as its timeout and stops a file at 3 times its bound, and
  `browserTestConfig()`'s Playwright timeout is 3 times the largest budget.
  `lingerMs` and `graceMs`, which time how a file's process ends, hold as
  they are.
- `test-time-bounds.json`'s bounds only shrink without a stated reason. Each
  bound may be a number of milliseconds or `{ "ms": …, "reason": "…" }`
  (a browser test's entry also keeps its `measuredMs`), and plain
  `jskit check` fails a bound added or raised since where the checkout's work
  began, its merge base with `origin/HEAD` (else `origin/main`), or HEAD's
  parent on that branch, without a reason (`test/time-bound-reason`); a
  raise needs a reason of its own, not the one the bound had. Lowering or
  removing one needs none, nor does a new entry that only tightens a default
  (a file's at or below `fileMs`, a browser test's at or below
  `browser.testMs`) or one moved unchanged to its renamed file once the old
  file is gone. A shallow clone, which has no such commit, is not compared,
  and the check says so. It also fails an entry for a file that does not
  exist (`test/time-bound-stale`): a renamed or removed file's bound bounds
  nothing (a browser test's title only a run knows, so `jskit test-bounds
  record` names those it did not see). A tool that reads the file itself takes each bound
  through `boundOf()` from `@jskit-ai/jskit-catalog/test-time-bounds`. JSKIT
  before this release refuses a file entry, `runMs`, `fileMs` or `lingerMs`
  written as an object: write one only after the app moves to it; the new
  `testMs` and `browser` keys it ignores. A file still
  running at 3 times its bound, or sooner at ten times the time it last finished
  all its tests in (at least two minutes; a run filtered by
  `--test-name-pattern`, `--test-skip-pattern` or `--test-only` records no
  time), is stopped and fails the run by name, so the other
  files still finish and report: look for what it leaves open (a server, child
  process, timer or socket) or a test without a timeout. A file with its own
  bound is stopped at 3 times that bound. A file whose process never yields to
  its event loop (a synchronous loop, a microtask loop, a blocking call such
  as `execSync`), which then runs neither node's `--test-timeout` nor any
  timer of its own, is stopped from outside it a second later (`graceMs`, at
  least 500 ms), by its process id, and the run says it was `not yielding to
  its event loop`; so is one still exiting its linger bound after it began
  to, an `exit` listener never ending. That exit window covers Node's own exit
  work too, but a file writing coverage (`NODE_V8_COVERAGE`) or a profile
  (`--cpu-prof`, `--heap-prof`, `--prof`) is left to finish, with a line saying
  how long it has been exiting, unless its own stop made that exit: Node waits
  for its thread pool as a process exits, so a call a test left running there
  (an `open()` of a FIFO no process opens to write) would hold the exit for
  ever. The report says the longest any file's exit took. Either stop, from outside or the file's own, also ends the
  processes the file started, one started with `spawn(…, { detached: true })`
  included; a daemon that forked again and was handed to init is left
  running. The stop from outside works on Linux, and on macOS by `ps`, not yet
  verified on a Mac; on Windows a file has its own stop only.
- A file whose tests and top-level `after` hooks have all ended but whose
  process is still running 10 seconds later (the linger bound, `lingerMs`)
  is stopped too, and so is one whose `after` hooks still run 10 seconds
  after its last test; each fails the run by name with what its process still
  holds open, from `process.getActiveResourcesInfo()` read inside it, less
  its own stdout and stderr, and stdin unless something reads it: `Timeout`
  for an interval or timer, `TCPServerWrap` for a listening server,
  `TCPSocketWrap` for a connection, `ProcessWrap` for a child process,
  `PipeWrap` for a pipe or stdin being read. A test left it running: close
  it in the test or an `after` hook. A file still busy past the bound with
  nothing open fails the run as `busy, not held open`, with how long it
  lived on, whether its stop met it late or it ended by itself first, and one
  still busy a second past the bound is stopped from outside it, as `busy, not
  yielding to its event loop`: finish the work it does after its last test
  and `after` hooks within them. One
  stopped while its `after` hooks still ran waits on something that never
  ends, such as a server's open connections: end it; one whose `after` hooks
  were busy, not yielding, blocks in them: make that work end, or run it
  asynchronously and await it. With asynchronous loader hooks (such as tsx's),
  a file's module import may settle only after its `after` hooks start, and
  an `after` hook that blocks at once is then stopped only at the file's hang
  stop. A file's process
  normally ends within moments of its `after` hooks, and the report says the
  longest any took against the bound. Files marked `alone` or `network` get
  the same bound. A suite whose measured cleanup needs longer sets `lingerMs` in
  `test-time-bounds.json`, with the measurement in the commit that raises it,
  and a machine whose loaded test processes take longer than a second to run
  their own stop sets `graceMs`.

Why: `jskit test` and `testConcurrency()` read one budget, so every runner
uses the machine without starving the other runs on it.

```js
// good: package.json "test": "jskit test", and playwright.config.mjs
import { browserTestConfig } from "@jskit-ai/jskit-catalog/browser-tests";

export default defineConfig(browserTestConfig({ testDir: "./tests/e2e" }));

// bad: "test": "node --test --test-concurrency=1", and
export default defineConfig({ workers: 1, webServer: { command: "npm run develop" } });
```

### Test databases are prepared once

**A test run prepares each database once and restores it from a stored
snapshot of the schema and the rows the migrations write, migration ledger
included, checked by a digest of the migrations.**

- The snapshot is rebuilt only when the digest of the migrations' names and
  contents changes, once and outside the timed tests; every disposable
  database, and every database a test migrated up or down, is restored from
  it. A browser run's fixture seed runs after each restore.
- The full migration history runs once, in its own fresh-schema check
  ([database verification](../app-setup/database-layer.md#verification)).
- The harness reports each preparation phase and its duration, and those
  durations are read, so slow preparation shows instead of hiding inside the
  next test that waits for it.
- The database layer guide's [integration test
  databases](../app-setup/database-layer.md#integration-test-databases)
  gives the snapshot's contents per engine.

Why: an application's migrations include those of every installed package, so
replaying them costs more with each package as well as each migration.

```js
// good: package.json "test": "jskit test --databases"; each file gets a restored copy of TEST_DB_NAME
const { databases } = await prepareTestDatabases({ knexConfig, environment: process.env, count: workers, seed });

// bad: every file replays every migration
before(() => knex.migrate.latest());
```

## Files and layout

### Size limits

**Files stay under 1,200 lines and functions under 600, in all hand-written
code: server, shared, client (`.vue` and `.js`) and scripts. One concern per
factory.**

- The limit is an outer bound, not a size to aim for: a file near it usually
  holds more than one concern. Split it by concern; never trim lines or join
  statements to fit.

Why: a reader holds one concern at a time; a 2,000-line closure holds ten.

```text
good: invoices.js (list, send), invoiceNumbering.js, invoiceReminders.js
bad:  invoices.js, 1,900 lines: listing, sending, numbering, reminders and PDF rendering
```

### Data modules

**A generated or static data module (a catalogue, a lookup table) is not
code. It is exempt from the size limits, and its first line says it is data
and how it is produced.**

Why: the limits measure code a person reads; a table is scanned, not read.

```js
// good
/* eslint-disable max-lines -- data: the country list, generated by scripts/build-countries.mjs */

// bad: a module of functions excused as data
/* eslint-disable max-lines -- data: invoice helpers */
```

### Formatter

**An application has one formatter config, `formatterConfig(globs)`: width
140, semicolons, double quotes, no trailing commas, one property per line in
an object that spans lines, braces once an `if` spans lines.** `eslint --fix`
applies it.

- A returned frozen result and a `requires`, `optional`, `late` or `provides` map put
  each property on its own line. A short leaf literal of at most three scalar
  properties (`{ type: "string", required: true }`) may stay on one line.
- Long prose stays inline in its string or template; never split a sentence
  across `+` to fit the width.

Why: one layout lets a diff show only what changed.

```js
// good
return Object.freeze({
  list,
  send
});

// bad
return Object.freeze({ list, send });
```

### Names

**Factories and action creators are `create*`; a pure value builder is
`build*` or `to*`; a domain operation that creates a thing keeps `create*`
(`createInvoice`). Files are named for what they hold: `<Name>Feature.js`,
`<Name>Provider.js`, `<name>Runtime.js`, `<name>Actions.js`,
`<name>Routes.js`, `types.js`.**

- Sibling factories are named alike (`createInvoiceReads`,
  `createInvoiceWrites`). An error builder keeps its `*Error` suffix.

Why: a name says what a call returns before anyone opens the file.

```js
// good
function buildInvoiceTotals(lines) {

// bad: a pure builder named like a factory
function createInvoiceTotals(lines) {
```

### Comments

**A function's description is a `/** … */` block, with the description
inside it. Comments describe the code, never its history or its tests.**

- A single-factory file puts its description in the factory's JSDoc, not in a
  `//` file header.
- No "was", "now" or "until X is converted", no dead probes, and no shim left
  for a removed option.

Why: a comment that narrates history is wrong the day after it is written.

```js
// good
/**
 * Sends an invoice; a repeated send returns it unchanged.
 * @param {{ invoiceId: string }} input
 */

// bad
// Sends an invoice (moved here from billing.js)
/** @param {{ invoiceId: string }} input */
```

## Checks

### Running the checks

`npm run lint` runs ESLint with `@jskit-ai/config-eslint`, and `npm run
verify` is the whole suite, each section once: `jskit check` (the package
graph, navigation, [data access](/guide/framework/data-access#exceptions),
[test runs](#test-run-rules), [package manifests](#package-manifest) and the
server's [trusted proxies](/guide/app-setup/authentication#sign-in-protection)),
lint, the Node tests (`npm test`), the client tests (`npm run test:client`)
and the browser suite (`npm run test:e2e`), which builds the production
frontend it serves, so no separate build runs. Each section takes its
concurrency from the machine's test budget and ends with its slowest files.
A host's Verification declares the same sections, each as its own entry. The
foundations'
`eslint.config.mjs` already holds a new
application's code to every check:

```js
import {
  baseConfig,
  clientFeaturesConfig,
  formatterConfig,
  nodeConfig,
  sizeLimitsConfig,
  typedFeaturesConfig,
  vueConfig,
  webConfig
} from "@jskit-ai/config-eslint/server";

const SERVER_SOURCES = ["packages/*/src/server/**", "packages/*/src/shared/**", "server/**", "server.js"];
const CLIENT_SOURCES = ["packages/*/src/client/**", "src/**"];
const HAND_WRITTEN_SOURCES = ["packages/*/src/**", "src/**", "config/**", "server/**", "server.js", "bin/**"];

export default [
  ...baseConfig,
  ...typedFeaturesConfig(SERVER_SOURCES),
  ...sizeLimitsConfig(HAND_WRITTEN_SOURCES),
  ...vueConfig,
  ...clientFeaturesConfig(CLIENT_SOURCES),
  ...webConfig,
  ...nodeConfig,
  ...formatterConfig([...SERVER_SOURCES, "config/**", "bin/**"])
];
```

- `typedFeaturesConfig(globs)` makes every `jskit/*` rule and the size limits
  errors for the server and shared code the globs select (tests and client
  directories excluded).
- `sizeLimitsConfig(globs)` holds the rest of the hand-written code, client
  code included, to the size limits.
- `formatterConfig(globs)` is the formatter.
- `baseConfig` reports the `jskit/*` rules as warnings on any
  `**/src/server/**`, so an existing application sees them before it lists a
  package; it lists each package as it converts it. It makes the
  [data-access rules](/guide/framework/data-access#hard-rules) errors in all
  code but a package's `src/client`, tests, migrations and seeds. In every
  file it refuses a name read before its `const`, `let`, `class` or `import`
  in the same scope (`no-use-before-define`): such a read throws a
  `ReferenceError` when it runs, as a local that shadows a helper called a
  line earlier does. Imports go at the top of the file. A hoisted function
  called above its declaration, or a function that runs later and reads a
  name declared below it, is fine.
- `clientFeaturesConfig(globs)` holds client code to the same rules; see
  [client features](/guide/framework/client-features#running-the-checks).

Every finding ends with a link to the section of this page that explains it.

### A check runs once per tree

A check that passed on the exact tree is never run again, and `jskit verify`
keeps that rule itself. `npm run verify` is `jskit verify`, and package.json
declares what it runs:

```json
{
  "scripts": {
    "verify": "jskit verify",
    "lint": "eslint .",
    "test": "jskit test --databases",
    "test:client": "vitest run"
  },
  "jskitVerify": {
    "parts": ["lint", "test", { "script": "test:client", "env": { "APP_BUILT": "1" } }],
    "settings": ["APP_ENV", "MYAPP_*"],
    "checkouts": "tooling/verify-checkouts.mjs"
  }
}
```

- Before any part, `jskit verify` runs the app's JSKIT check, the rules plain
  `jskit check` runs (`npm run jskit:check`), so no app's Verification leaves
  its JSKIT drift out. A check that fails ends the run with its findings and
  their fixes, before any part runs, and records nothing. It reads the
  modules the app's own check reads: the `--manifest` files of its
  `jskit:check` script and of each such part. A part whose script is
  `jskit check` (with only `--manifest` files) is that check, and is not run
  again; one with its own `env`, or npm `pre`/`post` scripts, is refused, as
  they would never run. Words for the last part when every part is that check
  are refused.
- `parts` are the npm scripts of the whole check, run in order as
  `npm run <part>`, every one of them even after an earlier one fails, so one
  run reports every failure: it ends by naming each failed part with its exit
  status (`jskit verify: 2 of 3 parts failed: npm run lint (exit 1), npm run
  test:client (exit 1). Nothing recorded.`) and exits with the first one's. A
  part given as an object gets its `env` settings, and only it does; with
  `"stopsTheRun": true` its failure ends the run there, for parts after it that
  rely on what it makes.
- `settings` names the settings whose values the check depends on, a trailing
  `*` taking every name it starts. A value that names a folder in a Git
  checkout counts as that checkout's tree, one that names a file as its
  contents, any other as its digest: the record never holds a value.
- `checkouts` names a module of the app whose default export,
  `({ projectRoot, env }) => ({ "<name>": "<folder>" })`, returns the other
  checkouts the check uses (another repository its tests run, a source checkout
  it composes), by the rule the app itself finds them with.

A whole run that passes records exactly what it checked in
`node_modules/.cache/jskit/verify-passes/`: the project's tree (the tree of
`HEAD`, so a rebase or an empty commit keeps it), each named checkout's tree,
the installed dependencies of the project and of each checkout (every file's
path, size and modification time under `node_modules`, so an `npm ci` or a
package laid over by hand is another input), the declared settings, Node's
version, the JSKIT check (its catalog's version) and the parts. The next
`jskit verify` with the same inputs prints the record and runs nothing:

```text
jskit verify: it passed on this exact tree at 2026-12-01T10:00:00.000Z on desktop (the project 36545a948a1b, tree f14b03f42888; public 6ffe6eb08fc3; Node v26.5.0): not run again. Its record is node_modules/.cache/jskit/verify-passes/<key>.json; remove it to run the check again.
```

It runs the whole check and records nothing when it can't tell its inputs: a
checkout with uncommitted changes or untracked files, a setting naming a folder
outside Git or one Git ignores, a named checkout that is missing, or a
`checkouts` module that fails. It records nothing for a part that fails, a run
that is interrupted, or a tree or input that changed while it ran. Words after
`npm run verify --` go to the last part (`npm run verify -- tests/x.test.js`):
such a run checks part of the suite, so it neither reads nor writes a pass. A
fresh `npm ci` empties the records; each machine keeps its own.

`npm run verify --list [files]` (or `jskit verify --list [files]`) runs
nothing, not even the JSKIT check: it prints the files `npm run verify --
[files]` would run, one per line, then `Total: <n> file(s)`, as
`jskit test --list` does, so a host can see that a check of named files runs
exactly them before sending it anywhere. It lists the part the files go to,
the last that runs, as in a run: a `jskit test …` part as `jskit test --list`
does (a script that runs a glob lists the glob's files beside the named ones),
a `playwright test` part with Playwright's own `--list`. The parts before it
(lint, checks) take no files and are not listed. It exits 2, saying why, for an
option among the files, a file that part doesn't take, or that part being one
that can't list its files (any other script), which it never runs.

A CI run installs everything afresh, so its record is an artifact GitHub keeps,
named for the project's tree and the commits of the other repositories the run
checks out. `jskit verify-pass` is the run's first step: it names the pass,
asks GitHub whether an artifact of that name is kept, and writes `name` and
`reuse` to the step's outputs. It runs before `npm ci`, with the version of
`@jskit-ai/jskit-catalog` the lock pins:

```yaml
jobs:
  pass:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      actions: read
    outputs:
      other: ${{ steps.pass.outputs.other }}
      name: ${{ steps.pass.outputs.name }}
      reuse: ${{ steps.pass.outputs.reuse }}
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 26
      - id: pass
        env:
          GITHUB_TOKEN: ${{ github.token }}
        run: |
          other="$(git ls-remote --exit-code https://github.com/owner/other refs/heads/main | cut -f1)"
          echo "other=$other" >> "$GITHUB_OUTPUT"
          catalog="$(node -p "require('./package-lock.json').packages['node_modules/@jskit-ai/jskit-catalog'].version")"
          npx --yes --package="@jskit-ai/jskit-catalog@$catalog" jskit verify-pass --commit "other=$other"
  verify:
    needs: pass
    if: needs.pass.outputs.reuse != 'true'
    # ...checks out owner/other at ${{ needs.pass.outputs.other }}, then npm ci and npm run verify
  record:
    needs: [pass, verify]
    if: needs.verify.result == 'success'
    runs-on: ubuntu-latest
    steps:
      - run: echo "$GITHUB_SHA" > "$RUNNER_TEMP/pass.txt"
      - uses: actions/upload-artifact@v7
        with:
          name: ${{ needs.pass.outputs.name }}
          path: ${{ runner.temp }}/pass.txt
          retention-days: 90
```

A run whose tree and commits passed then runs nothing, and its log names the
run that passed; delete the artifact to verify them again. A failed or
cancelled run records nothing, so the next one verifies. Without a token to
read the artifacts, or when GitHub refuses, the run verifies.

### A long run is watched

Watch a long run's log (a test run, build, migration or CI job) as it runs. A
process quiet far longer than its work needs has stalled: stop it by the
process id you started, never by name, find out why and report what its log
showed; never wait on it. Stopping by name can end
another run on the same machine. `jskit test` stops a stalled file itself
only late, at 3 times its bound or ten times the time it last took, at least two
minutes ([Test files run in parallel](#test-files-run-in-parallel)), long after
its log went quiet; other commands may never stop one.

### Lint rules

| Rule | Reports | Section |
| --- | --- | --- |
| `jskit/typed-dependencies` | a factory or constructor that receives collaborators without a JSDoc `@param` type | [Typed collaborators](#typed-collaborators) |
| `jskit/required-collaborators` | an absent default on a collaborator, a `typeof … === "function"` probe, an optional call (`x.y?.()`, `received?.()`, `receivedService?.y()`) | [Required collaborators](#required-collaborators) |
| `jskit/no-dual-shape` | a value accepted in two shapes, `x.service \|\| x` or `x?.value ?? x` | [One shape per value](#one-shape-per-value) |
| `jskit/no-env-default` | `env = process.env`, `env \|\| process.env`, `env ?? process.env` | [Environment from the caller](#environment-from-the-caller) |
| `jskit/no-slot-setter` | a `set<Name>()` that fills a slot after construction | [Optional tokens](#optional-tokens) |
| `jskit/no-module-registry` | a module-level `register<Name>()` that writes module state | [Owned state](#owned-state) |
| `jskit/no-process-state` | a module-level `Map`, `Set`, array or object literal declared with `let` or `var`, or changed by a function in the module | [Multi-instance state](#multi-instance-state) |
| `jskit/named-repeated-type` | a `ReturnType<…>` or `X["y"]` JSDoc type written in two or more files of a package | [Capability types](#capability-types) |
| `jskit/action-creator` | an action definition outside a `create<Name>Actions` creator, or a creator that takes its capabilities positionally | [Action creators](#action-creators) |
| `jskit/action-execute-shape` | an `execute` that is not one arrow making one call: a body, `execute: helper(…)`, a built result | [One-line execute](#one-line-execute) |
| `jskit/route-action-id` | a `router.register()` whose handler runs one action (`executeAction({ actionId })` without its own `surface`, `channel` or `context`) and whose options name no `actionId` | [Routes](#routes) |
| `jskit/one-line-action` | `input = {}`, `input \|\| {}` or `input?.` in an action, an `async` `execute`, an unfrozen definition or list | [One-line execute](#one-line-execute) |
| `jskit/no-idempotency` | an `idempotency` field on an action definition or its shared-field constant | [No idempotency](#no-idempotency) |
| `jskit/no-optional-after-default` | `options?.` or a second `options \|\| {}` on a parameter that has a default | [Options and defaults](#options-and-defaults) |
| `jskit/frozen-factory-result` | a `create*` result that is not frozen, or a member defined inline in it | [Frozen results](#frozen-results) |
| `jskit/no-factory-spread` | a `create*()` result spread into a factory's API or a token value | [Named members](#named-members) |
| `jskit/no-duplicate-helper` | a small helper, function or arrow, repeated in another file of the package | [One helper per package](#one-helper-per-package) |
| `jskit/app-error-code` | an `AppError`, `DomainError`, `ConflictError` or `NotFoundError` (or a subclass the module declares) without its own code, and one code naming two sentences in a module | [Refusals carry their own code](#refusals-carry-their-own-code) |
| `jskit/no-patched-error` | `Object.assign(new Error(…), { statusCode })`, or an error builder's result given its status afterwards | [One construction per error](#one-construction-per-error) |
| `jskit/no-test-only-export` | an export whose name says only tests use it (`…ForTests`, `__reset…`; `__testables` aside) | [No test-only exports](#no-test-only-exports) |
| `jskit/narrow-in-query` | `.filter()`, `.find()`, `.some()`, `.every()`, `.slice()`, a lone `.length` or a loop that skips with `continue`, over the rows a read in the same function answered and uses no other way | [Narrow in the query](#narrow-in-the-query) |
| `jskit/one-property-per-line` | two properties on one line in a returned `Object.freeze({ … })` or a `requires` / `optional` / `late` / `provides` map (`eslint --fix` splits them) | [Formatter](#formatter) |
| `jskit/jsdoc-description-inside` | a `//` description directly above a `/** */` block | [Comments](#comments) |
| `jskit/allow-comment-form` | a `readable-check: allow` reason without a prefix from the table below, or one that cites tests or the state of a project | [Exceptions](#exceptions) |
| `max-lines`, `max-lines-per-function` | files over 1,200 lines, functions over 600 | [Size limits](#size-limits) |

### Test-run rules

`jskit check` reports these in every package script, in the Playwright
and Vitest configs those scripts use, and in the app's
`server/lib/loggerOptions.js`. No comment excuses them; a test file
that must run alone says so on its own first line instead.

| Rule | Reports | Section |
| --- | --- | --- |
| `test/node-test` | a script that runs `node --test` directly instead of `jskit test` | [Test files run in parallel](#test-files-run-in-parallel) |
| `test/fixed-concurrency` | `--test-concurrency` in a script, or a script that pins `V64_TEST_CONCURRENCY` or `PLAYWRIGHT_WORKERS` | [Test files run in parallel](#test-files-run-in-parallel) |
| `test/playwright-workers` | `--workers` or `-j` passed to `playwright test`, its config without `workers: browserTestWorkers()` or `browserTestConfig()`, or with `workers` set over `browserTestConfig()`'s | [Test files run in parallel](#test-files-run-in-parallel) |
| `test/playwright-dev-server` | a Playwright webServer command that runs the development server (`npm run develop`, `npm run dev`, `bin/develop.js`, `vite`, `vite dev`) | [Test files run in parallel](#test-files-run-in-parallel) |
| `test/playwright-isolation` | a Playwright webServer every worker shares, without `browserTestConfig()` | [Test files run in parallel](#test-files-run-in-parallel) |
| `test/playwright-global-timeout` | a Playwright config without a `globalTimeout` (or `browserTestConfig()`), or with `globalTimeout: 0` | [Test files run in parallel](#test-files-run-in-parallel) |
| `test/playwright-time-reporter` | a config built on `browserTestConfig()` whose own `reporter` leaves out the harness's time reporter in any case it chooses between, or whose own `globalTeardown` leaves out the harness's | [Test files run in parallel](#test-files-run-in-parallel) |
| `test/vitest-workers` | `--maxWorkers`, `--minWorkers` or `--no-file-parallelism` passed to Vitest, or its config without `maxWorkers: testConcurrency()` or with `fileParallelism: false` | [Test files run in parallel](#test-files-run-in-parallel) |
| `test/script-files` | a script that gives `jskit test` the files node's default pattern selects anyway (`jskit test --databases tests/**/*.test.js`), so `npm test -- <file>` runs every file and that one; drop them, as `jskit test` finds those files itself. While a `tests/` file named as a test ends in no `.test.js` (`x.integration.js`), which `jskit test` given no files refuses, the finding names it to rename first (a database test: `<name>.integration.test.js`). A script that runs some of them (`tests/server/*.test.js`) or files the pattern leaves out (`tests/bench/*.bench.js`) names them for a reason and is not reported | [Test files run in parallel](#test-files-run-in-parallel) |
| `test/log-level` | an app's `server/lib/loggerOptions.js` that does not read `LOG_LEVEL`, so its `buildLoggerOptions()` takes no level from it and a test server logs every request at info; give its options `level: String(runtimeEnv.LOG_LEVEL \|\| "").trim() \|\| "info"` and pass it `server.js`'s `runtimeEnv` (`jskit test` and the browser test servers set `LOG_LEVEL=warn`) | [Each run takes the time its work needs](/guide/framework/test-pass#each-run-takes-the-time-its-work-needs) |

The rules see shapes, not intent. Feature files, owned state beyond
registries, shutdown, loggers, shared action fields, strict inputs, the action
policy, request context, validated input, one reader per fact, routes,
internal failures, swallowed failures, test doubles, tests as callers, data
modules and names are checked by reading.

### Test-source rules

`jskit check` also reads an application's test files (`*.test.*`,
`*.spec.*` and every file under a `test` or `tests` folder), its test
scripts, its Playwright and Vitest configs, its CI workflows and its root
Vite config, and reports what makes a test run slow, fragile or unsafe.

Like the [data-access rules](/guide/framework/data-access#exceptions), it
reads none of what the app's ESLint config ignores outside server code, such
as a vendored copy of old code kept beside the app (`ignores: ["V1/**"]`), and
lists each directory and file it skipped (`Skipped, as the app's ESLint config
ignores them and they hold no server code`). Server code, which it reads even
when the config ignores it, is the app's or a package's root files, `src/`,
`server/`, `scripts/`, `bin/` and `config/`. A file type the config has no
config for but does not ignore, such as a `.ts` spec in an app that lints only
JavaScript, is read.

| Rule | Reports | Fix |
| --- | --- | --- |
| `test/fixed-sleep` | in a test file, `page.waitForTimeout(…)`, a `new Promise` that resolves on `setTimeout(…, <ms>)`, or an awaited `setTimeout`, `sleep`, `delay`, `pause` (its own or an object's, such as `timers.setTimeout(…)`) or `wait` (its own or node's `scheduler.wait(…)`) whose delay is a number of milliseconds or computed: arithmetic (`5 * 1000`), the file's constants (`SETTLE_MS`), a variable, a call or an object's value (`timings.settle`) | wait for the condition: a web-first assertion (`await expect(locator).toBeVisible()`), `expect.poll()`, the event itself, or a fake clock (`mock.timers`, `vi.useFakeTimers()`, `page.clock`) |
| `test/fixed-database-name` | a test script that sets `TEST_DB_NAME`, `BROWSER_TEST_DB_NAME` or `DB_NAME`; a test file or runner config that falls back to or assigns a name for one (`process.env.TEST_DB_NAME \|\| "shop_test"`), outside a thrown error's message; a runner config that names one (`DB_NAME: "shop_e2e"`) | drop the name: the run's test-only env file or the host names the database, `jskit test --databases` gives each test file its own copy of `TEST_DB_NAME`, and `browserTestConfig()`'s `prepare` module derives each worker's from `BROWSER_TEST_DB_NAME` |
| `test/test-database-is-app-database` | a CI workflow whose `TEST_DB_NAME` or `BROWSER_TEST_DB_NAME` is its `DB_NAME`, by value or as an `env.DB_NAME` expression | give it a name of its own, such as `<DB_NAME>_test`: a test run replaces its test databases from the snapshot, and JSKIT refuses to run one on `DB_NAME` |
| `test/data-test-skip` | a test's `skip:` (or `{ skip }`) that reads `process.env`, directly or through a name the same file declares from it, in a file that uses the run's test database (it reads `TEST_DB_NAME` from the environment or uses `@jskit-ai/database-runtime/server/testDatabases`; a string or comment naming `TEST_DB_NAME` does not count), or that reads `DB_CLIENT` or `TEST_DB_NAME` in any test file; a name imported from another file is not followed | a data test never skips for want of a database: use `skipUnlessDialect("pg" or "mysql2", process.env)` from `@jskit-ai/database-runtime/server/testDatabases`, which skips it only on a run for another explicit `DB_CLIENT` and fails it without `TEST_DB_NAME` |
| `test/generated-into-src` | a `dts` path under `src/` in the root `vite.config.*`, such as vue-router's `src/typed-router.d.ts` or a components declaration file | write it outside `src`, such as `dts: "types/typed-router.d.ts"`, and move the file and its `.gitignore` line: a file written into `src` while the frontend builds keeps the browser tests from reusing that build (`not kept for reuse, as src changed while it ran`) |

`test/fixed-sleep` reports a wait that stands in for a condition, not every
timer. It does not report:

- a delay that comes to 0 (`0`, `NONE * 10` with `const NONE = 0`), which
  yields a turn, and a string, which is no delay;
- a delay that reads a parameter of a function around the wait, such as
  `ms` in `const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))`:
  the helper waits as long as its callers ask, and theirs are reported when
  it is named `sleep`, `delay`, `pause` or `wait` (`await pause(200)`); a
  helper named otherwise is not read;
- an own `wait(…)` whose delay does not come to a number, such as
  `wait("accept", intervene)` or `wait(event.type)`: an own `wait` is often
  a helper that waits for an event;
- an object's `sleep(…)`, `delay(…)` or `pause(…)` whose delay does not come
  to a number, such as `computers.sleep(computer)`: that object's own method,
  where `helpers.sleep(50)` and `helpers.sleep(SETTLE_MS)` are reported;
- a timer that is an element of `Promise.race([…])`, which bounds the wait
  for something else;
- a poll's interval: a wait in a loop that re-reads its condition each round,
  either in its header (`while (!(await ready()))`,
  `while (running(run) && Date.now() < deadline)`) or through a conditional
  `return` or `break` in its own body. A loop that only counts or watches the
  clock (`for (let i = 0; i < 20; i += 1)`, `while (Date.now() < end)`) waits
  a fixed time all the same and is reported;
- another object's method named `wait`, such as a fake clock's
  `page.wait(60_000)`.

`jskit check` reads those loops and races from the file's brackets, past its
strings, template literals, comments and regular expressions; a file whose
brackets it cannot match is read a line at a time, so each of its waits is
reported.

The fixed waits a test needs are a window that proves nothing happens, such
as no second read within it, and the latency a stand-in simulates. Each says
so on the line before, with its reason,
`// jskit-test: fixed-wait - <what the window proves, or the latency the stand-in simulates>`;
a marker without a reason is a finding itself, and no other comment excuses
these rules:

```js
// jskit-test: fixed-wait - the window in which the list must make no second read
await page.waitForTimeout(2000);

// jskit-test: fixed-wait - the latency of the mail provider this stand-in simulates
await sleep(200);
```

Why: a fixed sleep makes every run as slow as its longest guess and fails on
a loaded machine; a test database name in the project makes two runs wipe
each other's rows; a test database that is the application's own is replaced
from the snapshot; and a build that writes into its own sources is never
reused.

### Agent instructions

`npx jskit agents` writes JSKIT's app guidance, the guide's links and the
rules no check enforces, in the app's `AGENTS.md`, between these markers:

```md
<!-- jskit:begin app guidance (written by npx jskit agents; edit outside this block) -->
<!-- jskit:end app guidance -->
```

It replaces what lies between them and leaves the text outside as it is; in a
file without them it puts the block at the top, and it makes the file when
there is none. `npm run jskit:update` writes it after updating the packages, so
commit `AGENTS.md` with the manifests. Write the app's own rules outside the
block. Where they say who moves the app's JSKIT versions, or how its tests run
and when the whole suite does, the block tells agents to follow them over its
defaults (`npm run jskit:update`, and `npm test` running every Node test file).

| Rule | Reports | Section |
| --- | --- | --- |
| `agents/jskit-block` | an app whose `package.json` declares `@jskit-ai/jskit-catalog` without that catalog's block in `AGENTS.md`, or with the block changed | [Agent instructions](#agent-instructions) |

### Exceptions

A justified exception carries a comment on the line before it, naming the
rule or the finding, with a reason that says what is true of the code, never
the state of a project or its tests:

```js
// readable-check: allow method-probe - input validation: an application supplies the serializer builder
if (typeof buildSerializer !== "function") {
```

| Reason prefix | The exception |
| --- | --- |
| `input validation:` | a public library entry point checks a value an application passes it, and refuses a wrong one with its own error |
| `data:` | probes or defaults data (a route definition, a transport, a parsed record, an options list), not a collaborator; it never excuses a function itself, such as a repeated helper |
| `platform object:` | probes a host or library object reached internally, such as `Headers`, a fetch `Response` or a Knex transaction (`platform object: a Knex transaction`) |
| `optional operation:` | calls a contract method that some real implementer lacks, which the contract marks optional |
| `safety invariant: <what goes wrong>` | keeps a guard that protects an internal invariant, saying what goes wrong without it; the retired `test asserts error:` is reported |
| `not a slot:` | matched a name that fills no slot |
| `cycle: <supplier> requires <owner>` | keeps a setter because the slot's supplier requires its owner |
| `deferred until boot: <reason>` | keeps a capability handed out at setup and filled in `boot()`, such as the deferred `auth.service`: a two-phase value that is neither a cycle nor a setter |
| `filled by <repository>; convert with its supplier` | keeps a setter that another repository's code calls |
| `cross-repository slot <token>` | keeps a probe for a token another repository supplies |
| `shared resource:` | keeps client module state that every instance on the page shares on purpose ([client features](/guide/framework/client-features#module-state)) |
| `every row: <why>` | code needs every row a read answers and narrows them for its own use, such as a read the data itself keeps small (a conversation's few summaries) whose oldest ones it deletes (`jskit/narrow-in-query`) |
| `action scope: <where>` | a route whose action finds its scope in the query or body, not the path, names no `actionId` (`jskit/route-action-id`) |
| `per-process: <what it is>` | keeps server data that is truly the process's own in module scope: a cache built from code, a registry filled at boot, a per-process connection pool (`jskit/no-process-state`) |
| `multi-instance gap: <what>, tracked` | keeps server state a later request must find in one process's memory, a known gap listed in [more than one server](/guide/app-setup/more-than-one-server) (`jskit/no-process-state`) |
| `infrastructure: <what the module is>` | excuses a whole file whose job is data access itself from `jskit/no-direct-knex` or `jskit/no-transaction-reader`, one line per rule before its first line of code ([data access](/guide/framework/data-access#exceptions)) |

One kind of probe gets one prefix and one wording everywhere, and a bare
`typeof x` guard of that kind carries the same comment even where no rule
reports it. The size limits are ESLint's own rules: excuse them with
`// eslint-disable-next-line max-lines-per-function -- <reason>`, or a data
module's header.

## A whole feature

The `server/feature-package` pattern is a complete feature that passes every
check. Its layout:

```text
packages/booking-engine/
  package.json                  exports ./server/types; lists the capability it provides
  src/server/
    types.js                    BookingEngine, BookingEngineAvailability
    BookingEngineFeature.js     optional slot, provided engine, setup, actions
    bookingEngine.js            createBookingEngine({ availability }): frozen named functions
    bookingAvailability.js      everyScopeOpen, the slot's named default
    bookingEngineActions.js     BOOKING_QUERY and createBookingEngineActions({ bookingEngine })
    inputSchemas.js             the actions' input validators
```

Following a call takes one step each time: a route names
`ACTION_GET_STATUS`; that action's `execute` calls `bookingEngine.readStatus`;
`BookingEngine` is `ReturnType<typeof createBookingEngine>`, so the call
reaches `bookingEngine.js`.
