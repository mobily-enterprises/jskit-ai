import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import vueParser from "vue-eslint-parser";
import { serverPathBinding } from "../plugin/rules/serverPathBinding.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({ languageOptions: { parser: vueParser, ecmaVersion: "latest", sourceType: "module" } });
const template = (body) => `<template>\n  <div>\n    ${body}\n  </div>\n</template>`;

tester.run("jskit/server-path-binding", serverPathBinding, {
  valid: [
    template("<img :src=\"serverUrl(`/api/photos/${photo.id}`)\" />"),
    template("<iframe :src=\"frameUrl('/api/reports/embed')\" />"),
    template("<a :href=\"links.signedUrl(`/api/invoices/${id}/pdf`)\">PDF</a>"),
    // An address the script resolved, a page path, and a server path in an attribute that names no address.
    template("<img :src=\"photoAddress\" />"),
    template("<a href=\"/settings\">Settings</a>"),
    template("<ListScreen api-suffix=\"/api/items\" :endpoint=\"'/api/items'\" />"),
    template("<!-- readable-check: allow server-path-binding - platform object: the web build serves this report on the page's own site -->\n    <a href=\"/api/report\">Report</a>")
  ],
  invalid: [
    { code: template("<a href=\"/api/report\">Report</a>"), errors: [{ messageId: "plainPath", data: { name: "href", path: "/api/report" } }] },
    { code: template("<img :src=\"`/api/photos/${photo.id}`\" />"), errors: [{ messageId: "boundPath", data: { name: "src", path: "`/api/photos/${photo.id}`" } }] },
    { code: template("<iframe v-bind:src=\"ready ? '/api/embed' : ''\" />"), errors: [{ messageId: "boundPath", data: { name: "src", path: "'/api/embed'" } }] },
    { code: template("<form :action=\"'/api/upload'\" />"), errors: [{ messageId: "boundPath", data: { name: "action", path: "'/api/upload'" } }] }
  ]
});
