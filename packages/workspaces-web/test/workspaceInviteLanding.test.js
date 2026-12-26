import assert from "node:assert/strict";
import test from "node:test";
import { createSSRApp, defineComponent, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { importComponent } from "../../../tooling/test-support/vueComponent.mjs";

// The invitation page as an application routes it, drawn without a browser: where its Sign in, Create account and
// Use a different account links send the person back to after signing in. The route, the auth store and the
// invitation's resolve stand in for vue-router's, auth-web's and http-web's; each text shows as its key, and a button
// is a link carrying the href it is given.
const VIEW = new URL("../src/client/components/WorkspaceInviteLanding.vue", import.meta.url);
const STUBS = Object.freeze({
  "vue-router": [
    "export const useRoute = () => globalThis.__inviteLandingTest.route;",
    "export const useRouter = () => ({ async replace() {} });"
  ].join("\n"),
  "@jskit-ai/auth-web/client": "export const useAuthStore = () => globalThis.__inviteLandingTest.authStore;",
  "@jskit-ai/http-web/client/composables/useEndpointResource":
    "export const useEndpointResource = () => globalThis.__inviteLandingTest.resource();",
  "@jskit-ai/workspaces-core/shared/jsonApiTransports":
    "export const WORKSPACE_INVITATION_RESOLVE_TRANSPORT = {}; export const WORKSPACE_INVITE_REDEEM_TRANSPORT = {};",
  "@jskit-ai/http-web/client/lib/httpClient": "export const httpWebClient = {};",
  "../i18n.js": "export const useJskitText = () => ({ t: (key) => key });"
});

globalThis.__inviteLandingTest = {
  route: null,
  authStore: null,
  resource: () => ({
    data: ref({
      token: "tok-1",
      status: "pending",
      email: "invited@example.com",
      requiresSameEmail: true,
      workspace: { slug: "acme", name: "Acme" }
    }),
    isLoading: ref(false),
    isFetching: ref(false),
    loadError: ref(""),
    isSaving: ref(false),
    saveError: ref(""),
    async reload() {},
    async save() {}
  })
};

const plain = (tag) => defineComponent({ setup: (_props, { slots }) => () => h(tag, slots.default?.()) });
const VUETIFY = {
  VContainer: plain("div"),
  VCard: plain("div"),
  VAvatar: plain("span"),
  VAlert: plain("div"),
  VProgressCircular: plain("span"),
  VBtn: defineComponent({
    inheritAttrs: false,
    props: { href: { type: String, default: "" } },
    setup: (props, { slots }) => () => h("a", { href: props.href }, slots.default?.())
  })
};

/** Each link's text and where it leads, on the invitation page at `fullPath`, signed in as `auth`. */
async function renderLinks({ fullPath, params = {}, query = {}, auth }) {
  globalThis.__inviteLandingTest.route = { fullPath, params, query };
  globalThis.__inviteLandingTest.authStore = { authenticated: auth.authenticated, authState: auth, async refresh() {} };
  const WorkspaceInviteLanding = await importComponent(VIEW, STUBS);
  const root = createSSRApp({ render: () => h(WorkspaceInviteLanding) });
  for (const [name, component] of Object.entries(VUETIFY)) root.component(name, component);
  const html = await renderToString(root);
  const links = {};
  for (const [, href, text] of html.matchAll(/<a href="([^"]*)">([^<]*)<\/a>/gu)) {
    const url = new URL(href.replaceAll("&amp;", "&"), "http://app.example");
    links[text.trim().split(".").at(-1)] = { pathname: url.pathname, params: Object.fromEntries(url.searchParams) };
  }
  return links;
}

test("signed out on an invitation page the app routes at another path, signing in or creating an account comes back to it", async () => {
  // An application whose workspaceInvitations.invitePath is /join/:token routes its invitation page there.
  const links = await renderLinks({ fullPath: "/join/tok-1", params: { token: "tok-1" }, auth: { authenticated: false } });

  assert.deepEqual(links.signIn, {
    pathname: "/auth/login",
    params: { mode: "login", returnTo: "/join/tok-1", invitationToken: "tok-1", email: "invited@example.com" }
  });
  assert.deepEqual(links.createAccount, {
    pathname: "/auth/login",
    params: { mode: "register", returnTo: "/join/tok-1", invitationToken: "tok-1", email: "invited@example.com" }
  });
});

test("an invitation page that reads its token from the query comes back to the same address, query and all", async () => {
  const links = await renderLinks({ fullPath: "/invitation?token=tok-1", query: { token: "tok-1" }, auth: { authenticated: false } });

  assert.equal(links.signIn.params.returnTo, "/invitation?token=tok-1");
  assert.equal(links.signIn.params.invitationToken, "tok-1");
});

test("signed in with another address on an invitation page the app routes at another path, switching accounts comes back to it", async () => {
  const links = await renderLinks({
    fullPath: "/join/tok-1",
    params: { token: "tok-1" },
    auth: { authenticated: true, email: "other@example.com" }
  });

  assert.deepEqual(links.useDifferentAccount, { pathname: "/auth/signout", params: { returnTo: "/join/tok-1" } });
});

test("on the default /invite/:token page every link comes back to it as before", async () => {
  const signedOut = await renderLinks({ fullPath: "/invite/tok-1", params: { token: "tok-1" }, auth: { authenticated: false } });
  const other = await renderLinks({
    fullPath: "/invite/tok-1",
    params: { token: "tok-1" },
    auth: { authenticated: true, email: "other@example.com" }
  });

  assert.equal(signedOut.signIn.params.returnTo, "/invite/tok-1");
  assert.equal(signedOut.createAccount.params.returnTo, "/invite/tok-1");
  assert.equal(other.useDifferentAccount.params.returnTo, "/invite/tok-1");
});
