# Protecting Server Actions With `requireRewardedUnlock()`

This is the manual page for the server helper exported by:

```js
@jskit-ai/rewarded-core/server/requireRewardedUnlock
```

Use this helper when a feature is:

- allowed in principle for the actor
- but temporarily gated behind a rewarded unlock

Do not use it as a permission system.

The correct split is:

- permissions decide whether the actor may ever do the thing
- rewarded gates decide whether the actor must unlock the thing right now

## What The Helper Does

`requireRewardedUnlock()` asks the `rewarded.core` capability for the gate's
current state (`getCurrentState(input, { context })`) and then enforces one simple rule:

- if the gate is already unlocked, it returns the gate state
- if the gate is not configured and `requireConfigured` is not enabled, it returns the gate state
- otherwise it throws an `AppError`

This means the helper is a truth-enforcement seam for protected server operations.

The UI should still call the web runtime first for user experience, but the protected server operation must also check the gate so users cannot bypass it by calling the endpoint directly.

## Import Path

```js
import { requireRewardedUnlock } from "@jskit-ai/rewarded-core/server/requireRewardedUnlock";
```

## Basic Service Pattern

Your service receives the `rewarded.core` capability, typed `RewardedCore`, and
calls the helper before the protected mutation.

Example:

```js
// notesService.js
import { requireRewardedUnlock } from "@jskit-ai/rewarded-core/server/requireRewardedUnlock";

/**
 * The notes export service: an export needs the "notes-export" rewarded unlock.
 * @param {object} dependencies
 * @param {import("@jskit-ai/rewarded-core/server/types").RewardedCore} dependencies.rewarded
 * @param {import("@jskit-ai/crud-core/server/types").CrudService} dependencies.notesService
 */
function createNotesExportService({ rewarded, notesService }) {
  async function exportNotes(input, { context }) {
    await requireRewardedUnlock(
      rewarded,
      { gateKey: "notes-export", workspaceSlug: input.workspaceSlug },
      { context, errorMessage: "Watch a rewarded ad before exporting notes." }
    );

    return notesService.queryDocuments({}, { context });
  }

  return Object.freeze({ exportNotes });
}
```

## Feature Wiring Pattern

The feature requires `rewarded.core` like any other capability and hands it to
the service it builds in `setup`.

Example:

```js
// NotesExportFeature.js
import { defineFeature } from "@jskit-ai/kernel/server/features";
import { createNotesExportService } from "./notesService.js";
import { createNotesExportActions } from "./notesExportActions.js";

const NotesExportFeature = defineFeature({
  id: "notes.export",
  domain: "notes",
  requires: {
    rewarded: "rewarded.core",
    notes: "notes"
  },
  provides: {
    notesExport: "notes.export"
  },
  /**
   * @param {object} capabilities
   * @param {import("@jskit-ai/rewarded-core/server/types").RewardedCore} capabilities.rewarded
   * @param {import("@jskit-ai/crud-core/server/types").CrudResourceApi} capabilities.notes
   */
  setup({ rewarded, notes }) {
    return { notesExport: createNotesExportService({ rewarded, notesService: notes.service }) };
  },
  actions({ notesExport }) {
    return createNotesExportActions({ notesExport });
  }
});

export { NotesExportFeature };
```

## Exact Helper Signature

```js
await requireRewardedUnlock(
  rewarded,
  {
    gateKey,
    workspaceSlug
  },
  {
    context,
    requireConfigured,
    errorCode,
    errorMessage
  }
);
```

Arguments:

- `rewarded`
  - the `rewarded.core` capability (`RewardedCore`), whose `getCurrentState(input, { context })` it calls
- first object
  - `gateKey`: required gate identifier
  - `workspaceSlug`: required, but only echoed in the returned state; the gate is evaluated for the workspace and user of the action context (`context`), whatever slug is passed
- second object
  - `context`: the action context of the protected operation
  - `requireConfigured`: fail closed when no rule/provider config exists
  - `errorCode`: optional override for the thrown `AppError.code`
  - `errorMessage`: optional override for the thrown `AppError.message`

## Default Behavior

The helper is intentionally permissive when the rewarded gate is not configured.

By default:

- `reason = "rule-not-configured"` passes
- `reason = "provider-not-configured"` passes

Why:

- day-0 apps may install the package before creating live rules/config rows
- you do not want every protected feature to break during setup or partial rollout

If you want the protected operation to fail closed until configuration exists, set:

```js
requireConfigured: true
```

## When The Helper Throws

The helper throws `AppError` with `details.rewardedGate` containing the full gate state.

Important built-in failure cases:

- `reward-required`
  - status: `423`
  - code: `rewarded_unlock_required`
- `cooldown-active`
  - status: `423`
  - code: `rewarded_cooldown_active`
- `daily-limit-reached`
  - status: `423`
  - code: `rewarded_daily_limit_reached`
- `rule-not-configured` or `provider-not-configured` with `requireConfigured: true`
  - status: `503`
  - code: `rewarded_not_configured`

## What The Helper Returns

On success, the helper returns the gate state from `rewarded.getCurrentState(...)`.

That lets your service inspect the unlock window if it wants to log or branch on it, for example:

```js
const gateState = await requireRewardedUnlock(...);
const unlockedUntil = gateState.unlock?.unlockedUntil || null;
```

## Recommended Calling Order

For a protected feature operation:

1. run normal permission / ownership checks
2. run `requireRewardedUnlock(...)`
3. perform the real mutation

Do not invert that order.

## What Not To Do

Do not:

- model rewarded gates as permissions
- skip the server check because the client already opened the gate
- rely on route visibility as the rewarded gate
- duplicate the raw `reason` checks in every feature service

Use the helper instead of open-coding that logic.
