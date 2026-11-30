---
title: Record form actions
description: Customize shared CRUD form actions and local validation guidance.
---

# Record form actions and validation

`CrudAddEditScreen` provides an optional `actions` slot with Cancel and Save as
its default content; where the bar has no Up arrow, that Cancel is the page's
way out, a `ShellPageAction` marked `close`, which the bar never folds. The slot
exposes `screen`, `mode`, `formRuntime`,
`formState`, `addEdit`, `saveLabel`, the resolved
`cancelTo` route target, and `submit`. Custom actions call `submit()` and bind
their disabled state to `addEdit.isSubmitDisabled` and their pending state to
`addEdit.isSubmitPending` (the save, or the record's reload after it, is
running). `ShellPageAction` takes both and keeps keyboard focus while it is
pending; a plain button, when possible, takes
`v-pending="addEdit.isSubmitPending"` and
`:disabled="addEdit.isSubmitDisabled && !addEdit.isSubmitPending"`, since a
focused button that becomes disabled drops focus to the page body. Keyboard
submission uses the same runtime. `addEdit.isSaving` stays true through the
request and asynchronous `onSaveSuccess` callback; duplicate
submissions remain blocked during both.

`useAddEdit()` and the `addEdit` runtime exposed by `useCrudAddEdit()` and
`useCrudAddEditScreen()` provide:

- `validationAttempted`: initially `false`; becomes `true` when a permitted
  submission reaches local validation, including a valid attempt.
- `validationErrors`: a field-to-message object, empty before an attempt or
  after reset. After an attempt, it revalidates the current payload against the
  configured input schema as reactive field values change. It contains only
  local validation errors. `fieldErrors` holds the last submission's field
  errors, including server errors, independently of live validation.
- `resetValidation()`: clears the attempt flag and field-error bag. It does not
  change the form model. Route changes also reset validation
  unless `clearOnRouteChange: false` is configured.
- `conflicts`: the fields whose server value changed while the person was
  editing them, as `{ key, value }` with the server's value. A read of the
  record again (a realtime event, the window regaining focus, Retry) keeps
  every field the person changed and has not saved and takes the rest; a save's
  answer replaces the fields it sent and keeps one changed while it ran.
  `acceptServerValue(key)` takes the server's value and `keepOwnValue(key)`
  keeps the person's until the server's changes again; saving the field, or
  typing the server's value, ends its conflict too. `CrudAddEditScreen` shows
  them after its fields. Fields stay editable while the record is read again
  (`isFieldLocked` is the save and the person's permission); Save waits for
  the read.
- `applyLoaded(payload)`: gives the form a record another read loaded, as the
  account settings' one read of all its forms does, keeping unsaved edits the
  same way.
- `hasUnsavedEdits`: true while a field differs from what the form last took
  from the server (a read, or a save's answer), so a form's Save can wait for a
  change and leaving can ask first; `discardEdits()` gives the form those
  values back and ends its conflicts.

For guidance beside a custom button, set `addEditOptions.validationFeedback`
to `false` on `useCrudAddEditScreen()` or `useCrudAddEdit()`. With `useAddEdit()`,
pass `validationFeedback: false` directly. The default is `true`. Setting it to
`false` suppresses only local validation feedback; invalid saves remain blocked.
Permissions, network and server failures, and success feedback behave normally.

Inside `CrudAddEditScreen`, alongside the existing `fields` slot:

```vue
<template #actions="{ addEdit, submit, saveLabel, cancelTo }">
  <v-btn v-if="cancelTo" variant="outlined" :to="cancelTo">Cancel</v-btn>
  <div>
    <ShellPageAction
      primary
      :label="addEdit.isSaving ? 'Saving…' : saveLabel"
      :disabled="addEdit.isSubmitDisabled"
      :pending="addEdit.isSubmitPending"
      @click="submit"
    />
    <p v-if="addEdit.validationAttempted" aria-live="polite">
      {{ Object.values(addEdit.validationErrors).join(" ") }}
    </p>
  </div>
</template>
```

For Save and add another, keep the selected action in local application state
and call the same `submit()`. Use `addEditOptions.onSaveSuccess(payload, context)`
to clear the successfully saved model, call `screen.addEdit.resetValidation()`,
and prepare the next entry. This callback replaces default success navigation
and invalidation; perform those there when needed. Clear the model only in
`onSaveSuccess`: `submit()` also resolves after invalid or failed submissions.
Guard action selection with `isSubmitDisabled` (true while pending too) and
restore the default action
after each attempt so keyboard submission uses normal Save. Track the clicked
button separately to keep guidance beside it while fields are corrected.

Payload builders used by live validation (`buildPayload` or `buildRawPayload`)
must be safe to call repeatedly as reactive values change. Keep them free of
requests, navigation, and other side effects.
