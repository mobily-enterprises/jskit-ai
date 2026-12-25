# Owner console

Use a console when the product needs an owner-only or operator-only surface
separate from normal account and workspace administration.

```bash
npx jskit add @jskit-ai/console-web
npm run db:migrate
```

The installed graph supplies `console-core`. Its migration and feature runtime
are discovered normally; no console generator is involved.

Use the `console/console-surface` pattern for the route tree, surface policy,
settings navigation, profile switch, and responsive shell placements.

## Product decisions

Choose who can enter the console, its route and label, which operations and
settings it owns, and how authorized people switch back to the normal product.
Do not create a console merely to host one ordinary settings page.

## Invariants

- Server policy authorizes console actions before product logic runs.
- The application owns the console's surface definition, in its own
  `config.surfaceDefinitions` (the pattern does not contain one), and it and
  the route pages use the same stable surface id.
- The console switch appears only for authenticated console owners: the
  server's bootstrap sets `surfaceAccess.consoleowner` to true for the person
  who owns the console. Hiding the switch is not authorization.
- Settings navigation uses semantic placements and topology.
- Loading uses skeletons and preserves shell geometry.

The first-owner policy, if the product selects it, is a runtime product rule;
it is not a hard-coded seed account.

Server code that needs the console's settings, such as who owns the console,
requires `console.settings` and reads them with `getSingleton(options)`, which
answers `{ id, ownerUserId, settings, createdAt, updatedAt }`; it never reads
the `console_settings` table. Its type is `ConsoleSettings` in
`@jskit-ai/console-core/server/types`. To check the console's owner, use
`isConsoleOwnerUserId(userId, options)` of `console.core`'s
`services.access`.

## Verification

Test authorized and forbidden direct entry, first-owner behavior, switching,
refresh, console settings, compact navigation, and the production build.

Do not treat hidden navigation as authorization, reuse normal-user pages by
changing only their prefix, or introduce generator ownership and appended
source fragments.
