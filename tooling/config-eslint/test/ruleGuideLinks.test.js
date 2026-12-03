import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { jskitPlugin } from "../plugin/index.js";

// Every finding ends with its rule's guide link: the page and the section that explain it. A link to a section the
// guide does not have leaves the reader on the page's top with nothing to read.

const GUIDE_URL = "https://mobily-enterprises.github.io/jskit-ai/guide/";
const GUIDE_ROOT = new URL("../../../packages/agent-docs/site/guide/", import.meta.url);

// The anchors VitePress gives a page's headings: an explicit {#id}, otherwise the heading's text as its slug.
function headingAnchors(markdown) {
  const anchors = new Set();
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/u.test(line)) {
      fenced = !fenced;
      continue;
    }
    const heading = fenced ? null : /^#{1,6}\s+(.+?)\s*$/u.exec(line);
    if (!heading) {
      continue;
    }
    const explicit = /\{#([^}]+)\}\s*$/u.exec(heading[1]);
    anchors.add(explicit ? explicit[1] : slugify(heading[1]));
  }
  return anchors;
}

function slugify(text) {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036F]/gu, "")
    .replace(/[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'“”‘’<>,.?/]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .replace(/^(\d)/u, "_$1")
    .toLowerCase();
}

test("every jskit rule links a guide section that exists", async () => {
  const anchorsByPage = new Map();
  const broken = [];
  for (const [name, rule] of Object.entries(jskitPlugin.rules)) {
    const url = rule.meta.docs.url;
    assert.ok(url.startsWith(GUIDE_URL), `jskit/${name} links no guide page: ${url}`);
    const [page, anchor] = url.slice(GUIDE_URL.length).split("#");
    if (!anchorsByPage.has(page)) {
      const markdown = await readFile(new URL(`${page}.md`, GUIDE_ROOT), "utf8").catch(() => null);
      anchorsByPage.set(page, markdown === null ? null : headingAnchors(markdown));
    }
    const anchors = anchorsByPage.get(page);
    if (!anchors || (anchor && !anchors.has(anchor))) {
      broken.push(`jskit/${name}: ${url}`);
    }
  }
  assert.deepEqual(broken, []);
});
