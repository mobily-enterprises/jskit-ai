---
title: Vibe Guide
description: "The shortest non-technical path into a real AI-first JSKIT app."
---

# Vibe Guide

JSKIT is a framework and a library of strong application patterns. You do not
fill out a framework questionnaire and you do not have to learn its internal
vocabulary before describing a product.

## 1. Start with a product conversation

Create an ordinary Git repository and give your agent the [JSKIT framework
guide](/guide/) before starting implementation. Explain what the product is
for, who uses it, and what its first useful version must accomplish. A host may
offer an optional JSKIT Agent Skill, but the framework does not require or
silently install one.

JSKIT does not create a second blueprint, product-memory system, or seed
questionnaire. Use the request and ordinary project documentation supplied by
the developer's chosen workflow.

## 2. Choose JSKIT explicitly

Choose JSKIT only if it fits the product. Choose MySQL or PostgreSQL explicitly
when the product needs a database. These remain explicit project and dependency
decisions; the agent never selects them silently.

## 3. Realize the application from patterns

The [public source pattern library](/patterns/) routes the agent to the full
pattern document and example tree. For a normal browser product it will inspect
one of:

- `app/shell-foundation` — responsive application shell, navigation, settings,
  placements, and browser coverage
- `app/minimal-foundation` — smaller Fastify/Vue foundation without the full
  shell

The agent reads the complete pattern, copies or adapts the useful files inside
the existing repository, resolves real collisions, renames the concrete
example, and installs one planned dependency closure: the foundation's own
pinned packages come from its copied `package.json`, further JSKIT packages
are added with `npx jskit add <package>...`, which takes their versions from
the installed catalog
([Add a JSKIT package](/guide/app-setup/upgrading-jskit#add-a-jskit-package)),
and packages outside JSKIT with npm. It never writes a JSKIT package's version
by hand, creates a temporary scaffold app or overwrites unrelated project
files.

## 4. Add product capabilities deliberately

Authentication, accounts, workspaces, databases, CRUD, console, realtime,
mobile, and assistants are separate capabilities. Add only those selected by
the product. Their package-owned patterns show the public framework APIs and
the app-owned source that belongs around them.

Patterns are examples, not permanent owners. An agent may use one directly,
adapt it, compose it with compatible patterns, or use it as architectural
evidence. No receipt, provenance marker, completion ledger, or hidden
operation history is created.

## 5. Verify the result

Current source is the authority. The agent runs focused tests while working,
then the application verifier, production build, database rebuild in a fresh
disposable database when persistence changed, and Playwright for user-facing
flows. Managed development environments may provide editor, environment,
preview, browser, Git, and credentials; JSKIT also works when the developer
provides those facilities directly.

Useful next reading:

- [Quickstart](/guide/app-setup/quickstart)
- [Application foundations](/guide/app-setup/initial-scaffolding)
- [Upgrade JSKIT](/guide/app-setup/upgrading-jskit)
- [Migrate an existing application](/guide/app-setup/existing-application-migration)
- [Authentication](/guide/app-setup/authentication)
- [Database layer](/guide/app-setup/database-layer)
- [Source patterns](/patterns/)
