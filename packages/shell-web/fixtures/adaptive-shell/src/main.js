import { createApp } from "vue";
import { createPinia } from "pinia";
import { createRouter, createWebHistory } from "vue-router";
import { createVuetify } from "vuetify";
import * as vuetifyComponents from "vuetify/components";
import * as vuetifyDirectives from "vuetify/directives";
import "vuetify/styles";
import "@jskit-ai/material-web/client/material.css";
import { materialThemes, createMaterialVuetifyOptions } from "@jskit-ai/material-web/client";
import { shellScrollBehavior } from "@jskit-ai/kernel/client";
import App from "./App.vue";
import ActionsFormPage from "./ActionsFormPage.vue";
import AccountButton from "./AccountButton.vue";
import ActionsPage from "./ActionsPage.vue";
import ButtonContrastPage from "./ButtonContrastPage.vue";
import ButtonStatesPage from "./ButtonStatesPage.vue";
import ButtonsPage from "./ButtonsPage.vue";
import ComponentsPage from "./ComponentsPage.vue";
import ConsolePage from "./ConsolePage.vue";
import { adminTheme, theme } from "./theme/index.js";
import RecordListPage from "./RecordListPage.vue";
import RecordPage from "./RecordPage.vue";
import FeedbackPage from "./FeedbackPage.vue";
import JobPage from "./JobPage.vue";
import LongActionsPage from "./LongActionsPage.vue";
import NotesPage from "./NotesPage.vue";
import PendingActionsPage from "./PendingActionsPage.vue";
import DialogFeedbackPage from "./DialogFeedbackPage.vue";
import DrawerFeedbackPage from "./DrawerFeedbackPage.vue";
import ReportsPage from "./ReportsPage.vue";
import ReviewPage from "./ReviewPage.vue";
import ScreenPage from "./ScreenPage.vue";
import WrappedSurface from "./WrappedSurface.vue";
import StudioPage from "./StudioPage.vue";
import SettingsPage from "./SettingsPage.vue";
import StatusButton from "./StatusButton.vue";
import StyledPiecesPage from "./StyledPiecesPage.vue";
import ShellMenuLinkItem from "@jskit-ai/shell-web/client/components/ShellMenuLinkItem";
import ShellSurfaceAwareMenuLinkItem from "@jskit-ai/shell-web/client/components/ShellSurfaceAwareMenuLinkItem";
import ShellTabLinkItem from "@jskit-ai/shell-web/client/components/ShellTabLinkItem";
import ShellSectionTabLinkItem from "@jskit-ai/shell-web/client/components/ShellSectionTabLinkItem";
import { useShellLayoutStore } from "../../../src/client/stores/useShellLayoutStore.js";
import { createWebPlacementRuntime } from "../../../src/client/placement/runtime.js";
import { SHELL_WEB_PLACEMENT_RUNTIME_KEY } from "../../../src/client/placement/inject.js";
import { SHELL_WEB_ERROR_RUNTIME_KEY } from "../../../src/client/error/inject.js";
import { SHELL_WEB_REFRESH_RUNTIME_KEY } from "../../../src/client/runtime/refreshRuntime.js";
import {
  SHELL_NAVIGATION_RUNTIME_KEY,
  createShellNavigationRuntime
} from "../../../src/client/navigation/shellNavigationRuntime.js";
import { createErrorRuntime } from "../../../src/client/error/runtime.js";
import { createDefaultMaterialErrorPresenters } from "../../../src/client/error/presenters.js";
import { createErrorPresentationStore } from "../../../src/client/error/store.js";
import { useShellErrorPresentationStore } from "../../../src/client/stores/useShellErrorPresentationStore.js";
import { silentLogger } from "@jskit-ai/kernel/shared/support/silentLogger";
import { installAppEnvironmentBanner } from "../../../src/client/appEnvironment/appEnvironmentBanner.js";

const COMPONENTS = new Map([
  ["fixture.menu-link", ShellMenuLinkItem],
  ["fixture.surface-menu-link", ShellSurfaceAwareMenuLinkItem],
  ["fixture.tab-link", ShellTabLinkItem],
  ["fixture.section-tab-link", ShellSectionTabLinkItem],
  ["fixture.status-button", StatusButton],
  ["fixture.account-button", AccountButton]
]);

// Main navigation as literal data, one placement per destination, as jskit check reads it.
const placements = [
  {
    id: "fixture.home.home",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["home"],
    order: 10,
    props: { label: "Home", surface: "home", scopedSuffix: "/", unscopedSuffix: "/", exact: true }
  },
  {
    id: "fixture.home.settings",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["home"],
    order: 20,
    props: { label: "Settings", surface: "home", scopedSuffix: "/settings", unscopedSuffix: "/settings" }
  },
  {
    id: "fixture.home.contacts",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["home"],
    order: 30,
    props: { label: "Contacts", surface: "home", scopedSuffix: "/contacts", unscopedSuffix: "/contacts" }
  },
  {
    id: "fixture.home.suppliers",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["home"],
    order: 40,
    props: { label: "Suppliers", surface: "home", scopedSuffix: "/suppliers", unscopedSuffix: "/suppliers" }
  },
  {
    id: "fixture.home.bookings",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["home"],
    order: 50,
    props: { label: "Bookings", surface: "home", scopedSuffix: "/bookings", unscopedSuffix: "/bookings" }
  },
  {
    id: "fixture.admin.home",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["admin"],
    order: 10,
    props: { label: "Home", surface: "admin", scopedSuffix: "/", unscopedSuffix: "/", exact: true }
  },
  {
    id: "fixture.admin.assistant",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["admin"],
    order: 20,
    props: { label: "Assistant", surface: "admin", scopedSuffix: "/assistant", unscopedSuffix: "/assistant" }
  },
  {
    id: "fixture.admin.contacts",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["admin"],
    order: 30,
    props: { label: "Contacts", surface: "admin", scopedSuffix: "/contacts", unscopedSuffix: "/contacts" }
  },
  {
    id: "fixture.admin.bookings",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["admin"],
    order: 40,
    props: { label: "Bookings", surface: "admin", scopedSuffix: "/bookings", unscopedSuffix: "/bookings" }
  },
  {
    id: "fixture.admin.rostering",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["admin"],
    order: 50,
    props: { label: "Rostering", surface: "admin", scopedSuffix: "/rostering", unscopedSuffix: "/rostering" }
  },
  // A page's section tabs (page.section-nav), with a long label that scrolls the row rather than squashing a tab.
  {
    id: "fixture.reports.overview",
    target: "page.section-nav",
    owner: "reports",
    kind: "link",
    surfaces: ["home"],
    order: 10,
    props: { label: "Overview", surface: "home", scopedSuffix: "/reports/overview", unscopedSuffix: "/reports/overview" }
  },
  {
    id: "fixture.reports.activity",
    target: "page.section-nav",
    owner: "reports",
    kind: "link",
    surfaces: ["home"],
    order: 20,
    props: { label: "Activity", surface: "home", scopedSuffix: "/reports/activity", unscopedSuffix: "/reports/activity" }
  },
  {
    id: "fixture.reports.quarterly",
    target: "page.section-nav",
    owner: "reports",
    kind: "link",
    surfaces: ["home"],
    order: 30,
    props: {
      label: "Quarterly performance",
      surface: "home",
      scopedSuffix: "/reports/quarterly",
      unscopedSuffix: "/reports/quarterly"
    }
  },
  // The same tabs given to the navigation bar's renderer, as an app did: in a page it draws section tabs too.
  {
    id: "fixture.reports-views.overview",
    target: "page.section-nav",
    owner: "reports-views",
    kind: "link",
    surfaces: ["home"],
    order: 10,
    props: { label: "Overview", surface: "home", scopedSuffix: "/reports/overview", unscopedSuffix: "/reports/overview" }
  },
  {
    id: "fixture.reports-views.activity",
    target: "page.section-nav",
    owner: "reports-views",
    kind: "link",
    surfaces: ["home"],
    order: 20,
    props: { label: "Activity", surface: "home", scopedSuffix: "/reports/activity", unscopedSuffix: "/reports/activity" }
  },
  // A surface with Home alone: nowhere to go, so no navigation.
  {
    id: "fixture.solo.home",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["solo"],
    order: 10,
    props: { label: "Home", surface: "solo", scopedSuffix: "/", unscopedSuffix: "/", exact: true }
  },
  // The console: its Console entry is everyone's, and each other destination needs a permission of the console
  // session, which loads after the page opens (App.vue).
  {
    id: "fixture.console.entry",
    target: "shell.secondary-nav",
    kind: "link",
    surfaces: ["console"],
    order: 100,
    props: { label: "Console", surface: "console", scopedSuffix: "/", unscopedSuffix: "/", exact: true }
  },
  {
    id: "fixture.console.builds",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["console"],
    order: 10,
    when: ({ consolePermissions = [] }) => consolePermissions.includes("builds.read"),
    props: { label: "Builds", surface: "console", scopedSuffix: "/builds", unscopedSuffix: "/builds" }
  },
  {
    id: "fixture.console.machines",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["console"],
    order: 20,
    when: ({ consolePermissions = [] }) => consolePermissions.includes("machines.read"),
    props: { label: "Machines", surface: "console", scopedSuffix: "/machines", unscopedSuffix: "/machines" }
  },
  {
    id: "fixture.console.alerts",
    target: "shell.primary-nav",
    kind: "link",
    surfaces: ["console"],
    order: 30,
    when: ({ consolePermissions = [] }) => consolePermissions.includes("alerts.read"),
    props: { label: "Alerts", surface: "console", scopedSuffix: "/alerts", unscopedSuffix: "/alerts" }
  },
  {
    id: "fixture.help",
    target: "shell.secondary-nav",
    kind: "link",
    componentToken: "fixture.menu-link",
    // Only home has a secondary destination, so on a phone admin's are all in the navigation bar and it has no drawer.
    surfaces: ["home"],
    order: 100,
    props: {
      label: "Help and support",
      to: "/help"
    }
  }
];

// `?barLabel=short` names Suppliers "Supplier directory", too wide for a phone's navigation bar, with "Suppliers" as its
// label there; `?barLabel=long` gives it the long label alone.
// `?railLabel=short` names Contacts "Customer contact directory", too long for the rail, with "Contacts" its short label.
if (new URLSearchParams(window.location.search).get("railLabel") === "short") {
  Object.assign(placements.find(({ id }) => id === "fixture.home.contacts").props, {
    label: "Customer contact directory", shortLabel: "Contacts"
  });
}
const barLabel = new URLSearchParams(window.location.search).get("barLabel");
if (barLabel === "short" || barLabel === "long") {
  Object.assign(placements.find(({ id }) => id === "fixture.home.suppliers").props, {
    label: "Supplier directory",
    ...(barLabel === "short" ? { shortLabel: "Suppliers" } : {})
  });
}

// `?badge=12` gives Contacts a count of urgent contacts, read from the placement context's fixtureUrgentContacts, which
// window.__shellFixtureSetContext changes while the page is open.
const badgeCount = new URLSearchParams(window.location.search).get("badge");
if (badgeCount !== null) {
  Object.assign(placements.find(({ id }) => id === "fixture.home.contacts").props, {
    badge: { contextKey: "fixtureUrgentContacts", label: "urgent" }
  });
}

// `?topRight=3` gives the top app bar three items of its own, as an app's tools, status and avatar; the status draws a
// surface of its own on the page too. `?topRight=6` gives it an app's six: its assistant, notifications, invites, admin
// cog, live updates and avatar.
const topRightCount = Number(new URLSearchParams(window.location.search).get("topRight")) || 0;
const topRightItems = topRightCount === 6
  ? [
      ["$smartToy", "Assistant"],
      ["$notifications", "Notifications"],
      ["$mail", "Invites"],
      ["$settings", "Admin"],
      ["$sync", "Live updates"],
      ["$accountCircle", "Account"]
    ]
  : [
      ["$settings", "Tools"],
      ["$notifications", "Status", true],
      ["$accountCircle", "Account"]
    ].slice(0, topRightCount);
const statusPlacements = topRightItems.map(([icon, label, surface], index) => ({
  id: `fixture.status.${index}`,
  target: "shell.status",
  kind: "component",
  componentToken: "fixture.status-button",
  surfaces: ["home", "admin"],
  order: 10 + index,
  props: { icon, label, surface: Boolean(surface) }
}));
// `?account=<name>` makes the last of three or six items the account, its name beside its avatar where the bar has room
// for it.
const accountName = new URLSearchParams(window.location.search).get("account");
if (accountName && statusPlacements.length >= 3) {
  Object.assign(statusPlacements.at(-1), { componentToken: "fixture.account-button", props: { name: accountName } });
}

const menuRenderers = Object.freeze({ link: "fixture.surface-menu-link" });
const tabRenderers = Object.freeze({ link: "fixture.tab-link" });
const sectionTabRenderers = Object.freeze({ link: "fixture.section-tab-link" });
const placementTopology = [
  {
    id: "shell.primary-nav",
    surfaces: ["*"],
    default: true,
    variants: {
      compact: { outlet: "shell-layout:primary-bottom-nav", renderers: tabRenderers },
      medium: { outlet: "shell-layout:primary-menu", renderers: menuRenderers },
      expanded: { outlet: "shell-layout:primary-menu", renderers: menuRenderers }
    }
  },
  {
    id: "shell.secondary-nav",
    surfaces: ["*"],
    variants: {
      compact: { outlet: "shell-layout:secondary-menu", renderers: menuRenderers },
      medium: { outlet: "shell-layout:secondary-menu", renderers: menuRenderers },
      expanded: { outlet: "shell-layout:secondary-menu", renderers: menuRenderers }
    }
  },
  {
    id: "page.section-nav",
    owner: "reports",
    surfaces: ["home"],
    variants: {
      compact: { outlet: "reports:section-nav", renderers: sectionTabRenderers },
      medium: { outlet: "reports:section-nav", renderers: sectionTabRenderers },
      expanded: { outlet: "reports:section-nav", renderers: sectionTabRenderers }
    }
  },
  {
    id: "page.section-nav",
    owner: "reports-views",
    surfaces: ["home"],
    variants: {
      compact: { outlet: "reports-views:section-nav", renderers: tabRenderers },
      medium: { outlet: "reports-views:section-nav", renderers: tabRenderers },
      expanded: { outlet: "reports-views:section-nav", renderers: tabRenderers }
    }
  },
  {
    id: "shell.status",
    surfaces: ["*"],
    variants: {
      compact: { outlet: "shell-layout:top-right" },
      medium: { outlet: "shell-layout:top-right" },
      expanded: { outlet: "shell-layout:top-right" }
    }
  }
];

const placementRuntime = createWebPlacementRuntime({ components: COMPONENTS, logger: silentLogger });
placementRuntime.replacePlacements([...placements, ...statusPlacements]);
placementRuntime.replacePlacementTopology(placementTopology);
placementRuntime.setContext({
  surfaceConfig: {
    tenancyMode: "path",
    defaultSurfaceId: "home",
    enabledSurfaceIds: ["home", "admin", "account", "solo", "console"],
    surfacesById: {
      home: { id: "home", routeBase: "/home", enabled: true },
      admin: { id: "admin", routeBase: "/w/:workspaceSlug/admin", enabled: true },
      // A surface whose shell has no navigation, as an account page's.
      account: { id: "account", routeBase: "/account", enabled: true },
      solo: { id: "solo", routeBase: "/solo", enabled: true },
      console: { id: "console", routeBase: "/console", enabled: true }
    }
  }
});

// A record a test has marked unavailable (deleted, or no longer the person's to see) redirects, as a guard does.
function refuseBlockedRecord(to) {
  return (window.__fixtureBlockedRecords || []).includes(String(to.params.id)) ? "/sign-in" : true;
}

const routes = [
  { path: "/", redirect: "/home" },
  {
    path: "/home/settings",
    component: SettingsPage,
    meta: { jskit: { title: "Settings" } },
    children: [
      { path: "", component: ScreenPage, meta: { title: "Settings", empty: true } },
      {
        path: "general",
        component: ScreenPage,
        meta: { title: "General settings", jskit: { title: "General settings", parent: "/settings" } }
      }
    ]
  },
  { path: "/home/contacts", component: RecordListPage, meta: { kind: "contacts", jskit: { title: "Contacts" } } },
  {
    path: "/home/contacts/:id",
    component: RecordPage,
    beforeEnter: refuseBlockedRecord,
    meta: { kind: "contacts", jskit: { parent: "/contacts" } }
  },
  {
    path: "/home/contacts/:id/edit",
    component: ScreenPage,
    meta: { title: "Edit contact", jskit: { title: "Edit contact", parent: "/contacts/:id" } }
  },
  { path: "/home/suppliers", component: RecordListPage, meta: { kind: "suppliers", jskit: { title: "Suppliers" } } },
  {
    path: "/home/suppliers/:id",
    component: RecordPage,
    beforeEnter: refuseBlockedRecord,
    meta: { kind: "suppliers", jskit: { parent: "/suppliers" } }
  },
  { path: "/home/buttons", component: ButtonsPage, meta: { jskit: { title: "Buttons" } } },
  { path: "/home/button-states", component: ButtonStatesPage, meta: { jskit: { title: "Button states" } } },
  { path: "/home/button-contrast", component: ButtonContrastPage, meta: { jskit: { title: "Button contrast" } } },
  { path: "/home/components", component: ComponentsPage, meta: { jskit: { title: "Components" } } },
  { path: "/home/actions", component: ActionsPage, meta: { jskit: { title: "Actions" } } },
  { path: "/home/actions/new", component: ActionsFormPage, meta: { jskit: { title: "New entry", parent: "/actions" } } },
  // Labelled actions wider than a medium window's bar holds beside the title.
  { path: "/home/long-actions", component: LongActionsPage, meta: { jskit: { title: "Hosted service" } } },
  // An app's record page: Close and the primary Submit.
  { path: "/home/review", component: ReviewPage, meta: { jskit: { title: "Module record" } } },
  // An app's job page: status chips right after the title on large windows.
  { path: "/home/job", component: JobPage, meta: { jskit: { title: "Job" } } },
  // Actions whose work the test holds, to check they keep keyboard focus while it runs.
  { path: "/home/pending", component: PendingActionsPage, meta: { jskit: { title: "Pending actions" } } },
  { path: "/home/pending-dialog", component: () => import("./PendingDialogPage.vue"), meta: { jskit: { title: "Invites" } } },
  // A layout that draws its own top app bar from the shell's pieces.
  { path: "/home/notes", component: NotesPage, meta: { jskit: { title: "Notes" } } },
  { path: "/home/studio", component: StudioPage, meta: { ownBar: true, jskit: { title: "Studio" } } },
  { path: "/home/studio/:id", component: StudioPage, meta: { ownBar: true, jskit: { parent: "/studio" } } },
  { path: "/home/studio-actions", component: LongActionsPage, meta: { ownBar: true, jskit: { title: "Hosted service" } } },
  { path: "/home/studio-job", component: JobPage, meta: { ownBar: true, jskit: { title: "Job" } } },
  // A surface whose page draws the shell through the application-shell pattern's wrapper, as an app's surface does.
  {
    path: "/home/wrapped",
    component: WrappedSurface,
    meta: { routeLayout: true },
    children: [
      { path: "", component: ScreenPage, meta: { title: "Wrapped surface", jskit: { title: "Wrapped surface" } } },
      {
        path: "next",
        component: ScreenPage,
        meta: { title: "Wrapped next", jskit: { title: "Wrapped next", parent: "/wrapped" } }
      }
    ]
  },
  { path: "/home/:section?", component: ScreenPage, meta: { title: "Home surface" } },
  { path: "/w/:workspaceSlug/admin/:section?", component: ScreenPage, meta: { title: "Admin surface" } },
  { path: "/help", component: ScreenPage, meta: { title: "Help and support" } },
  { path: "/solo", component: ScreenPage, meta: { title: "Solo", jskit: { title: "Solo" } } },
  { path: "/console/:section?", component: ConsolePage, meta: { jskit: { title: "Builds" } } },
  { path: "/solo/settings", component: DialogFeedbackPage, meta: { jskit: { title: "Settings", parent: "/" } } },
  { path: "/home/reports", redirect: "/home/reports/overview" },
  { path: "/home/reports/:section", component: ReportsPage, meta: { jskit: { title: "Reports" } } },
  { path: "/home/feedback", component: FeedbackPage, meta: { jskit: { title: "Integration" } } },
  { path: "/home/assistant", component: DrawerFeedbackPage, meta: { jskit: { title: "Assistant" } } },
  {
    path: "/account",
    component: ScreenPage,
    meta: { title: "Account", jskit: { title: "Account", parent: { surface: "home", path: "/" } } }
  },
  { path: "/sign-in", component: ScreenPage, meta: { title: "Sign in", bare: true } },
  // The job page with no layout that owns a top app bar: what it shows after the title renders in place.
  { path: "/bare-job", component: JobPage, meta: { bare: true } },
  // A page with its own bar and list, whose scoped styles style the shell pieces it gives a class.
  { path: "/styled", component: StyledPiecesPage, meta: { bare: true, jskit: { title: "Styled pieces" } } }
];
const router = createRouter({ history: createWebHistory(), routes, scrollBehavior: shellScrollBehavior });
const navigationRuntime = createShellNavigationRuntime({ router });
navigationRuntime.install();
const pinia = createPinia();
const material = createMaterialVuetifyOptions(theme);
const adminThemes = materialThemes(adminTheme.seed);
const vuetify = createVuetify({
  ...material,
  components: vuetifyComponents,
  directives: vuetifyDirectives,
  theme: {
    defaultTheme: "home-light",
    themes: {
      "home-light": material.theme.themes.light,
      "home-dark": material.theme.themes.dark,
      "admin-light": adminThemes.light,
      "admin-dark": adminThemes.dark
    }
  }
});

const app = createApp(App);
app.use(pinia);
app.use(router);
app.use(vuetify);
app.provide(SHELL_WEB_PLACEMENT_RUNTIME_KEY, placementRuntime);
if (badgeCount !== null) {
  placementRuntime.setContext({ fixtureUrgentContacts: Number(badgeCount) });
}
window.__shellFixtureSetContext = (value) => placementRuntime.setContext(value);
app.provide(SHELL_NAVIGATION_RUNTIME_KEY, navigationRuntime);
const errorStore = createErrorPresentationStore();
const errorRuntime = createErrorRuntime({
  presenters: createDefaultMaterialErrorPresenters({ store: errorStore }),
  defaultPresenterId: "material.snackbar",
  logger: silentLogger
});
useShellErrorPresentationStore(pinia).attachRuntimeStore(errorStore);
app.provide(SHELL_WEB_ERROR_RUNTIME_KEY, errorRuntime);
window.__shellFixtureReportBanner = (message) => errorRuntime.report({
  source: "shell-web.fixture",
  message,
  severity: "error",
  channel: "banner"
});
app.provide(SHELL_WEB_REFRESH_RUNTIME_KEY, {
  async refresh() {
    await fetch("/api/bootstrap?reason=pull-to-refresh");
  }
});
// The open drawer as the person's stored choice, but with `?drawerDefault=rail`: there the person has chosen nothing, so the
// app's own default applies (App.vue).
if (new URLSearchParams(window.location.search).get("drawerDefault") !== "rail") useShellLayoutStore(pinia).setDrawerDefaultOpen(true);
// Opens the layout's supporting content (the side panel beside a medium or wider page) with `title`, as a page does.
// Navigates as a link would.
window.__shellFixtureNavigate = (to) => router.push(to);
window.__shellFixtureOpenSupportingContent = (title) => useShellLayoutStore(pinia).openSupportingContent({ title });
await router.isReady();
// The fixture boots as an app does. An app makes its Vuetify options (createMaterialVuetifyOptions) before its shell
// bootstrap, whose bootstrapClientShellApp awaits bootClientModules, onAfterModulesBootstrapped and router.isReady
// before app.mount (kernel/client/shellBootstrap.js), and the requests the page has started go out while it waits.
// This one awaited boot request stands for those awaits; any answer will do.
await fetch("/api/fixture/boot").catch(() => null);
// The moment the shell mounts, and where the page's Roboto Flex faces stand then, which the late-navigation test
// compares with the font file's request.
window.__fixtureMount = {
  at: performance.now(),
  robotoFlex: [...document.fonts].filter((face) => face.family.includes("Roboto Flex")).map((face) => face.status)
};
// `?appEnv=development` shows the environment banner, which the shell installs before the application mounts.
const appEnv = new URLSearchParams(window.location.search).get("appEnv");
if (appEnv) installAppEnvironmentBanner({ environment: appEnv });
app.mount("#app");
