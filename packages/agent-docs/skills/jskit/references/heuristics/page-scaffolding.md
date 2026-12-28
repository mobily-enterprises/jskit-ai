<!-- Generated from `packages/agent-docs/heuristics/page-scaffolding.md`. -->

# Page Scaffolding Patterns

Use when:

- adding a non-CRUD route page
- adding a placeholder page or screen stub
- adding a menu-linked page
- deciding how a page and its link should fit the current application

Check first:

- the project's product documentation, existing routes, and chosen surface
- the page-and-placement source pattern
- the current placement declarations and topology
- the nearest existing routed host under `src/pages`

Rules:

- Start from the package-owned page-and-placement pattern for a new app-owned
  non-CRUD route, then adapt the page and placement as ordinary source.
- Create both the page file and matching `src/placement.js` entry when the page
  belongs in navigation.
- Choose the page's product navigation role deliberately: primary for main
  destinations, secondary for lower-priority shell links, and detail,
  workflow, or no placement when the page should not appear in navigation.
- Inspect the installed packages' public placement declarations before using
  a semantic slot. Target concrete outlets only for deliberate infrastructure.
- If the page sits under an existing routed host, reuse its `page.section-nav`
  ownership rather than creating a parallel navigation structure.
- For a small placeholder route inside an existing route family, keep the change scoped unless the project's documented route or surface plan changed.
- Live pages must be usable screens, not instructional scaffolds. Do not ship copy such as "replace this", "use this area", or "this page is ready".
- Never add a page header, title block, welcome heading, or standalone heading copy by default. Start with the useful content and actions; add a heading only when the user explicitly asks for one.
- Prefer a direct `v-sheet` working region when the content needs a surface. Do not wrap every page in a generic `v-card`.
- If the screen is not implemented yet, use a product-shaped empty state with one clear next action or status, not developer instructions.
- Primary navigation links belong in semantic placements such as `shell.primary-nav` or `page.section-nav`; do not place every route into one drawer by default.
- Compact layouts must be checked first: no horizontal overflow, no unreachable primary action, and tap targets should be at least 48 px.
- Check Back's presence, previous-page behavior, and position using the
  [UI contract](./ui-contract.md); explain any omission or fixed destination.

UI contract:

- App-facing screens are phone-first and task-first; admin/console screens may be denser but still need responsive controls.
- Navigation uses semantic placements by default. Raw `host:position` outlets are advanced infrastructure.
- Page architecture starts with the direct work region and actions, normally using `v-sheet` when a surface is needed; it does not include default page-heading chrome or generic page-level `v-card` shells.
- Empty/loading/error states are product-shaped and resource-named.
- Detail and workflow routes are not primary navigation by default.
- Changed UI that changes user-facing behavior proves that behavior once, at the cheapest level that can: a browser journey runs once at desktop, at phone only the steps that differ there, and compact, medium, and expanded widths get layout checks on the finished pages, not the journey again ([Test pass](../test-pass.md#each-run-takes-the-time-its-work-needs)).

Avoid:

- inventing a page and placement shape without checking the existing pattern and neighboring routes
- adding a route-name heading, welcome heading, or other page title the user did not request
- treating a small page stub as permission to rewrite marketing copy, route architecture, or documented product scope
- adding cards inside cards
- treating Vuetify component defaults as the product architecture
