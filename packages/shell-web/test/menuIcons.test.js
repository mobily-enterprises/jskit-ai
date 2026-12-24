import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveMenuLinkIcon,
  resolveSurfaceSwitchIcon
} from "../src/client/lib/menuIcons.js";

test("an explicit menu icon is used as given, an app alias or path alike", () => {
  assert.equal(resolveMenuLinkIcon({ icon: "$receiptLong" }), "$receiptLong");
  assert.equal(resolveMenuLinkIcon({ icon: "svg:M1 1h22v22H1z" }), "svg:M1 1h22v22H1z");
  assert.equal(resolveSurfaceSwitchIcon("home", "$terminal"), "$terminal");
});

test("menu links without an icon get a Material Symbols alias from their label or target", () => {
  assert.equal(resolveMenuLinkIcon({ label: "Home", to: "/home" }), "$home");
  assert.equal(resolveMenuLinkIcon({ label: "Settings", to: "/home/settings" }), "$settings");
  assert.equal(resolveMenuLinkIcon({ label: "Sign in", to: "/auth/login" }), "$login");
  assert.equal(resolveMenuLinkIcon({ label: "Members", to: "/w/acme/members" }), "$group");
  assert.equal(resolveMenuLinkIcon({ label: "Go to admin" }), "$adminPanelSettings");
  assert.equal(resolveSurfaceSwitchIcon("console"), "$terminal");
  assert.equal(resolveSurfaceSwitchIcon("reports"), "$arrowCircleRight");
});
