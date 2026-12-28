import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { ref } from "vue";

// The account settings' avatar upload, as uploads-image-web's managed image runtime is given it: the upload goes to
// POST /api/settings/profile/avatar with the session's CSRF token, refused before it is sent when the session has none;
// a refusal reads the avatar's field error, else the body's error, else the error's own words, else the default; and
// an upload's answer becomes the settings. The managed image runtime and the HTTP client are stand-ins that record what
// the runtime gives them; the query client is a double that answers as TanStack's does.
const RUNTIME = new URL("../src/client/composables/account-settings/accountSettingsAvatarUploadRuntime.js", import.meta.url);
const recorded = { managed: null, requests: [], session: null };
globalThis.__avatarUploadRuntimeTest = recorded;
const STUBS = Object.freeze({
  "@jskit-ai/uploads-image-web/client/styles": "export {};",
  "@jskit-ai/uploads-image-web/client/composables/createManagedImageAssetRuntime":
    "export const createManagedImageAssetRuntime = (options) => { globalThis.__avatarUploadRuntimeTest.managed = options; return { managed: true }; };",
  "@jskit-ai/http-web/client/lib/httpClient":
    "export const httpWebClient = { request: async (path, options) => { globalThis.__avatarUploadRuntimeTest.requests.push({ path, options }); return globalThis.__avatarUploadRuntimeTest.session; } };"
});
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === RUNTIME.href && Object.hasOwn(STUBS, specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});
const { createAccountSettingsAvatarUploadRuntime } = await import(RUNTIME.href);
hooks.deregister();

const SESSION_KEY = Object.freeze(["session"]);
const SETTINGS_KEY = Object.freeze(["account-settings"]);

function upload({ session = { csrfToken: "csrf-1" } } = {}) {
  recorded.managed = null;
  recorded.requests = [];
  recorded.session = session;
  const fetched = [];
  const written = [];
  const applied = [];
  const feedback = [];
  const queryClient = {
    async fetchQuery(options) {
      fetched.push({ queryKey: options.queryKey, staleTime: options.staleTime });
      return options.queryFn();
    },
    setQueryData: (queryKey, data) => written.push({ queryKey, data })
  };
  const selectedAvatarFileName = ref("");
  const runtime = createAccountSettingsAvatarUploadRuntime({
    queryClient,
    sessionQueryKey: SESSION_KEY,
    accountSettingsQueryKey: SETTINGS_KEY,
    selectedAvatarFileName,
    applySettingsData: (data) => applied.push(data),
    reportAccountFeedback: (entry) => feedback.push(entry)
  });
  return { runtime, options: recorded.managed, fetched, written, applied, feedback, selectedAvatarFileName };
}

test("the avatar uploads to the profile's avatar endpoint as the avatar field, its file name and feedback the settings'", () => {
  const { runtime, options, selectedAvatarFileName, feedback } = upload();
  assert.deepEqual(runtime, { managed: true });
  assert.equal(options.uploadEndpoint, "/api/settings/profile/avatar");
  assert.equal(options.fieldName, "avatar");
  assert.equal(options.selectedFileName, selectedAvatarFileName);
  assert.equal(options.source, "users-web.account-settings-runtime:avatar");
  options.reportFeedback({ message: "Uploaded." });
  assert.deepEqual(feedback, [{ message: "Uploaded." }]);
});

test("the upload carries the session's CSRF token, read through the session query", async () => {
  const { options, fetched } = upload({ session: { csrfToken: "csrf-1" } });
  assert.deepEqual(await options.resolveRequestHeaders(), { "csrf-token": "csrf-1" });
  assert.deepEqual(fetched, [{ queryKey: SESSION_KEY, staleTime: 60_000 }]);
  assert.deepEqual(recorded.requests, [{ path: "/api/session", options: { method: "GET" } }]);
});

test("a session without a CSRF token refuses the upload before it is sent, saying the secure request failed", async () => {
  for (const session of [{}, { csrfToken: "" }, null]) {
    const { options } = upload({ session });
    await assert.rejects(options.resolveRequestHeaders(), { message: "Unable to prepare secure avatar upload request." });
  }
});

test("a refused upload reads the avatar's field error, else the body's error, else the error's own words, else the default", () => {
  const { options } = upload();
  const message = (response, error = null) => options.resolveUploadErrorMessage({ error, response, defaultMessage: "Unable to upload avatar." });

  assert.equal(message({ body: { fieldErrors: { avatar: "The file is too large." }, error: "Upload refused." } }, new Error("Request failed.")),
    "The file is too large.");
  assert.equal(message({ body: { details: { fieldErrors: { avatar: "Not an image." } }, error: "Upload refused." } }), "Not an image.");
  // A field error about another field is not the avatar's.
  assert.equal(message({ body: { fieldErrors: { displayName: "Too long." }, error: "Upload refused." } }, new Error("Request failed.")),
    "Upload refused.");
  assert.equal(message({ body: "Bad gateway" }, new Error("Request failed.")), "Request failed.");
  assert.equal(message(null), "Unable to upload avatar.");
});

test("an uploaded avatar's answer becomes the settings, on the screen and in the settings query", () => {
  const { options, applied, written } = upload();
  const data = { profile: { avatar: { uploadedUrl: "/avatars/1.png", hasUploadedAvatar: true } } };
  options.onUploadSuccess({ data });
  assert.deepEqual(applied, [data]);
  assert.deepEqual(written, [{ queryKey: SETTINGS_KEY, data }]);
});
