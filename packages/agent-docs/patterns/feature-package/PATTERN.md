---
id: server/feature-package
title: App-local server feature package
summary: Define a server feature through explicit capabilities and first-class actions, adding services or repositories only when its domain earns them.
keywords: actions, aggregate, feature, handle, orchestration, owns, package, provider, repository, routes, server, table resource
requires: @jskit-ai/kernel
---

# App-local server feature package

## Use when

Use this pattern when a server capability has its own product language and
should not grow inside `packages/main`. It shows the smallest normal shape: a
feature declaration, named capability inputs and outputs, and first-class
actions whose implementations capture those exact dependencies.

The concrete `booking-engine` example is intentionally repository-free. The
`variations/` directory preserves the two important escalations: a meaningful
orchestration service and a repository over a table the feature owns, for a
domain whose operations are not CRUD screens.

## Do not use when

Do not create a package for a tiny composition callback or one route with no
domain behavior. Use the CRUD feature pattern when the table's operations are
screens over HTTP. Do not reach for Knex because SQL is familiar: a table's
reads and writes go through its handle, and a report the handle cannot express
is one `scopedQuery()` method, as the
[data access guide](https://mobily-enterprises.github.io/jskit-ai/guide/framework/data-access)
says.

## Product decisions

Decide the feature's public operations, access surface, authentication policy,
input and output contracts, transactional boundary, and whether it truly owns
persistence. Decide whether HTTP routes are needed or another package will call
its actions internally. These decisions come from the product, not a JSKIT
questionnaire.

## Invariants

- `packages/main` composes the application; substantial feature logic lives in
  the feature package.
- `defineFeature()` receives only declared capabilities and returns only
  declared feature APIs.
- Each provided capability exports its type. A named `create<Name>` factory in
  its own module builds the value `setup()` returns, and `types.js` declares
  one `@typedef` per provided token, named after the token in PascalCase
  (`feature.booking-engine` -> `BookingEngine`). A package exports it as
  `./server/types`.
- Every factory, action creator and hook that receives a collaborator names its
  type in a JSDoc `@param`: `import("./types.js").<Name>` or
  `ReturnType<typeof createX>` inside the package, the owner's `./server/types`
  across packages; a table's handle is resource-runtime's `ResourceHandle`.
- Collaborators are required. There is no `= null`, `= {}` or no-op default,
  no `typeof` probe, no optional call and no "requires x" guard: the capability
  runtime refuses to start without a required token.
- An extension point is an `optional` token whose default the package names
  in a module of its own and `setup()` resolves once with `??`, never a setter
  that fills a slot later or a module-level registry. The token is typed
  `X | null` only in `setup()`; what `setup()` builds receives it as required.
- One `create<Name>Actions({ <api> })` per feature, destructured, in
  `<name>Actions.js`, creates its actions and closes over the feature APIs they
  need. Every definition and the list are frozen. Each definition spreads one
  frozen constant of the fields its kind shares (`version`, `kind`,
  `channels`, `surfaces`) first. Each id is a string literal or a module-level
  constant, and `execute: (input, context) => api.method(input, { context })`
  is one call, without `async`, a body, an envelope or a helper that builds or
  strips it. Actions never resolve arbitrary dependencies at execution time.
- Methods take the validated input as it is: no `input = {}` default, no
  `input?.x` and no second normalization of fields the input schema already
  checked. An options bag whose fields are optional by contract
  (`options = {}` with `trx`) keeps its default.
- The package reads the actor from an action context one way, with the
  kernel's `resolveActorId(context)` or `resolveActor(context)`
  (`@jskit-ai/kernel/server/actions/actionContributorHelpers`), and its actions
  pass the context one way.
- Every `create*` returns `Object.freeze({ … })` of named inner functions, and
  exposes another factory's functions by name, never by spreading it.
- A description sits inside its `/** */` block, never in a `//` line above it.
- One copy of each pure helper per package, imported directly. Files stay under
  1,200 lines and functions under 600, one concern per factory.
- The service orchestrates the feature and does not issue SQL directly.
- A feature that owns a table lists its table resource in `owns`; setup
  receives the table's handle, and only its repository uses it. One table has
  one owner.
- A repository holds the owner's queries on its handles and passes each call's
  options (context and transaction) on.
- Ordinary HTTP and assistant exposure is projected from actions. Explicit
  route code exists only for a genuinely custom transport.
- Register routes, actions, contributors, and other catalogue entries during
  `setup()`. Runtime catalogues may be sealed before provider `boot()` begins.
  Reserve `boot()` for starting long-lived work such as consumers, schedulers,
  or notification loops after the application structure is complete.
- Application source contains no scaffold-shape, lane, provenance, receipt, or
  authoring-history metadata.

## Framework APIs

The provider uses `defineFeature()` from
`@jskit-ai/kernel/server/features`. The runtime supplies named capabilities
and the feature publishes its actions through the dedicated action catalogue.
The persistence variation owns its table with `defineFeature({ owns })` and
reads totals with the handle's `aggregate()`.

## Example files

`example/booking-engine/` is a concrete app-local package showing the preferred
small-feature boundary:

- `src/server/BookingEngineFeature.js` declares the feature, its optional
  `feature.booking-engine.availability` slot and the engine it provides;
- `src/server/bookingEngine.js` builds the engine with `createBookingEngine()`,
  a frozen object of named functions, and reads who asked with the kernel's
  `resolveActorId(context)`;
- `src/server/bookingAvailability.js` names the slot's default,
  `everyScopeOpen`;
- `src/server/bookingEngineActions.js` creates its one-line, frozen actions
  with `createBookingEngineActions({ bookingEngine })`, each spreading the
  shared `BOOKING_QUERY` fields first;
- `src/server/types.js` declares `BookingEngine` and
  `BookingEngineAvailability`, exported as `./server/types`.

Its status query is deliberately small: product logic can grow inside the
returned feature API without creating ceremonial layers. The feature resolves
the slot once:

```js
optional: {
  availability: "feature.booking-engine.availability"
},
/** @param {{ availability: import("./types.js").BookingEngineAvailability | null }} capabilities */
setup({ availability }) {
  return { bookingEngine: createBookingEngine({ availability: availability ?? everyScopeOpen }) };
},
```

Another package fills the slot by providing the token, never by calling a
setter:

```js
const SeasonalAvailabilityFeature = defineFeature({
  id: "feature.seasonal-availability",
  provides: { availability: "feature.booking-engine.availability" },
  setup: () => ({ availability: isInSeason })
});
```

`example/variations/AvailabilityEngineFeature.js`,
`example/variations/availabilityEngineActions.js` and
`example/variations/orchestratorService.js` show the repository-free lane.
`example/variations/InvoiceRollupFeature.js`,
`example/variations/invoiceRollupActions.js`,
`example/variations/invoiceResource.js` and
`example/variations/ownedTableRepository.js` show the persistence lane: the
feature owns the invoices table, and its repository reads monthly totals with
`aggregate()`, scoped to the caller's workspace by the handle. The groups
(status by month) grow with the invoices' history, so the action takes the
`page` to read and the repository passes `page: { size, number }` in a fixed
`sort`; the answer is `{ rows, page: { size, number, hasMore, next } }`, and a
caller reads the next page while `page.hasMore`. A grouped `aggregate()`
without `page` throws `GroupLimitError` once the groups pass
`pageLimits().request`. `example/variations/types.js` declares the
`AvailabilityEngine` and `InvoiceRollup` types.

The [typed features guide](https://mobily-enterprises.github.io/jskit-ai/guide/framework/typed-features)
explains each rule this example follows, with a good and a bad example, and
`npm run lint` checks the ones a machine can see.

## Variation points

Rename the package, capability id, actions, validators, and domain methods.
Select the channels and surfaces in the shared-field constant each definition
spreads first; a kind of action whose values differ gets a constant of its
own. Add a service when orchestration is shared or
stateful. Add a repository only when the feature owns persistence. Replace the
illustrative status query with narrow product language before shipping.

## Verification

- Import the feature and verify its declared capability inputs and outputs.
- Exercise actions through the action runtime, including invalid input and
  denied access.
- Exercise HTTP routes only when the package owns them.
- Test service orchestration independently from persistence.
- Test each repository path against a second workspace's rows
  (`expectScoped`) and at two sizes (`expectFlatQueries`), from
  `@jskit-ai/resource-runtime/test`.
- Replay the immutable migrations from empty once, with `jskit migration-history`;
  tests run on the databases `jskit test --databases` restores from the snapshot.
- Run the app's package, server, and integration verification.

## Avoid

- product logic in the provider or `packages/main`
- registering routes or action catalogue entries from `boot()`
- direct SQL in actions, routes, or services
- a repository for an orchestration-only feature
- generic `execute(anything)` operations in finished product code
- `app.make()`, `scope.make()`, container tokens, or service-location helpers
- probing a collaborator (`typeof x.method === "function"`, `x?.method?.()`)
  before calling it
- absent defaults on a collaborator or on the dependencies object (`= null`,
  `= {}`, a no-op)
- setters that fill a slot after construction, and module-level registries
- a collaborator accepted in two shapes (`capability.service || capability`)
- an `async` `execute`, an `execute` with a body, or a helper that builds an
  action or strips its input
- a hand-written `(...args: any[]) => Promise<any>` type instead of the
  owner's type, and the same `ReturnType<…>` or indexed type spelled out in
  several files
- spreading an in-package factory's result into a provided value
- unfrozen `create*` results and inline methods
- a guard, default or comment that exists for a test double
- metadata claiming which authoring tool or pattern created the package
- field questionnaires, overwrite switches, or durable operation records
