---
title: Quickstart
description: Create a real JSKIT app through an agent conversation, source patterns, and framework APIs.
---

# Quickstart

This is the normal AI-first path to a JSKIT application.

## Initialize the project conversation

```bash
mkdir exampleapp
cd exampleapp
git init -b main
```

Give your agent the [JSKIT framework guide](/guide/) and describe the product
in normal language. The opening conversation should make the product direction
and any material technology choice clear. Explicitly choose JSKIT and any
database integration you actually need. JSKIT does not ask the same questions
again through a framework questionnaire. An agent host may offer its own
optional skills, but JSKIT does not require one.

## Select an application foundation

The [public source pattern library](/patterns/) exposes two initial
foundations:

- [`app/shell-foundation`](/patterns/app/shell-foundation) for the normal
  responsive application shell
- [`app/minimal-foundation`](/patterns/app/minimal-foundation) for an
  intentionally smaller foundation

The agent reads `PATTERN.md` and its complete `example/` tree. It copies or
adapts the pattern into this existing repository, preserving `.git` and any
existing project/agent context. It resolves real file collisions and renames
the concrete `reading-room` example to match the product.

No `create-app` command, seed wrapper, force-overwrite flow, template
interpolation, or operation receipt is involved.

## Plan the first capability closure

Choose only what the first useful version needs. For example, an account-based
database product may need a local auth provider, auth UI, users, and one
database runtime. A public single-user tool may need none of those.

Inspect package details and patterns before modifying the package graph. Apply
one coherent dependency plan: add its JSKIT packages with one
`npx jskit add <package>...`, which takes their versions from the installed
catalog and installs once
([Add a JSKIT package](/guide/app-setup/upgrading-jskit#add-a-jskit-package)),
install any package outside JSKIT with `npm install`, then run `npm run
jskit:check`. Use `npm run jskit:update` for later coordinated framework
upgrades; see [Upgrade JSKIT](/guide/app-setup/upgrading-jskit). Environment
values come from the selected technology contract. They are not product
questions and must not be copied into committed source.

## Build the first product operation

Use the narrow relevant pattern and public APIs. For database CRUD, author an
immutable migration, its table resource and, for screens, a CRUD contract; use framework APIs
for standard mechanics and app code for product-specific behavior. Do not
invoke a source generator or reconstruct one as prompt options.

## Verify

Run focused tests throughout. Before handoff, run:

- lint and server/client tests
- the production build
- a fresh disposable database rebuild when persistence changed
- focused Playwright at compact, medium, and expanded sizes for UI work

The current source, dependency graph, migrations, tests, and behavior are the
evidence. A receipt saying that a tool ran is not evidence.
