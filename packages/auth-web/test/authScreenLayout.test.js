import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// AuthScreen's fixed screen as its stylesheet places it: where its top is and how tall it is, worked out from its own
// `.auth-screen` rule for a window height and the custom properties the page sets.
const source = readFileSync(fileURLToPath(new URL("../src/client/views/AuthScreen.vue", import.meta.url)), "utf8");
const rule = source.match(/\n\.auth-screen\s*\{([^}]*)\}/)?.[1] || "";

function ownDeclaration(name) {
  return rule.match(new RegExp(`(?:^|[;\\s])${name}:\\s*([^;]+);`))?.[1]?.trim();
}

function declaration(name) {
  const value = ownDeclaration(name);
  assert.ok(value, `.auth-screen declares ${name}`);
  return value;
}

// The first value of a shorthand, its parentheses kept whole.
function firstValue(shorthand) {
  let depth = 0;
  for (let index = 0; index < shorthand.length; index += 1) {
    const character = shorthand[index];
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    if (character === " " && depth === 0) return shorthand.slice(0, index);
  }
  return shorthand;
}

// A length in px, with `var(--name, fallback)` taken from `properties`, else from the rule's own declaration of it,
// else its fallback, and `100dvh` the window.
function resolve(value, { properties = {}, windowHeight = 844 } = {}) {
  let expression = value;
  let previous = "";
  while (previous !== expression) {
    previous = expression;
    expression = expression.replace(/var\((--[\w-]+)(?:,\s*([^()]*))?\)/g, (match, name, fallback = "0px") =>
      name in properties ? properties[name] : ownDeclaration(name) ?? fallback);
  }
  expression = expression.replace(/100dvh/g, `${windowHeight}px`).replace(/calc\(/g, "(").replace(/(-?\d+(?:\.\d+)?)px/g, "$1");
  assert.match(expression, /^[\d\s+\-*/().]+$/, `${value} is a length the test can work out`);
  return Function(`"use strict"; return (${expression});`)();
}

function placement(properties) {
  return {
    top: resolve(firstValue(declaration("inset")), { properties }),
    height: resolve(declaration("--auth-screen-height"), { properties })
  };
}

test("AuthScreen fills the window when the page has no app bar and no banners", () => {
  assert.deepEqual(placement({}), { top: 0, height: 844 });
});

test("AuthScreen starts below the shell's banners on a surface without an app bar", () => {
  assert.deepEqual(placement({ "--shell-error-banners-inline-height": "40px" }), { top: 40, height: 804 });
});

test("AuthScreen starts below a surface's app bar, the layout's top Vuetify gives its main, and fills the rest", () => {
  assert.deepEqual(placement({ "--v-layout-top": "64px" }), { top: 64, height: 780 });
});
