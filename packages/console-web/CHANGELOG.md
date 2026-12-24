# Changelog

## Unreleased

- The `console/console-surface` pattern's `example/src/placement.js` now adds `console.web.profile.menu.console`, the profile menu's switch into the console (`auth.profile-menu`, linking to `/console`), shown only when `auth.authenticated === true && surfaceAccess.consoleowner === true && surface !== "console"`; and its `console.web.menu.settings` link now shows only when `auth.authenticated === true`, as `package.json`'s metadata declares. The metadata named `pages/console/index.vue`, a static card, as the switch's source, and no file added the switch. The switch's metadata `source` is now `patterns/console-surface/example/src/placement.js`.
