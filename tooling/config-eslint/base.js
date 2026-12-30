import js from "@eslint/js";
import typescriptPlugin from "@typescript-eslint/eslint-plugin";
import typescriptParser from "@typescript-eslint/parser";
import { dataAccessConfig } from "./dataAccess.js";
import { jskitPlugin } from "./plugin/index.js";
import { typedFeaturesConfig } from "./typedFeatures.js";

const SOURCE_FILES = "**/*.{js,mjs,cjs,ts,mts,cts,vue}";
// TypeScript sources, such as an app's Playwright specs and the helpers they import, are linted with the same rules as
// its JavaScript: typescript-eslint's parser reads their types, and no rule needs type information. A declaration file
// holds only types, no code for a rule to read.
const TYPESCRIPT_FILES = "**/*.{ts,mts,cts}";
// Every JavaScript file of an application but its client code, tests, migrations and seeds (see dataAccessConfig): its
// packages' server and shared code, its own server, configuration and scripts, wherever they sit.
const DATA_ACCESS_SOURCES = Object.freeze(["**"]);

const baseConfig = Object.freeze([
  {
    // android/ and ios/ are the native projects Capacitor makes: its bridge script, the web build `npx cap sync` copies
    // in, and Gradle's and Xcode's build output, none of them the app's source.
    ignores: [
      ".jskit/**",
      "**/*.d.ts",
      "android/**",
      "coverage/**",
      "dist/**",
      "ios/**",
      "node_modules/**",
      "test-results/**"
    ]
  },
  js.configs.recommended,
  {
    files: [SOURCE_FILES],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module"
    },
    rules: {
      // ESLint 10 added these rules to its recommended preset. Keep the
      // established JSKIT lint contract stable; adopting either rule requires
      // a deliberate source migration rather than a tooling patch release.
      "no-useless-assignment": "off",
      "preserve-caught-error": "off",
      // A name read before its const, let or class in the same scope throws a ReferenceError (the temporal dead
      // zone), as a local that shadows a helper called a line earlier does. Hoisted functions, and functions that
      // run later and read a name declared below them, are fine.
      "no-use-before-define": ["error", { functions: false, classes: true, variables: false }],
      "no-unused-vars": [
        "error",
        {
          ignoreRestSiblings: true
        }
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^@jskit-ai/[^/]+$",
              message: "Use explicit JSKIT subpath imports: @jskit-ai/<package>/server or /client."
            }
          ]
        }
      ]
    }
  },
  {
    files: [TYPESCRIPT_FILES],
    languageOptions: {
      parser: typescriptParser
    },
    plugins: { "@typescript-eslint": typescriptPlugin },
    rules: {
      // The same rule, read through TypeScript's scopes: ESLint's own reports a type's names, such as the parameter of
      // a method signature in an interface, as unused variables.
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": ["error", { ignoreRestSiblings: true }]
    }
  },
  // A Playwright config passes the managed host's login state on unchanged, in every application.
  {
    files: ["**/playwright.config.{js,mjs,cjs,ts,mts,cts}", "**/playwright.*.config.{js,mjs,cjs,ts,mts,cts}"],
    plugins: { jskit: jskitPlugin },
    rules: {
      "jskit/playwright-login-unchanged": "error"
    }
  },
  // Server code is reported against the typed-features rules; an application
  // makes them errors with typedFeaturesConfig as it converts each package.
  ...typedFeaturesConfig(["**/src/server/**"], "warn"),
  // The resource is the only door to a table: the data-access rules are errors in all code but the client's.
  ...dataAccessConfig(DATA_ACCESS_SOURCES)
]);

export { baseConfig };
