import { createApp, h } from "vue";
import { createVuetify } from "vuetify";
import { VApp } from "vuetify/components/VApp";
import { VCheckbox, VCheckboxBtn } from "vuetify/components/VCheckbox";
import { VMain } from "vuetify/components/VMain";
import { VRadio } from "vuetify/components/VRadio";
import { VRadioGroup } from "vuetify/components/VRadioGroup";
import { VSwitch } from "vuetify/components/VSwitch";
import "vuetify/styles";
import "../../../src/client/material.css";
import { createMaterialVuetifyOptions } from "../../../src/client/index.js";

// Switches, checkboxes and radios with JSKIT's Material 3 options and stylesheet, as an app draws them
// (touchTargets.browser.test.js): a switch with its label (a settings row's "Takes checks"), one already on and one
// without a label (as a list row's append slot holds it), a checkbox with its label and a bare one, a radio group in a
// column and an inline one, and a checkbox, a switch and a radio group in Vuetify's comfortable and compact densities.
// Each sits in its own block, apart from the next.
const radios = (props) => h(VRadioGroup, { hideDetails: true, ...props }, () => (
  ["Free", "Team", "Business"].map((label) => h(VRadio, { label, value: label.toLowerCase() }))
));

const controls = [
  ["switch", () => h(VSwitch, { label: "Takes checks", hideDetails: true })],
  ["switch-on", () => h(VSwitch, { label: "Takes checks", hideDetails: true, modelValue: true })],
  ["switch-bare", () => h(VSwitch, { hideDetails: true, "aria-label": "Takes checks" })],
  ["checkbox", () => h(VCheckbox, { label: "Email me", hideDetails: true })],
  ["checkbox-bare", () => h(VCheckboxBtn, { "aria-label": "Email me" })],
  ["radios", () => radios({ label: "Plan" })],
  ["radios-inline", () => radios({ inline: true })],
  ["checkbox-comfortable", () => h(VCheckbox, { label: "Email me", hideDetails: true, density: "comfortable" })],
  ["checkbox-compact", () => h(VCheckbox, { label: "Email me", hideDetails: true, density: "compact" })],
  ["switch-compact", () => h(VSwitch, { label: "Takes checks", hideDetails: true, density: "compact" })],
  ["radios-comfortable", () => radios({ density: "comfortable" })],
  ["radios-compact", () => radios({ density: "compact" })]
];

const App = () => h(VApp, () => h(VMain, { class: "pa-6" }, () => h("div", { style: "width: 320px" }, (
  controls.map(([testId, control]) => h("div", { class: "mb-6", "data-testid": testId }, control()))
))));

createApp(App).use(createVuetify(createMaterialVuetifyOptions())).mount("#app");
