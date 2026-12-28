import assert from "node:assert/strict";
import test from "node:test";
import { useJskitText } from "../src/client/i18n.js";
import {
  resolveProfileCopy,
  resolveProfileFeatures,
  resolveProfileRootClasses,
  resolveProfileUiClasses,
  resolveProfileUiTestIds,
  resolveProfileVariant
} from "../src/client/lib/profileElementPresentation.js";

// How ProfileClientElement's props become what it shows: its copy, its variant's root classes, its features and the
// classes and test ids an app gives it. accountSettings.browser.test.js keeps what needs the page: the element drawn
// with them, its actions and their events.
const { t } = useJskitText();

test("the copy is the catalog's English, each key the copy prop names overridden", () => {
  const defaults = {
    title: "Profile",
    replaceAvatar: "Replace avatar",
    removeAvatar: "Remove avatar",
    selectedFilePrefix: "Selected file:",
    displayName: "Display name",
    email: "Email",
    emailHint: "Managed by your sign-in account",
    saveProfile: "Save profile"
  };
  assert.deepEqual(resolveProfileCopy(undefined, t), defaults);
  assert.deepEqual(resolveProfileCopy({ saveProfile: "Keep it" }, t), { ...defaults, saveProfile: "Keep it" });
});

test("the variant is comfortable, carded and neutral unless it names another value it knows", () => {
  const comfortable = { layout: "comfortable", surface: "carded", density: "comfortable", tone: "neutral" };
  assert.deepEqual(resolveProfileVariant(undefined), comfortable);
  assert.deepEqual(resolveProfileVariant({ layout: "wide", surface: "glass", density: "airy", tone: "loud" }), comfortable);
  const compact = { layout: "compact", surface: "plain", density: "compact", tone: "emphasized" };
  assert.deepEqual(resolveProfileVariant(compact), compact);
});

test("the root's classes name each part of the variant, the app's own root class last", () => {
  assert.deepEqual(resolveProfileRootClasses(resolveProfileVariant({}), resolveProfileUiClasses({})), [
    "profile-client-element",
    "profile-client-element--layout-comfortable",
    "profile-client-element--surface-carded",
    "profile-client-element--density-comfortable",
    "profile-client-element--tone-neutral"
  ]);
  const variant = resolveProfileVariant({ layout: "compact", surface: "plain", density: "compact", tone: "emphasized" });
  assert.deepEqual(resolveProfileRootClasses(variant, resolveProfileUiClasses({ classes: { root: " custom-root " } })), [
    "profile-client-element",
    "profile-client-element--layout-compact",
    "profile-client-element--surface-plain",
    "profile-client-element--density-compact",
    "profile-client-element--tone-emphasized",
    "custom-root"
  ]);
});

test("the header and avatar removal show unless the features turn them off", () => {
  assert.deepEqual(resolveProfileFeatures(undefined), { header: true, removeAvatar: true });
  assert.deepEqual(resolveProfileFeatures({ header: false, removeAvatar: false }), { header: false, removeAvatar: false });
  // Only false turns a feature off.
  assert.deepEqual(resolveProfileFeatures({ header: 0, removeAvatar: null }), { header: true, removeAvatar: true });
});

test("the card takes the app's class, and each part its test id, the element's own by default", () => {
  assert.deepEqual(resolveProfileUiClasses(undefined), { root: "", card: "" });
  assert.deepEqual(resolveProfileUiClasses({ classes: { root: "custom-root", card: " custom-card " } }), { root: "custom-root", card: "custom-card" });
  assert.deepEqual(resolveProfileUiTestIds(undefined), {
    root: "profile-client-element",
    card: "profile-client-card",
    submitButton: "profile-submit-button",
    avatarReplaceButton: "profile-avatar-replace-button",
    avatarRemoveButton: "profile-avatar-remove-button"
  });
  assert.deepEqual(resolveProfileUiTestIds({ testIds: { root: "custom-id", submitButton: "custom-submit" } }), {
    root: "custom-id",
    card: "profile-client-card",
    submitButton: "custom-submit",
    avatarReplaceButton: "profile-avatar-replace-button",
    avatarRemoveButton: "profile-avatar-remove-button"
  });
});
