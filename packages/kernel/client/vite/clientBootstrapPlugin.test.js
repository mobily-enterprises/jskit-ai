import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CLIENT_BOOTSTRAP_RESOLVED_ID,
  CLIENT_BOOTSTRAP_VIRTUAL_ID,
  createJskitClientBootstrapPlugin,
  createVirtualModuleSource,
  resolveLocalePackageIds,
  resolveCanonicalLocalPackageId,
  resolveLocalPackageForSpecifier,
  resolveLocalPackageSources,
  resolveClientOptimizeIncludeSpecifiers,
  resolveClientOptimizeExcludeSpecifiers,
  resolveLocalScopePackageIds,
  resolveInstalledClientModules,
  resolveInstalledViteProxyEntries
} from "./clientBootstrapPlugin.js";

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writePackageMetadata(packageRoot, packageMetadata) {
  const packageJsonPath = path.join(packageRoot, "package.json");
  const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
  const { packageId, version, description, ...jskit } = packageMetadata;
  packageJson.name = packageId || packageJson.name;
  packageJson.version = version || packageJson.version;
  if (description) {
    packageJson.description = description;
  }
  packageJson.jskit = Object.keys(jskit).length > 0 ? jskit : { kind: "runtime" };
  await writeJson(packageJsonPath, packageJson);
}

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function declareInstalledPackages(appRoot, packages = {}) {
  const packageJsonPath = path.join(appRoot, "package.json");
  const packageJson = (await pathExists(packageJsonPath))
    ? JSON.parse(await readFile(packageJsonPath, "utf8"))
    : { name: "fixture-app", private: true, type: "module" };
  packageJson.dependencies = { ...(packageJson.dependencies || {}) };

  for (const [packageId, options] of Object.entries(packages)) {
    const packagePath = String(options?.packagePath || "").trim();
    const packageRoot = packagePath
      ? path.join(appRoot, packagePath)
      : path.join(appRoot, "node_modules", ...packageId.split("/"));
    packageJson.dependencies[packageId] = packagePath ? `file:${packagePath}` : "1.0.0";
    await mkdir(packageRoot, { recursive: true });
    const installedPackageJsonPath = path.join(packageRoot, "package.json");
    if (!(await pathExists(installedPackageJsonPath))) {
      await writeJson(installedPackageJsonPath, {
        name: packageId,
        version: "1.0.0",
        exports: options?.exports || {}
      });
    }
    if (!JSON.parse(await readFile(installedPackageJsonPath, "utf8")).jskit) {
      await writePackageMetadata(packageRoot, {
        packageId,
        version: "1.0.0"
      });
    }
  }

  await writeJson(packageJsonPath, packageJson);
}

test("resolveLocalPackageSources includes every file dependency regardless of scope or exports", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-local-resolution-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  await declareInstalledPackages(tempRoot, {
    "@local/main": { packagePath: "packages/main" },
    "@local/feature": { packagePath: "packages/feature" },
    "@example/local-utility": { packagePath: "packages/utility" },
    "@example/published": {}
  });
  const utilityPackageJsonPath = path.join(
    tempRoot,
    "packages",
    "utility",
    "package.json"
  );
  const utilityPackageJson = JSON.parse(await readFile(utilityPackageJsonPath, "utf8"));
  delete utilityPackageJson.jskit;
  await writeJson(utilityPackageJsonPath, utilityPackageJson);

  const localPackages = await resolveLocalPackageSources({ appRoot: tempRoot });
  assert.deepEqual(localPackages.map((entry) => entry.packageId), [
    "@example/local-utility",
    "@local/feature",
    "@local/main"
  ]);
  const mainPackage = localPackages.find((entry) => entry.packageId === "@local/main");
  assert.equal(
    mainPackage.installedPackageRoot,
    path.join(tempRoot, "node_modules", "@local", "main")
  );
  assert.equal(
    mainPackage.sourcePackageRoot,
    path.join(tempRoot, "packages", "main")
  );
  assert.equal(resolveLocalPackageForSpecifier("@local/main/client", localPackages), mainPackage);
  assert.equal(
    resolveLocalPackageForSpecifier("@example/local-utility/shared?raw", localPackages)?.packageId,
    "@example/local-utility"
  );
  assert.equal(resolveLocalPackageForSpecifier("@example/published/client", localPackages), null);
});

test("resolveCanonicalLocalPackageId translates Vite's selected export target to source", () => {
  const localPackage = {
    installedPackageRoot: path.join("/app", "node_modules", "@local", "main"),
    sourcePackageRoot: path.join("/app", "packages", "main")
  };

  assert.equal(
    resolveCanonicalLocalPackageId(
      "/app/node_modules/@local/main/browser/condition-entry.js?vue&type=script",
      localPackage
    ),
    "/app/packages/main/browser/condition-entry.js?vue&type=script"
  );
  assert.equal(
    resolveCanonicalLocalPackageId("/app/packages/main/browser/already-source.js", localPackage),
    "/app/packages/main/browser/already-source.js"
  );
  assert.equal(resolveCanonicalLocalPackageId("/app/node_modules/published/index.js", localPackage), "");
});

test("createVirtualModuleSource renders deterministic client module imports", () => {
  const source = createVirtualModuleSource([
    {
      packageId: "@z/pkg",
      packageMetadataUiRoutes: [{ id: "z.route", path: "/z", scope: "global", componentKey: "z-view" }],
      packageMetadataClientProviders: [{ export: "ZProvider", entrypoint: "src/client/providers/ZProvider.js" }]
    },
    {
      packageId: "@a/pkg",
      packageMetadataUiRoutes: [{ id: "a.route", path: "/a", scope: "global", componentKey: "a-view" }],
      packageMetadataClientProviders: [{ export: "AProvider", entrypoint: "src/client/providers/AProvider.js" }]
    }
  ], []);

  assert.match(source, /import \* as clientModule0 from "@a\/pkg\/client";/);
  assert.match(source, /import \* as clientModule1 from "@z\/pkg\/client";/);
  assert.match(source, /packageMetadataUiRoutes: \[\{"id":"a\.route","path":"\/a","scope":"global","componentKey":"a-view"\}\]/);
  assert.match(source, /packageMetadataClientProviders: \[\{"export":"AProvider","entrypoint":"src\/client\/providers\/AProvider\.js"\}\]/);
  assert.match(source, /packageMetadataUiRoutes: \[\{"id":"z\.route","path":"\/z","scope":"global","componentKey":"z-view"\}\]/);
  assert.match(source, /packageMetadataClientProviders: \[\{"export":"ZProvider","entrypoint":"src\/client\/providers\/ZProvider\.js"\}\]/);
  assert.match(source, /bootClientModules/);
  assert.match(source, /installedClientModules/);
});

test("createVirtualModuleSource imports a provider by its own subpath when the bootstrap needs no more of the package", () => {
  const source = createVirtualModuleSource([
    {
      packageId: "@a/screens",
      packageMetadataClientProviders: [{ export: "ScreensProvider", entrypoint: "src/client/providers/ScreensProvider.js" }],
      bootImports: { barrel: false, providers: [{ export: "ScreensProvider", specifier: "@a/screens/client/providers/ScreensProvider" }] }
    },
    { packageId: "@b/library", bootImports: { barrel: false, providers: [] } },
    { packageId: "@c/routes", bootImports: { barrel: true } }
  ], []);

  assert.match(source, /import \* as clientProviders0_0 from "@a\/screens\/client\/providers\/ScreensProvider";/);
  assert.match(source, /module: Object\.freeze\(\{ ScreensProvider: clientProviders0_0\.ScreensProvider \}\)/);
  assert.match(source, /packageId: "@b\/library", module: Object\.freeze\(\{\}\)/);
  assert.match(source, /import \* as clientModule2 from "@c\/routes\/client";/);
  assert.doesNotMatch(source, /"@a\/screens\/client"|"@b\/library\/client"/);
});

test("resolveInstalledClientModules imports a package's ./client barrel only when the bootstrap reads more than its providers", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-boot-imports-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const provider = { entrypoint: "src/client/providers/Provider.js", export: "ExampleProvider" };
  const packages = {
    "@example/screens": {
      exports: {
        "./client": { types: "./src/client/index.d.ts", default: "./src/client/index.js" },
        "./client/providers/Provider": { types: "./src/client/providers/Provider.d.ts", default: "./src/client/providers/Provider.js" }
      },
      barrel: 'export { ExampleProvider } from "./providers/Provider.js";\nexport { default as SettingsScreen } from "./SettingsScreen.js";\n',
      providers: [provider]
    },
    "@example/library": {
      exports: { "./client": "./src/client/index.js" },
      barrel: 'export { formatThing } from "./format.js";\n'
    },
    "@example/routes": {
      exports: { "./client": "./src/client/index.js", "./client/providers/Provider": "./src/client/providers/Provider.js" },
      barrel: "export const routeComponents = {};\n",
      providers: [provider],
      routes: [{ id: "example.route", path: "/example", scope: "global", componentKey: "example" }]
    },
    "@example/client-routes": {
      exports: { "./client": "./src/client/index.js" },
      barrel: "export const clientRoutes = [];\n"
    },
    "@example/star": {
      exports: { "./client": "./src/client/index.js" },
      barrel: 'export * from "./everything.js";\n'
    },
    "@example/unexported-provider": {
      exports: { "./client": "./src/client/index.js" },
      barrel: 'export { ExampleProvider } from "./providers/Provider.js";\n',
      providers: [provider]
    },
    "@example/conditional": {
      exports: { "./client": { browser: "./src/client/index.js", default: "./src/server/index.js" } },
      barrel: 'export { formatThing } from "./format.js";\n'
    }
  };
  await declareInstalledPackages(tempRoot, Object.fromEntries(
    Object.entries(packages).map(([packageId, { exports }]) => [packageId, { exports }])
  ));
  for (const [packageId, { barrel, providers = [], routes = [] }] of Object.entries(packages)) {
    const packageRoot = path.join(tempRoot, "node_modules", ...packageId.split("/"));
    await writePackageMetadata(packageRoot, {
      packageId,
      version: "1.0.0",
      runtime: { client: { providers } },
      metadata: { ui: { routes } }
    });
    await mkdir(path.join(packageRoot, "src", "client"), { recursive: true });
    await writeFile(path.join(packageRoot, "src", "client", "index.js"), barrel, "utf8");
  }

  const bootImports = Object.fromEntries(
    (await resolveInstalledClientModules({ appRoot: tempRoot })).map((entry) => [entry.packageId, entry.bootImports])
  );

  assert.deepEqual(bootImports, {
    "@example/client-routes": { barrel: true },
    "@example/conditional": { barrel: true },
    "@example/library": { barrel: false, providers: [] },
    "@example/routes": { barrel: true },
    "@example/screens": {
      barrel: false,
      providers: [{ export: "ExampleProvider", specifier: "@example/screens/client/providers/Provider" }]
    },
    "@example/star": { barrel: true },
    "@example/unexported-provider": { barrel: true }
  });
});

test("resolveClientOptimizeIncludeSpecifiers prepares the provider subpaths the bootstrap imports", () => {
  const include = resolveClientOptimizeIncludeSpecifiers([
    {
      packageId: "@a/screens",
      sourceType: "npm-package",
      bootImports: { barrel: false, providers: [{ export: "ScreensProvider", specifier: "@a/screens/client/providers/ScreensProvider" }] }
    },
    {
      packageId: "@b/local",
      sourceType: "local-package",
      bootImports: { barrel: false, providers: [{ export: "LocalProvider", specifier: "@b/local/client/providers/LocalProvider" }] }
    }
  ]);

  assert.deepEqual(include, ["@a/screens/client", "@a/screens/client/providers/ScreensProvider"]);
});

test("resolveClientOptimizeExcludeSpecifiers lets Vite scan local source imports", () => {
  const exclude = resolveClientOptimizeExcludeSpecifiers([
    {
      packageId: "@z/pkg",
      sourceType: "packages-directory",
      packageMetadataUiRoutes: []
    },
    {
      packageId: "@a/pkg",
      sourceType: "app-local-package",
      packageMetadataUiRoutes: []
    },
    {
      packageId: "@b/pkg",
      sourceType: "local-package",
      packageMetadataUiRoutes: []
    },
    {
      packageId: "@c/pkg",
      sourceType: "npm",
      packageMetadataUiRoutes: []
    }
  ]);

  assert.deepEqual(exclude, []);
});

test("resolveClientOptimizeExcludeSpecifiers includes packageMetadata-declared excludes", () => {
  const exclude = resolveClientOptimizeExcludeSpecifiers([
    {
      packageId: "@z/pkg",
      sourceType: "packages-directory",
      packageMetadataUiRoutes: [],
      packageMetadataClientOptimizeExcludeSpecifiers: ["@z/pkg/client"]
    },
    {
      packageId: "@a/pkg",
      sourceType: "local-package",
      packageMetadataUiRoutes: [],
      packageMetadataClientOptimizeExcludeSpecifiers: ["external-problem-dep"]
    }
  ]);

  assert.deepEqual(exclude, [
    "@z/pkg/client",
    "external-problem-dep"
  ]);
});

test("resolveClientOptimizeIncludeSpecifiers includes only non-local package clients", () => {
  const include = resolveClientOptimizeIncludeSpecifiers([
    {
      packageId: "@z/pkg",
      sourceType: "packages-directory",
      packageMetadataUiRoutes: []
    },
    {
      packageId: "@a/pkg",
      sourceType: "app-local-package",
      packageMetadataUiRoutes: []
    },
    {
      packageId: "@b/pkg",
      sourceType: "local-package",
      packageMetadataUiRoutes: []
    },
    {
      packageId: "@c/pkg",
      sourceType: "npm",
      packageMetadataUiRoutes: []
    }
  ]);

  assert.deepEqual(include, ["@c/pkg/client", "@z/pkg/client"]);
});

test("resolveClientOptimizeIncludeSpecifiers omits excluded package clients", () => {
  const include = resolveClientOptimizeIncludeSpecifiers(
    [
      {
        packageId: "@z/pkg",
        sourceType: "packages-directory",
        packageMetadataUiRoutes: []
      },
      {
        packageId: "@c/pkg",
        sourceType: "npm",
        packageMetadataUiRoutes: [],
        packageMetadataClientOptimizeIncludeSpecifiers: ["extra-dep"]
      }
    ],
    ["@z/pkg/client", "extra-dep"]
  );

  assert.deepEqual(include, ["@c/pkg/client"]);
});

test("resolveInstalledClientModules returns only installed packages with a client export", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const appRoot = tempRoot;

  await declareInstalledPackages(appRoot, {
    "@example/has-client": {},
    "@example/no-client": {}
  });

  await mkdir(path.join(appRoot, "node_modules", "@example", "has-client"), { recursive: true });
  await writeJson(path.join(appRoot, "node_modules", "@example", "has-client", "package.json"), {
    name: "@example/has-client",
    version: "1.0.0",
    jskit: { kind: "runtime" },
    exports: {
      "./client": "./src/client/index.js"
    }
  });

  await mkdir(path.join(appRoot, "node_modules", "@example", "no-client"), { recursive: true });
  await writeJson(path.join(appRoot, "node_modules", "@example", "no-client", "package.json"), {
    name: "@example/no-client",
    version: "1.0.0",
    jskit: { kind: "runtime" },
    exports: {
      "./server": "./src/server/index.js"
    }
  });

  const packageIds = (await resolveInstalledClientModules({ appRoot })).map((entry) => entry.packageId);

  assert.deepEqual(packageIds, ["@example/has-client"]);
});

test("resolveInstalledClientModules returns installed modules with client exports", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-modules-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  await declareInstalledPackages(tempRoot, { "@example/has-client": {} });

  const packageRoot = path.join(tempRoot, "node_modules", "@example", "has-client");
  await mkdir(packageRoot, { recursive: true });
  await writeJson(path.join(packageRoot, "package.json"), {
    name: "@example/has-client",
    version: "1.0.0",
    exports: {
      "./client": "./src/client/index.js"
    }
  });
  await writePackageMetadata(packageRoot, {
    packageId: "@example/has-client",
    version: "1.0.0",
    runtime: {
      client: {
        providers: [
          {
            entrypoint: "src/client/providers/HasClientProvider.js",
            export: "HasClientProvider"
          }
        ]
      }
    },
    metadata: {
      client: {
        optimizeDeps: {
          include: ["mime-match"]
        }
      },
      ui: {
        routes: [
          {
            id: "auth.default-login-2",
            path: "/auth/default-login-2",
            scope: "global",
            componentKey: "auth-login",
            autoRegister: true
          }
        ]
      }
    }
  });
  const modules = await resolveInstalledClientModules({ appRoot: tempRoot });

  assert.equal(modules.length, 1);
  assert.equal(modules[0].packageId, "@example/has-client");
  assert.equal(modules[0].sourceType, "npm-package");
  assert.equal(Array.isArray(modules[0].packageMetadataUiRoutes), true);
  assert.equal(modules[0].packageMetadataUiRoutes.length, 1);
  assert.equal(modules[0].packageMetadataUiRoutes[0].id, "auth.default-login-2");
  assert.equal(Array.isArray(modules[0].packageMetadataClientProviders), true);
  assert.equal(modules[0].packageMetadataClientProviders.length, 1);
  assert.equal(modules[0].packageMetadataClientProviders[0].export, "HasClientProvider");
  assert.equal(Array.isArray(modules[0].packageMetadataClientOptimizeIncludeSpecifiers), true);
  assert.deepEqual(modules[0].packageMetadataClientOptimizeIncludeSpecifiers, ["mime-match"]);
});

test("resolveInstalledClientModules resolves a packageMetadata from a file dependency", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-package-path-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  await declareInstalledPackages(tempRoot, {
    "@example/has-client": { packagePath: "packages/has-client" }
  });

  const packageRoot = path.join(tempRoot, "node_modules", "@example", "has-client");
  await mkdir(packageRoot, { recursive: true });
  await writeJson(path.join(packageRoot, "package.json"), {
    name: "@example/has-client",
    version: "1.0.0",
    exports: {
      "./client": "./src/client/index.js"
    }
  });
  await mkdir(path.join(tempRoot, "packages", "has-client"), { recursive: true });
  await writeJson(path.join(tempRoot, "packages", "has-client", "package.json"), {
    name: "@example/has-client",
    version: "1.0.0",
    exports: {
      "./client": "./src/client/index.js"
    }
  });
  await writePackageMetadata(path.join(tempRoot, "packages", "has-client"), {
    packageId: "@example/has-client",
    version: "1.0.0",
    runtime: {
      client: {
        providers: [
          {
            entrypoint: "src/client/providers/LocalClientProvider.js",
            export: "LocalClientProvider"
          }
        ]
      }
    },
    metadata: {
      ui: {
        routes: [
          {
            id: "local.route",
            path: "/local",
            scope: "global",
            componentKey: "local-view",
            autoRegister: true
          }
        ]
      }
    }
  });

  const modules = await resolveInstalledClientModules({ appRoot: tempRoot });

  assert.equal(modules.length, 1);
  assert.equal(modules[0].packageId, "@example/has-client");
  assert.equal(modules[0].sourceType, "local-package");
  assert.equal(modules[0].packageMetadataUiRoutes.length, 1);
  assert.equal(modules[0].packageMetadataUiRoutes[0].id, "local.route");
  assert.equal(modules[0].packageMetadataClientProviders.length, 1);
  assert.equal(modules[0].packageMetadataClientProviders[0].export, "LocalClientProvider");
});

test("resolveInstalledViteProxyEntries derives proxy config directly from package metadata", () => {
  const proxy = resolveInstalledViteProxyEntries(
    [
      {
        packageId: "@example/realtime",
        packageMetadata: {
          vite: {
            proxy: {
              "/socket.io": {
                changeOrigin: true,
                ws: true
              }
            }
          }
        }
      }
    ],
    {
      proxyTarget: "http://localhost:3000"
    }
  );

  assert.deepEqual(proxy, {
    "/socket.io": {
      target: "http://localhost:3000",
      changeOrigin: true,
      ws: true
    }
  });
  proxy["/socket.io"].prependPath = false;
  assert.equal(proxy["/socket.io"].prependPath, false);
});

test("resolveInstalledViteProxyEntries rejects ambiguous package proxy paths", () => {
  assert.throws(
    () => resolveInstalledViteProxyEntries(
      ["@example/alpha", "@example/beta"].map((packageId) => ({
        packageId,
        packageMetadata: {
          vite: {
            proxy: {
              "/socket.io": { target: "http://localhost:3000" }
            }
          }
        }
      }))
    ),
    /declared by both @example\/alpha and @example\/beta/u
  );
});

test("resolveInstalledViteProxyEntries rejects malformed package proxy metadata", () => {
  const cases = [
    [{ "/socket.io": { ws: "yes" } }, 'Vite proxy path "/socket.io" from @example/realtime requires ws to be boolean.'],
    [{ "/socket.io": { changeOrigin: 1 } }, 'Vite proxy path "/socket.io" from @example/realtime requires changeOrigin to be boolean.'],
    [{ "socket.io": {} }, 'Vite proxy path "socket.io" from @example/realtime must start with one "/".'],
    [{ "//socket.io": {} }, 'Vite proxy path "//socket.io" from @example/realtime must start with one "/".'],
    [{ "/socket.io": "http://localhost:3000" }, 'Vite proxy path "/socket.io" from @example/realtime must be an object.'],
    [{ "/socket.io": { rewrite: true } }, 'Vite proxy path "/socket.io" from @example/realtime has unsupported field: rewrite.'],
    [
      { "/socket.io": { secure: false, rewrite: true } },
      'Vite proxy path "/socket.io" from @example/realtime has unsupported fields: rewrite, secure.'
    ],
    [{ "/socket.io": { target: 3000 } }, 'Vite proxy path "/socket.io" from @example/realtime requires target to be a string.']
  ];
  for (const [proxy, message] of cases) {
    assert.throws(
      () => resolveInstalledViteProxyEntries([
        { packageId: "@example/realtime", packageMetadata: { vite: { proxy } } }
      ], { proxyTarget: "http://localhost:3000" }),
      { message },
      message
    );
  }
  assert.throws(
    () => resolveInstalledViteProxyEntries([
      { packageId: "@example/realtime", packageMetadata: { vite: { proxy: { "/socket.io": { ws: true } } } } }
    ]),
    {
      message: 'Vite proxy path "/socket.io" from @example/realtime requires target or ' +
        "createJskitClientBootstrapPlugin({ proxyTarget })."
    }
  );
  assert.throws(
    () => resolveInstalledViteProxyEntries([
      { packageId: "@example/realtime", packageMetadata: { vite: { proxy: ["/socket.io"] } } }
    ]),
    { message: "@example/realtime package.json#jskit.vite.proxy must be an object." }
  );
});

test("resolveLocalScopePackageIds excludes development-only local packages from runtime composition", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-local-scope-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  await writeJson(path.join(tempRoot, "package.json"), {
    name: "fixture-app",
    dependencies: {
      "@local/feature": "file:packages/feature",
      "@example/remote": "^1.0.0"
    },
    devDependencies: {
      "@local/dev-only": "file:packages/dev-only"
    }
  });

  const packageIds = await resolveLocalScopePackageIds({ appRoot: tempRoot });

  assert.deepEqual(packageIds, ["@local/feature"]);
});

test("createJskitClientBootstrapPlugin resolves and loads virtual module", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-plugin-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();

  try {
    await declareInstalledPackages(tempRoot, { "@example/has-client": {} });

    const packageRoot = path.join(tempRoot, "node_modules", "@example", "has-client");
    await mkdir(packageRoot, { recursive: true });
    await writeJson(path.join(packageRoot, "package.json"), {
      name: "@example/has-client",
      version: "1.0.0",
      jskit: { kind: "runtime" },
      exports: {
        "./client": "./src/client/index.js"
      }
    });
    process.chdir(tempRoot);
    const plugin = createJskitClientBootstrapPlugin();

    const resolvedId = await plugin.resolveId(CLIENT_BOOTSTRAP_VIRTUAL_ID);
    assert.equal(resolvedId, CLIENT_BOOTSTRAP_RESOLVED_ID);

    const source = await plugin.load(CLIENT_BOOTSTRAP_RESOLVED_ID);
    assert.match(String(source || ""), /@example\/has-client\/client/);
    assert.match(String(source || ""), /bootInstalledClientModules/);
  } finally {
    process.chdir(previousCwd);
  }
});

test("createJskitClientBootstrapPlugin keeps a restart from clearing the log unless the app chooses otherwise", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-clear-screen-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();

  try {
    await declareInstalledPackages(tempRoot);
    process.chdir(tempRoot);
    const plugin = createJskitClientBootstrapPlugin();

    assert.equal((await plugin.config({})).clearScreen, false);
    assert.equal((await plugin.config({ clearScreen: true })).clearScreen, true);
  } finally {
    process.chdir(previousCwd);
  }
});

test("createJskitClientBootstrapPlugin contributes installed package proxies without generated state", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-proxy-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();

  try {
    await declareInstalledPackages(tempRoot, { "@example/realtime": {} });
    const packageRoot = path.join(tempRoot, "node_modules", "@example", "realtime");
    await writePackageMetadata(packageRoot, {
      packageId: "@example/realtime",
      version: "1.0.0",
      vite: {
        proxy: {
          "/socket.io": {
            changeOrigin: true,
            ws: true
          }
        }
      }
    });

    process.chdir(tempRoot);
    const plugin = createJskitClientBootstrapPlugin({
      proxyTarget: "http://localhost:3000"
    });
    const config = await plugin.config({
      server: {
        proxy: {
          "/api": {
            target: "http://localhost:3000",
            changeOrigin: true
          }
        }
      }
    });

    assert.deepEqual(config.server.proxy, {
      "/api": {
        target: "http://localhost:3000",
        changeOrigin: true
      },
      "/socket.io": {
        target: "http://localhost:3000",
        changeOrigin: true,
        ws: true
      }
    });
  } finally {
    process.chdir(previousCwd);
  }
});

test("createJskitClientBootstrapPlugin resolves multiple local packages before Vite dependency resolution", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-plugin-local-resolution-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();

  try {
    await declareInstalledPackages(tempRoot, {
      "@local/main": { packagePath: "packages/main" },
      "@local/feature": { packagePath: "packages/feature" },
      "@example/local-utility": { packagePath: "packages/utility" },
      "@example/published": {}
    });

    const packageFixtures = [
      {
        packageId: "@local/main",
        packageDirectory: "main",
        exports: {
          "./client": "./custom/main-client.js",
          "./shared": "./custom/main-shared.js"
        }
      },
      {
        packageId: "@local/feature",
        packageDirectory: "feature",
        exports: {
          "./client": "./browser/feature-client.js",
          "./shared": "./browser/feature-shared.js"
        }
      },
      {
        packageId: "@example/local-utility",
        packageDirectory: "utility",
        exports: {
          ".": "./browser/utility.js",
          "./shared": "./browser/utility-shared.js"
        }
      }
    ];
    for (const fixture of packageFixtures) {
      const packageJson = {
        name: fixture.packageId,
        version: "1.0.0",
        exports: fixture.exports
      };
      const sourcePackageRoot = path.join(tempRoot, "packages", fixture.packageDirectory);
      const installedPackageRoot = path.join(tempRoot, "node_modules", ...fixture.packageId.split("/"));
      await mkdir(sourcePackageRoot, { recursive: true });
      await mkdir(installedPackageRoot, { recursive: true });
      await writeJson(path.join(sourcePackageRoot, "package.json"), packageJson);
      await writeJson(path.join(installedPackageRoot, "package.json"), packageJson);
      await writePackageMetadata(sourcePackageRoot, {
        packageId: fixture.packageId,
        version: "1.0.0"
      });
    }

    const publishedPackageRoot = path.join(tempRoot, "node_modules", "@example", "published");
    await mkdir(publishedPackageRoot, { recursive: true });
    await writeJson(path.join(publishedPackageRoot, "package.json"), {
      name: "@example/published",
      version: "1.0.0",
      exports: {
        "./client": "./src/client/index.js"
      }
    });

    process.chdir(tempRoot);
    const plugin = createJskitClientBootstrapPlugin();
    await plugin.config({}, { command: "serve", mode: "development" });
    const viteResolvedIds = new Map([
      ["@local/main/client", path.join(tempRoot, "node_modules", "@local", "main", "custom", "main-client.js")],
      ["@local/main/shared", path.join(tempRoot, "node_modules", "@local", "main", "custom", "main-shared.js")],
      ["@local/feature/client", path.join(tempRoot, "node_modules", "@local", "feature", "browser", "feature-client.js")],
      ["@local/feature/shared", path.join(tempRoot, "node_modules", "@local", "feature", "browser", "feature-shared.js")],
      ["@example/local-utility", path.join(tempRoot, "node_modules", "@example", "local-utility", "browser", "utility.js")],
      ["@example/local-utility/shared", path.join(tempRoot, "node_modules", "@example", "local-utility", "browser", "utility-shared.js")]
    ]);
    await plugin.configResolved({
      optimizeDeps: {},
      environments: { client: { optimizeDeps: { entries: ["index.html"] } } },
      build: { rolldownOptions: {} },
      createResolver(options) {
        assert.equal(options.scan, true);
        return async (source, importer) => {
          assert.ok(importer === undefined || importer === path.join(tempRoot, "package.json"));
          return viteResolvedIds.get(source);
        };
      }
    });
    const resolveId = async (source) => plugin.resolveId(source);

    assert.equal(plugin.enforce, "pre");
    assert.equal(
      await resolveId("@local/main/client"),
      path.join(tempRoot, "packages", "main", "custom", "main-client.js")
    );
    assert.equal(
      await resolveId("@local/main/shared"),
      path.join(tempRoot, "packages", "main", "custom", "main-shared.js")
    );
    assert.equal(
      await resolveId("@local/feature/client"),
      path.join(tempRoot, "packages", "feature", "browser", "feature-client.js")
    );
    assert.equal(
      await resolveId("@local/feature/shared"),
      path.join(tempRoot, "packages", "feature", "browser", "feature-shared.js")
    );
    assert.equal(
      await resolveId("@example/local-utility"),
      path.join(tempRoot, "packages", "utility", "browser", "utility.js")
    );
    assert.equal(
      await resolveId("@example/local-utility/shared"),
      path.join(tempRoot, "packages", "utility", "browser", "utility-shared.js")
    );
    assert.equal(await resolveId("@example/published/client"), null);

    // A scan entry the app's resolver cannot find stops the dev server, naming it.
    const unresolvedPlugin = createJskitClientBootstrapPlugin();
    await unresolvedPlugin.config({}, { command: "serve", mode: "development" });
    await assert.rejects(
      unresolvedPlugin.configResolved({
        optimizeDeps: {},
        environments: { client: { optimizeDeps: { entries: ["index.html"] } } },
        build: { rolldownOptions: {} },
        createResolver: () => async (source) => (source === "@local/feature/client" ? undefined : viteResolvedIds.get(source))
      }),
      { message: "Cannot resolve JSKIT client dependency scan entry @local/feature/client." }
    );
  } finally {
    process.chdir(previousCwd);
  }
});

test("createJskitClientBootstrapPlugin config excludes installed client package specifiers from optimizeDeps", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-config-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();

  try {
    await declareInstalledPackages(tempRoot, { "@example/has-client": {} });

    const packageRoot = path.join(tempRoot, "node_modules", "@example", "has-client");
    await mkdir(packageRoot, { recursive: true });
    await writeJson(path.join(packageRoot, "package.json"), {
      name: "@example/has-client",
      version: "1.0.0",
      jskit: { kind: "runtime" },
      exports: {
        "./client": "./src/client/index.js"
      }
    });

    process.chdir(tempRoot);
    const plugin = createJskitClientBootstrapPlugin();
    const result = await plugin.config({
      optimizeDeps: {
        include: ["a"],
        exclude: ["already/excluded"]
      }
    });

    assert.equal(Array.isArray(result?.optimizeDeps?.exclude), true);
    assert.deepEqual(result.optimizeDeps.exclude, ["already/excluded"]);
    assert.deepEqual(result.optimizeDeps.include, [
      "@example/has-client/client",
      "@jskit-ai/kernel/client/moduleBootstrap",
      "a"
    ]);
    assert.deepEqual(result.resolve.dedupe, ["@tanstack/vue-query", "pinia", "vue", "vue-router", "vuetify"]);
  } finally {
    process.chdir(previousCwd);
  }
});

test("createJskitClientBootstrapPlugin config lets packageMetadata excludes override automatic client includes", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-config-packageMetadata-exclude-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();

  try {
    await declareInstalledPackages(tempRoot, { "@example/app-bound-client": {} });

    const packageRoot = path.join(tempRoot, "node_modules", "@example", "app-bound-client");
    await mkdir(packageRoot, { recursive: true });
    await writeJson(path.join(packageRoot, "package.json"), {
      name: "@example/app-bound-client",
      version: "1.0.0",
      exports: {
        "./client": "./src/client/index.js"
      }
    });
    await writePackageMetadata(packageRoot, {
      packageId: "@example/app-bound-client",
      version: "1.0.0",
      metadata: {
        client: {
          optimizeDeps: {
            include: ["safe-helper"],
            exclude: ["@example/app-bound-client/client"]
          }
        }
      }
    });

    process.chdir(tempRoot);
    const plugin = createJskitClientBootstrapPlugin();
    const result = await plugin.config({
      optimizeDeps: {
        include: ["@example/app-bound-client/client", "user-helper"],
        exclude: ["user-excluded"]
      }
    });

    assert.deepEqual(result.optimizeDeps.exclude, ["@example/app-bound-client/client", "user-excluded"]);
    assert.deepEqual(result.optimizeDeps.include, [
      "@jskit-ai/kernel/client/moduleBootstrap",
      "safe-helper",
      "user-helper"
    ]);
  } finally {
    process.chdir(previousCwd);
  }
});

test("createJskitClientBootstrapPlugin config prebundles a provider subpath only with its package's client entry", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-config-provider-subpaths-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();
  const exports = { "./client": "./src/client/index.js", "./client/providers/Provider": "./src/client/providers/Provider.js" };

  try {
    await declareInstalledPackages(tempRoot, { "@example/bundled": { exports }, "@example/source": { exports } });
    for (const [packageId, optimizeDeps] of [["@example/bundled", {}], ["@example/source", { exclude: ["@example/source/client"] }]]) {
      const packageRoot = path.join(tempRoot, "node_modules", ...packageId.split("/"));
      await writePackageMetadata(packageRoot, {
        packageId,
        version: "1.0.0",
        runtime: { client: { providers: [{ entrypoint: "src/client/providers/Provider.js", export: "ExampleProvider" }] } },
        metadata: { client: { optimizeDeps } }
      });
      await mkdir(path.join(packageRoot, "src", "client"), { recursive: true });
      await writeFile(path.join(packageRoot, "src", "client", "index.js"), 'export { ExampleProvider } from "./providers/Provider.js";\n', "utf8");
    }

    process.chdir(tempRoot);
    const result = await createJskitClientBootstrapPlugin().config({});

    assert.deepEqual(result.optimizeDeps.exclude, ["@example/source/client", "@example/source/client/providers/Provider"]);
    assert.deepEqual(result.optimizeDeps.include, [
      "@example/bundled/client",
      "@example/bundled/client/providers/Provider",
      "@jskit-ai/kernel/client/moduleBootstrap"
    ]);
  } finally {
    process.chdir(previousCwd);
  }
});

test("createJskitClientBootstrapPlugin config keeps local packages as scannable source", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-config-local-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();

  try {
    await declareInstalledPackages(tempRoot, {
      "@example/local-client": { packagePath: "packages/local-client" },
      "@example/remote-client": {}
    });

    const localPackageRoot = path.join(tempRoot, "packages", "local-client");
    await mkdir(localPackageRoot, { recursive: true });
    await writeJson(path.join(localPackageRoot, "package.json"), {
      name: "@example/local-client",
      version: "1.0.0",
      exports: {
        "./client": "./src/client/index.js"
      }
    });
    await writePackageMetadata(localPackageRoot, {
      packageId: "@example/local-client",
      version: "1.0.0",
      metadata: {
        client: {
          optimizeDeps: {
            include: ["mime-match"]
          }
        }
      }
    });

    const remotePackageRoot = path.join(tempRoot, "node_modules", "@example", "remote-client");
    await mkdir(remotePackageRoot, { recursive: true });
    await writeJson(path.join(remotePackageRoot, "package.json"), {
      name: "@example/remote-client",
      version: "1.0.0",
      jskit: { kind: "runtime" },
      exports: {
        "./client": "./src/client/index.js"
      }
    });

    process.chdir(tempRoot);
    const plugin = createJskitClientBootstrapPlugin();
    const result = await plugin.config({
      resolve: {
        preserveSymlinks: true
      }
    });

    assert.deepEqual(result.optimizeDeps.exclude, []);
    assert.deepEqual(result.optimizeDeps.include, [
      "@example/remote-client/client",
      "@jskit-ai/kernel/client/moduleBootstrap",
      "mime-match"
    ]);
    assert.equal(result.resolve.preserveSymlinks, false);
    assert.deepEqual(result.resolve.dedupe, ["@tanstack/vue-query", "pinia", "vue", "vue-router", "vuetify"]);
  } finally {
    process.chdir(previousCwd);
  }
});

test("createJskitClientBootstrapPlugin config preserves user resolve fields and merges dedupe", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-config-resolve-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();

  try {
    await writeJson(path.join(tempRoot, "package.json"), {
      name: "fixture-app",
      private: true,
      type: "module"
    });

    process.chdir(tempRoot);
    const plugin = createJskitClientBootstrapPlugin();
    const result = await plugin.config({
      resolve: {
        alias: {
          "@": "/tmp/app/src"
        },
        dedupe: ["vue", "custom-lib"]
      }
    });

    assert.deepEqual(result.resolve.alias, {
      "@": "/tmp/app/src"
    });
    assert.deepEqual(result.resolve.dedupe, ["@tanstack/vue-query", "custom-lib", "pinia", "vue", "vue-router", "vuetify"]);
  } finally {
    process.chdir(previousCwd);
  }
});

test("createJskitClientBootstrapPlugin config uses real paths for @local scoped packages", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-local-scope-config-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();

  try {
    await writeJson(path.join(tempRoot, "package.json"), {
      name: "fixture-app",
      dependencies: {
        "@local/main": "file:packages/main",
        "@local/feature": "file:packages/feature",
        "@example/remote-client": "^1.0.0"
      }
    });
    await declareInstalledPackages(tempRoot, {
      "@local/main": { packagePath: "packages/main" },
      "@local/feature": { packagePath: "packages/feature" },
      "@example/remote-client": {}
    });

    const remotePackageRoot = path.join(tempRoot, "node_modules", "@example", "remote-client");
    await mkdir(remotePackageRoot, { recursive: true });
    await writeJson(path.join(remotePackageRoot, "package.json"), {
      name: "@example/remote-client",
      version: "1.0.0",
      jskit: { kind: "runtime" },
      exports: {
        "./client": "./src/client/index.js"
      }
    });

    process.chdir(tempRoot);
    const plugin = createJskitClientBootstrapPlugin();
    const result = await plugin.config({});

    assert.deepEqual(result.optimizeDeps.exclude, []);
    assert.deepEqual(result.optimizeDeps.include, [
      "@example/remote-client/client",
      "@jskit-ai/kernel/client/moduleBootstrap"
    ]);
    assert.equal(result.resolve.preserveSymlinks, false);
  } finally {
    process.chdir(previousCwd);
  }
});

test("createJskitClientBootstrapPlugin rejects a later preserveSymlinks override for local packages", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-client-bootstrap-local-symlink-config-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const previousCwd = process.cwd();

  try {
    await declareInstalledPackages(tempRoot, {
      "@local/main": { packagePath: "packages/main" }
    });

    process.chdir(tempRoot);
    const plugin = createJskitClientBootstrapPlugin();
    const result = await plugin.config({});

    assert.equal(result.resolve.preserveSymlinks, false);
    await assert.rejects(
      () => plugin.configResolved({
        resolve: {
          preserveSymlinks: true
        }
      }),
      /mutable local packages require Vite real-path resolution/u
    );
  } finally {
    process.chdir(previousCwd);
  }
});

test("the generated module registers every installed package's English catalog", () => {
  const installedPackages = [
    { packageId: "@z/server-only", packageJson: { exports: { "./locales/en.json": "./locales/en.json" } } },
    { packageId: "@a/web", packageJson: { exports: { "./client": "./src/client/index.js", "./locales/en.json": "./locales/en.json" } } },
    { packageId: "@m/no-texts", packageJson: { exports: { "./client": "./src/client/index.js" } } }
  ];
  const localePackageIds = resolveLocalePackageIds(installedPackages);
  assert.deepEqual(localePackageIds, ["@a/web", "@z/server-only"]);

  const source = createVirtualModuleSource([], localePackageIds);
  assert.match(source, /import localeCatalog0 from "@a\/web\/locales\/en\.json" with \{ type: "json" \};/);
  assert.match(source, /import localeCatalog1 from "@z\/server-only\/locales\/en\.json" with \{ type: "json" \};/);
  assert.match(source, /import \{ registerJskitMessages \} from "@jskit-ai\/kernel\/client\/i18n";/);
  assert.match(source, /\[localeCatalog0, localeCatalog1\]\.forEach\(registerJskitMessages\);/);
  assert.doesNotMatch(createVirtualModuleSource([], []), /registerJskitMessages/);
});
