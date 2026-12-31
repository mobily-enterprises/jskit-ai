import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createServer } from "vite";
import { isCliEntrypoint, parseArgs, usage } from "../scripts/jskit.mjs";
import {
  CHECK_SCRIPT,
  UPDATE_SCRIPT,
  checkProject,
  checkInstalledGraph,
  collectLockInstallations,
  appManifests,
  discoverProjectManifests,
  planProjectUpdate,
  updateProject
} from "../scripts/project-packages.mjs";

const CATALOG = Object.freeze({
  schemaVersion: 3,
  release: {
    packages: {
      "@jskit-ai/assistant-runtime": "0.1.7",
      "@jskit-ai/jskit-catalog": "0.1.9",
      "@jskit-ai/shell-web": "0.1.4"
    },
    singletonPackages: [
      "@jskit-ai/assistant-runtime",
      "@jskit-ai/shell-web"
    ]
  }
});
const execFileAsync = promisify(execFile);

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, json(value), "utf8");
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function writeStaleInstalledProject(projectRoot) {
  await writeJson(path.join(projectRoot, "package.json"), {
    name: "example-app",
    private: true,
    workspaces: ["apps/*"],
    dependencies: {
      "@jskit-ai/shell-web": "0.1.2",
      vue: "^3.5.0"
    }
  });
  await writeJson(path.join(projectRoot, "apps/admin/package.json"), {
    name: "admin",
    private: true,
    devDependencies: {
      "@jskit-ai/assistant-runtime": "0.1.3"
    }
  });
  await writeJson(path.join(projectRoot, "package-lock.json"), {
    name: "example-app",
    lockfileVersion: 3,
    packages: {
      "": {
        name: "example-app",
        dependencies: {
          "@jskit-ai/shell-web": "0.1.2",
          vue: "^3.5.0"
        }
      },
      "apps/admin": {
        name: "admin",
        devDependencies: {
          "@jskit-ai/assistant-runtime": "0.1.3"
        }
      },
      "node_modules/@jskit-ai/assistant-runtime": { version: "0.1.3" },
      "node_modules/@jskit-ai/shell-web": { version: "0.1.2" },
      // A dependency the old version nests because it pins another version than the app resolves.
      "node_modules/@jskit-ai/shell-web/node_modules/@vue/compiler-sfc": { version: "3.4.0" },
      "node_modules/vue": { version: "3.5.0" }
    }
  });
  await mkdir(path.join(projectRoot, "node_modules/stale-peer"), { recursive: true });
  await writeFile(path.join(projectRoot, "node_modules/stale-peer/marker"), "old\n", "utf8");
}

async function withFakeNpm(projectRoot, source, run) {
  const binRoot = path.join(projectRoot, ".fake-bin");
  const executablePath = path.join(binRoot, "npm");
  await mkdir(binRoot, { recursive: true });
  await writeFile(executablePath, source, "utf8");
  await chmod(executablePath, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binRoot}${path.delimiter}${previousPath}`;
  try {
    await run();
  } finally {
    process.env.PATH = previousPath;
  }
}

test("bundled catalog publishes the coordinated release and singleton contract", async () => {
  const [catalog, packageJson, kernelPackageJson] = await Promise.all([
    readJson(new URL("../catalog/packages.json", import.meta.url)),
    readJson(new URL("../package.json", import.meta.url)),
    readJson(new URL("../../../packages/kernel/package.json", import.meta.url))
  ]);

  assert.equal(catalog.schemaVersion, 3);
  assert.equal(catalog.release.packages[packageJson.name], packageJson.version);
  assert.equal(
    catalog.release.packages[kernelPackageJson.name],
    kernelPackageJson.version
  );
  assert.ok(catalog.release.singletonPackages.includes("@jskit-ai/kernel"));
  assert.ok(catalog.release.singletonPackages.includes("@jskit-ai/assistant-runtime"));
});

async function withProject(run) {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-project-packages-"));
  try {
    await run(projectRoot);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
}

test("project discovery follows root npm workspaces, including recursive patterns", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app",
      private: true,
      workspaces: ["apps/*", "packages/**"]
    });
    await writeJson(path.join(projectRoot, "apps/admin/package.json"), { name: "admin" });
    await writeJson(path.join(projectRoot, "packages/features/reports/package.json"), { name: "reports" });
    await writeJson(path.join(projectRoot, "examples/ignored/package.json"), { name: "ignored" });

    const manifests = await discoverProjectManifests(projectRoot);

    assert.deepEqual(
      manifests.map((entry) => path.relative(projectRoot, entry.absolutePath).split(path.sep).join("/")),
      [
        "package.json",
        "apps/admin/package.json",
        "packages/features/reports/package.json"
      ]
    );
  });
});

test("project updates align root and workspace declarations without changing non-JSKIT dependencies", async () => {
  await withProject(async (projectRoot) => {
    const rootManifestPath = path.join(projectRoot, "package.json");
    const workspaceManifestPath = path.join(projectRoot, "apps/admin/package.json");
    await writeJson(rootManifestPath, {
      name: "example-app",
      private: true,
      workspaces: ["apps/*"],
      scripts: { verify: "npm test" },
      dependencies: {
        "@jskit-ai/shell-web": "0.1.2",
        vue: "^3.5.0"
      }
    });
    await writeJson(workspaceManifestPath, {
      name: "admin",
      private: true,
      devDependencies: {
        "@jskit-ai/assistant-runtime": "0.1.3",
        vite: "^7.0.0"
      }
    });

    let installCalls = 0;
    const result = await updateProject({
      projectRoot,
      catalog: CATALOG,
      async installProject(installRoot) {
        installCalls += 1;
        assert.equal(installRoot, projectRoot);
        assert.equal((await readJson(rootManifestPath)).dependencies["@jskit-ai/shell-web"], "0.1.4");
        assert.equal(
          (await readJson(workspaceManifestPath)).devDependencies["@jskit-ai/assistant-runtime"],
          "0.1.7"
        );
        await writeJson(path.join(projectRoot, "package-lock.json"), {
          name: "example-app",
          lockfileVersion: 3,
          packages: {
            "": { name: "example-app" },
            "apps/admin": { name: "admin" },
            "node_modules/@jskit-ai/assistant-runtime": { version: "0.1.7" },
            "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" },
            "node_modules/@jskit-ai/shell-web": { version: "0.1.4" }
          }
        });
        return { async commit() {}, async rollback() {} };
      }
    });

    assert.equal(installCalls, 1);
    assert.deepEqual(result.changedFiles, ["package.json", "apps/admin/package.json"]);
    const rootManifest = await readJson(rootManifestPath);
    const workspaceManifest = await readJson(workspaceManifestPath);
    assert.equal(rootManifest.dependencies["@jskit-ai/shell-web"], "0.1.4");
    assert.equal(rootManifest.dependencies.vue, "^3.5.0");
    assert.equal(rootManifest.devDependencies["@jskit-ai/jskit-catalog"], "0.1.9");
    assert.equal(rootManifest.scripts["jskit:update"], UPDATE_SCRIPT);
    assert.equal(rootManifest.scripts["jskit:check"], CHECK_SCRIPT);
    assert.equal(rootManifest.scripts.verify, "npm test");
    assert.equal(workspaceManifest.devDependencies["@jskit-ai/assistant-runtime"], "0.1.7");
    assert.equal(workspaceManifest.devDependencies.vite, "^7.0.0");
    assert.equal((await checkProject({ projectRoot, catalog: CATALOG })).ok, true);
  });
});

test("project updates approve material-web's install script in the root's allowScripts, wherever the app declares it, and keep a denial", async () => {
  const catalog = {
    ...CATALOG,
    release: { ...CATALOG.release, packages: { ...CATALOG.release.packages, "@jskit-ai/material-web": "0.1.6" } }
  };
  await withProject(async (projectRoot) => {
    const rootManifestPath = path.join(projectRoot, "package.json");
    await writeJson(rootManifestPath, {
      name: "example-app",
      private: true,
      workspaces: ["apps/*"],
      allowScripts: { fsevents: true },
      dependencies: { "@jskit-ai/shell-web": "0.1.4" }
    });
    await writeJson(path.join(projectRoot, "apps/admin/package.json"), {
      name: "admin",
      dependencies: { "@jskit-ai/material-web": "0.1.5" }
    });

    await updateProject({ projectRoot, catalog, install: false });
    assert.deepEqual((await readJson(rootManifestPath)).allowScripts, { fsevents: true, "@jskit-ai/material-web": true });
    assert.deepEqual((await updateProject({ projectRoot, catalog, install: false })).changedFiles, []);

    await writeJson(rootManifestPath, { ...(await readJson(rootManifestPath)), allowScripts: { "@jskit-ai/material-web@0.1.6": false } });
    assert.deepEqual((await updateProject({ projectRoot, catalog, install: false })).changedFiles, []);
    assert.deepEqual((await readJson(rootManifestPath)).allowScripts, { "@jskit-ai/material-web@0.1.6": false });
  });
  await withProject(async (projectRoot) => {
    const rootManifestPath = path.join(projectRoot, "package.json");
    await writeJson(rootManifestPath, { name: "example-app", dependencies: { "@jskit-ai/shell-web": "0.1.2" } });
    await updateProject({ projectRoot, catalog, install: false });
    assert.equal((await readJson(rootManifestPath)).allowScripts, undefined);
  });
});

test("a project update lists the package migrations its install added, which the app must run before it serves requests", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app",
      private: true,
      dependencies: { "@jskit-ai/assistant-runtime": "0.1.3" }
    });
    const installed = path.join(projectRoot, "node_modules", "@jskit-ai", "assistant-runtime");
    const writeInstalled = async (version, migrations) => {
      await writeJson(path.join(installed, "package.json"), {
        name: "@jskit-ai/assistant-runtime",
        version,
        jskit: { migrations: { directories: ["migrations"] } }
      });
      for (const file of migrations) {
        await mkdir(path.dirname(path.join(installed, file)), { recursive: true });
        await writeFile(path.join(installed, file), "module.exports = {};\n", "utf8");
      }
    };
    await writeInstalled("0.1.3", ["migrations/assistant_initial.cjs"]);
    // A package without migrations, and a folder that is no package, add none.
    await writeJson(path.join(projectRoot, "node_modules", "@jskit-ai", "jskit-catalog", "package.json"), {
      name: "@jskit-ai/jskit-catalog",
      version: "0.1.9"
    });
    await mkdir(path.join(projectRoot, "node_modules", "@jskit-ai", ".cache"), { recursive: true });

    const result = await updateProject({
      projectRoot,
      catalog: CATALOG,
      async installProject() {
        await writeInstalled("0.1.7", ["migrations/assistant_settings.cjs", "migrations/constraints/assistant_keys.cjs"]);
        await writeJson(path.join(projectRoot, "package-lock.json"), {
          name: "example-app",
          lockfileVersion: 3,
          packages: {
            "": { name: "example-app" },
            "node_modules/@jskit-ai/assistant-runtime": { version: "0.1.7" },
            "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" }
          }
        });
        return { async commit() {}, async rollback() {} };
      }
    });

    assert.deepEqual(result.addedMigrations, [
      "@jskit-ai/assistant-runtime: migrations/assistant_settings.cjs",
      "@jskit-ai/assistant-runtime: migrations/constraints/assistant_keys.cjs"
    ]);
    // Without an install nothing new is installed, so nothing is listed.
    const again = await updateProject({ projectRoot, catalog: CATALOG, install: false });
    assert.deepEqual(again.addedMigrations, []);
  });
});

test("an update without a previous install counts as new only the migrations of packages its previous lock lacked", async () => {
  // A fresh checkout or worktree: package-lock.json records the packages, node_modules was never installed.
  const catalog = {
    ...CATALOG,
    release: {
      ...CATALOG.release,
      packages: { ...CATALOG.release.packages, "@jskit-ai/workspaces-core": "0.1.2" }
    }
  };
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app",
      private: true,
      dependencies: {
        "@jskit-ai/assistant-runtime": "0.1.3",
        "@jskit-ai/shell-web": "0.1.4",
        "@jskit-ai/workspaces-core": "0.1.2"
      }
    });
    await writeJson(path.join(projectRoot, "package-lock.json"), {
      name: "example-app",
      lockfileVersion: 3,
      packages: {
        "": { name: "example-app" },
        "node_modules/@jskit-ai/assistant-runtime": { version: "0.1.3" },
        "node_modules/@jskit-ai/shell-web": { version: "0.1.4" }
      }
    });
    const writeInstalled = async (name, version, migrations) => {
      const installed = path.join(projectRoot, "node_modules", "@jskit-ai", name);
      await writeJson(path.join(installed, "package.json"), {
        name: `@jskit-ai/${name}`,
        version,
        jskit: { migrations: { directories: ["migrations"] } }
      });
      for (const file of migrations) {
        await mkdir(path.dirname(path.join(installed, file)), { recursive: true });
        await writeFile(path.join(installed, file), "module.exports = {};\n", "utf8");
      }
    };

    const result = await updateProject({
      projectRoot,
      catalog,
      async installProject() {
        // A new version whose earlier files are not on disk, the same version, and a package the app never had.
        await writeInstalled("assistant-runtime", "0.1.7", ["migrations/assistant_initial.cjs"]);
        await writeInstalled("shell-web", "0.1.4", ["migrations/shell_initial.cjs"]);
        await writeInstalled("workspaces-core", "0.1.2", ["migrations/workspaces_initial.cjs"]);
        await writeJson(path.join(projectRoot, "package-lock.json"), {
          name: "example-app",
          lockfileVersion: 3,
          packages: {
            "": { name: "example-app" },
            "node_modules/@jskit-ai/assistant-runtime": { version: "0.1.7" },
            "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" },
            "node_modules/@jskit-ai/shell-web": { version: "0.1.4" },
            "node_modules/@jskit-ai/workspaces-core": { version: "0.1.2" }
          }
        });
        return { async commit() {}, async rollback() {} };
      }
    });

    assert.deepEqual(result.addedMigrations, ["@jskit-ai/workspaces-core: migrations/workspaces_initial.cjs"]);
    // Its previous version's files were never installed here, so whether it adds one is not known, and not counted.
    assert.deepEqual(result.uncomparedPackages, [
      { packageId: "@jskit-ai/assistant-runtime", previousVersion: "0.1.3", version: "0.1.7" }
    ]);
  });
});

test("default project update isolates a stale installed cohort before npm resolves the new graph", async () => {
  await withProject(async (projectRoot) => {
    await writeStaleInstalledProject(projectRoot);
    const fakeNpm = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const root = process.cwd();
fs.appendFileSync(path.join(root, "npm-invocations.jsonl"), JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] !== "install") process.exit(90);
if (fs.existsSync(path.join(root, "node_modules/stale-peer"))) process.exit(91);
const preparedLock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
if (Object.keys(preparedLock.packages).some((entry) => entry.includes("node_modules/@jskit-ai/"))) process.exit(92);
if (preparedLock.packages["node_modules/vue"]?.version !== "3.5.0") process.exit(93);
if (preparedLock.packages[""]?.dependencies?.["@jskit-ai/shell-web"] !== "0.1.4") process.exit(94);
if (preparedLock.packages["apps/admin"]?.devDependencies?.["@jskit-ai/assistant-runtime"] !== "0.1.7") process.exit(95);
const rootPackage = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const workspacePackage = JSON.parse(fs.readFileSync(path.join(root, "apps/admin/package.json"), "utf8"));
fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({
  name: "example-app",
  lockfileVersion: 3,
  packages: {
    "": {
      name: "example-app",
      dependencies: rootPackage.dependencies,
      devDependencies: rootPackage.devDependencies
    },
    "apps/admin": {
      name: "admin",
      devDependencies: workspacePackage.devDependencies
    },
    "node_modules/@jskit-ai/assistant-runtime": { version: "0.1.7" },
    "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" },
    "node_modules/@jskit-ai/shell-web": { version: "0.1.4" },
    "node_modules/vue": { version: "3.5.0" }
  }
}, null, 2) + "\\n");
fs.mkdirSync(path.join(root, "node_modules/current-cohort"), { recursive: true });
fs.writeFileSync(path.join(root, "node_modules/current-cohort/marker"), "new\\n");
`;

    await withFakeNpm(projectRoot, fakeNpm, async () => {
      await updateProject({ projectRoot, catalog: CATALOG });
    });

    assert.deepEqual(
      (await readFile(path.join(projectRoot, "npm-invocations.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((entry) => JSON.parse(entry)),
      [["install"]]
    );
    assert.equal(
      await readFile(path.join(projectRoot, "node_modules/current-cohort/marker"), "utf8"),
      "new\n"
    );
    await assert.rejects(access(path.join(projectRoot, "node_modules/stale-peer/marker")), {
      code: "ENOENT"
    });
    assert.deepEqual(
      (await readdir(projectRoot)).filter((entry) => entry.startsWith(".jskit-update-")),
      []
    );
  });
});

test("failed project update restores manifests, lockfile, and the previous installed cohort", async () => {
  await withProject(async (projectRoot) => {
    await writeStaleInstalledProject(projectRoot);
    const trackedPaths = [
      path.join(projectRoot, "package.json"),
      path.join(projectRoot, "apps/admin/package.json"),
      path.join(projectRoot, "package-lock.json")
    ];
    const before = await Promise.all(trackedPaths.map((filePath) => readFile(filePath, "utf8")));
    const fakeNpm = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const root = process.cwd();
if (fs.existsSync(path.join(root, "node_modules/stale-peer"))) process.exit(91);
fs.writeFileSync(path.join(root, "package-lock.json"), "{\\"partial\\":true}\\n");
fs.mkdirSync(path.join(root, "node_modules/partial-cohort"), { recursive: true });
fs.writeFileSync(path.join(root, "node_modules/partial-cohort/marker"), "partial\\n");
process.exit(17);
`;

    await withFakeNpm(projectRoot, fakeNpm, async () => {
      await assert.rejects(
        updateProject({ projectRoot, catalog: CATALOG }),
        /npm install failed \(code=17, signal=none\)/u
      );
    });

    assert.deepEqual(
      await Promise.all(trackedPaths.map((filePath) => readFile(filePath, "utf8"))),
      before
    );
    assert.equal(
      await readFile(path.join(projectRoot, "node_modules/stale-peer/marker"), "utf8"),
      "old\n"
    );
    await assert.rejects(access(path.join(projectRoot, "node_modules/partial-cohort/marker")), {
      code: "ENOENT"
    });
    assert.deepEqual(
      (await readdir(projectRoot)).filter((entry) => entry.startsWith(".jskit-update-")),
      []
    );
  });
});

// 1.2 s on a 2-CPU test machine (26 Dec 2026), within jskit test's 10 s test timeout.
test("dependency replacement stays excluded from a running Vite watcher", async (t) => {
  await withProject(async (projectRoot) => {
    await writeStaleInstalledProject(projectRoot);
    const server = await createServer({
      root: projectRoot,
      configFile: false,
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, ws: false }
    });
    try {
      await t.waitFor(() => server.watcher.getWatched()[projectRoot]?.includes("package.json"));
      const backupDirectories = new Set();
      const dependencyEvents = [];
      server.watcher.on("all", (event, filePath) => {
        const relativePath = path.relative(projectRoot, filePath).split(path.sep).join("/");
        if (event === "addDir" && relativePath.startsWith(".jskit-")) {
          backupDirectories.add(relativePath);
        }
        if (relativePath.includes("/stale-peer/")) {
          dependencyEvents.push({ event, relativePath });
        }
      });
      const fakeNpm = `#!/usr/bin/env node
// jskit-test: fixed-wait - the window in which the running watcher would report the backed-up dependencies if it watched them; the test proves it reports none
setTimeout(() => process.exit(17), 1000);
`;
      await withFakeNpm(projectRoot, fakeNpm, async () => {
        await assert.rejects(
          updateProject({ projectRoot, catalog: CATALOG }),
          /npm install failed \(code=17, signal=none\)/u
        );
      });

      assert.ok(backupDirectories.size > 0, "Vite observed the temporary backup directory");
      assert.deepEqual(dependencyEvents, [], "Vite must not watch the backed-up dependencies");
      assert.equal(
        await readFile(path.join(projectRoot, "node_modules/stale-peer/marker"), "utf8"),
        "old\n"
      );
    } finally {
      await server.close();
    }
  });
});

// The restore fails because the backup's folder is made read-only (0o500): root writes through that mode and Windows
// has none, so there the restore succeeds and the test is skipped. CI's verify job runs it, on Linux as a user.
test("failed dependency restoration retains and identifies the recovery backup", {
  skip: process.platform === "win32" ? "Windows has no read-only folder mode to make the restore fail; CI's verify job (Linux, not root) runs it"
    : process.getuid() === 0 ? "root writes through the read-only folder that makes the restore fail; CI's verify job (Linux, not root) runs it"
      : false
}, async (t) => {
  for (const installExitCode of [17, 0]) {
    await t.test(installExitCode ? "failed install" : "failed graph validation", async () => {
      await withProject(async (projectRoot) => {
        await writeStaleInstalledProject(projectRoot);
        const fakeNpm = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const root = process.cwd();
const backupRoot = path.join(root, fs.readdirSync(root).find((entry) => entry.startsWith(".jskit-update-")));
fs.writeFileSync(path.join(root, "backup-path.json"), JSON.stringify(backupRoot));
fs.chmodSync(backupRoot, 0o500);
process.exit(${installExitCode});
`;
        let updateError;
        try {
          await withFakeNpm(projectRoot, fakeNpm, async () => {
            await assert.rejects(updateProject({ projectRoot, catalog: CATALOG }), (error) => {
              updateError = error;
              return error instanceof AggregateError;
            });
          });
          const backupRoot = await readJson(path.join(projectRoot, "backup-path.json"));
          assert.ok(updateError.message.includes(path.join(backupRoot, "node_modules")));
          assert.equal(
            updateError.errors[1].message,
            `Could not restore node_modules; backup retained at ${path.join(backupRoot, "node_modules")}.`
          );
          assert.equal(updateError.errors[1].cause.code, "EACCES");
          assert.equal(
            await readFile(path.join(backupRoot, "node_modules/stale-peer/marker"), "utf8"),
            "old\n"
          );
          assert.equal(
            (await readJson(path.join(projectRoot, "package.json"))).dependencies["@jskit-ai/shell-web"],
            "0.1.2"
          );
        } finally {
          for (const entry of await readdir(projectRoot)) {
            if (entry.startsWith(".jskit-update-")) {
              await chmod(path.join(projectRoot, entry), 0o700);
            }
          }
        }
      });
    });
  }
});

test("project checks report stale declarations, mixed cohorts, and nested singleton stacks", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app",
      private: true,
      workspaces: ["apps/*"],
      dependencies: {
        "@jskit-ai/assistant-runtime": "0.1.6",
        "@jskit-ai/shell-web": "0.1.4"
      }
    });
    await writeJson(path.join(projectRoot, "apps/admin/package.json"), {
      name: "admin",
      private: true,
      dependencies: { "@jskit-ai/shell-web": "0.1.4" }
    });
    await writeJson(path.join(projectRoot, "package-lock.json"), {
      lockfileVersion: 3,
      packages: {
        "": { name: "example-app" },
        "node_modules/@jskit-ai/assistant-runtime": { version: "0.1.5" },
        "node_modules/@jskit-ai/shell-web": { version: "0.1.4" },
        "node_modules/@jskit-ai/assistant-runtime/node_modules/@jskit-ai/shell-web": {
          version: "0.1.3"
        }
      }
    });

    const result = await checkProject({ projectRoot, catalog: CATALOG });

    assert.equal(result.ok, false);
    assert.match(result.issues.join("\n"), /assistant-runtime.*0\.1\.6.*expected 0\.1\.7/u);
    assert.match(result.issues.join("\n"), /assistant-runtime@0\.1\.5.*expected 0\.1\.7/u);
    assert.match(result.issues.join("\n"), /shell-web@0\.1\.3.*expected 0\.1\.4/u);
    assert.match(result.issues.join("\n"), /shell-web resolves multiple release versions: 0\.1\.3, 0\.1\.4/u);
    assert.match(result.issues.join("\n"), /shell-web is a singleton client runtime.*2 private install paths/u);
  });
});

// resource-runtime requires json-rest-api exactly; crud-core needs the same copy through its resource-runtime peer.
const SINGLE_COPY_CATALOG = Object.freeze({
  schemaVersion: 3,
  release: {
    packages: {
      ...CATALOG.release.packages,
      "@jskit-ai/crud-core": "0.1.6",
      "@jskit-ai/resource-runtime": "0.1.5"
    },
    singletonPackages: CATALOG.release.singletonPackages
  },
  packages: [
    { packageId: "@jskit-ai/crud-core", packageJson: { peerDependencies: { "@jskit-ai/resource-runtime": "0.1.5" } } },
    { packageId: "@jskit-ai/resource-runtime", packageJson: { dependencies: { "json-rest-api": "3.3.5" } } },
    { packageId: "@jskit-ai/shell-web", packageJson: { dependencies: { vue: "^3.5.0" } } }
  ]
});

test("an app's direct json-rest-api pin must be the version JSKIT's packages require, and the update moves it", async () => {
  await withProject(async (projectRoot) => {
    const manifestPath = path.join(projectRoot, "package.json");
    await writeJson(manifestPath, {
      name: "example-app",
      private: true,
      dependencies: { "@jskit-ai/crud-core": "0.1.6", "json-rest-api": "3.1.9" },
      devDependencies: { "@jskit-ai/jskit-catalog": "0.1.9" }
    });
    await writeJson(path.join(projectRoot, "package-lock.json"), {
      lockfileVersion: 3,
      packages: {
        "": { name: "example-app" },
        "node_modules/@jskit-ai/crud-core": { version: "0.1.6" },
        "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" },
        "node_modules/@jskit-ai/resource-runtime": { version: "0.1.5" },
        "node_modules/@jskit-ai/resource-runtime/node_modules/json-rest-api": { version: "3.3.5" },
        "node_modules/json-rest-api": { version: "3.1.9" }
      }
    });

    const issues = (await checkProject({ projectRoot, catalog: SINGLE_COPY_CATALOG })).issues.join("\n");
    assert.match(issues, /package\.json#dependencies\.json-rest-api is 3\.1\.9; .*Pin json-rest-api to 3\.3\.5 /u);
    assert.match(issues, /json-rest-api is installed 2 times \(3\.3\.5 at node_modules\/@jskit-ai\/resource-runtime\/node_modules\/json-rest-api, 3\.1\.9 at node_modules\/json-rest-api\).*Pin json-rest-api to 3\.3\.5 and run npm install\./u);

    await updateProject({
      projectRoot,
      catalog: SINGLE_COPY_CATALOG,
      async installProject() {
        assert.equal((await readJson(manifestPath)).dependencies["json-rest-api"], "3.3.5");
        await writeJson(path.join(projectRoot, "package-lock.json"), {
          lockfileVersion: 3,
          packages: {
            "": { name: "example-app" },
            "node_modules/@jskit-ai/crud-core": { version: "0.1.6" },
            "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" },
            "node_modules/@jskit-ai/resource-runtime": { version: "0.1.5" },
            "node_modules/json-rest-api": { version: "3.3.5" }
          }
        });
        return { async commit() {}, async rollback() {} };
      }
    });
    assert.equal((await checkProject({ projectRoot, catalog: SINGLE_COPY_CATALOG })).ok, true);
  });
});

test("an app none of whose JSKIT packages needs json-rest-api keeps its own json-rest-api pin", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app",
      private: true,
      dependencies: { "@jskit-ai/shell-web": "0.1.4", "json-rest-api": "3.2.0" },
      devDependencies: { "@jskit-ai/jskit-catalog": "0.1.9" }
    });
    await writeJson(path.join(projectRoot, "package-lock.json"), {
      lockfileVersion: 3,
      packages: {
        "": { name: "example-app" },
        "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" },
        "node_modules/@jskit-ai/shell-web": { version: "0.1.4" },
        "node_modules/json-rest-api": { version: "3.2.0" }
      }
    });

    assert.deepEqual((await checkProject({ projectRoot, catalog: SINGLE_COPY_CATALOG })).issues, []);
  });
});

test("project updates reject unknown JSKIT declarations before changing any manifest", async () => {
  await withProject(async (projectRoot) => {
    const manifestPath = path.join(projectRoot, "package.json");
    await writeJson(manifestPath, {
      name: "example-app",
      private: true,
      dependencies: { "@jskit-ai/not-in-catalog": "0.1.1" }
    });
    const before = await readFile(manifestPath, "utf8");

    await assert.rejects(
      updateProject({ projectRoot, catalog: CATALOG, install: false }),
      /missing from the coordinated catalog.*@jskit-ai\/not-in-catalog/u
    );
    assert.equal(await readFile(manifestPath, "utf8"), before);
  });
});

test("project updates remove a retired JSKIT declaration, and refuse while the application imports the package", async () => {
  await withProject(async (projectRoot) => {
    const manifestPath = path.join(projectRoot, "package.json");
    await writeJson(manifestPath, {
      name: "example-app",
      private: true,
      dependencies: { "@jskit-ai/json-rest-api-core": "0.2.13", "@jskit-ai/shell-web": "0.1.2" }
    });
    const featurePath = path.join(projectRoot, "src/server/notes.js");
    await mkdir(path.dirname(featurePath), { recursive: true });
    await writeFile(featurePath, "import { createJsonRestApiHost } from \"@jskit-ai/json-rest-api-core/server/jsonRestApiHost\";\n");
    // An installed package's own import is not the application's.
    const installedPath = path.join(projectRoot, "node_modules/@jskit-ai/example/index.js");
    await mkdir(path.dirname(installedPath), { recursive: true });
    await writeFile(installedPath, "import \"@jskit-ai/json-rest-api-core\";\n");
    const before = await readFile(manifestPath, "utf8");

    await assert.rejects(
      updateProject({ projectRoot, catalog: CATALOG, install: false }),
      new RegExp("imports retired JSKIT packages:\\n- @jskit-ai/json-rest-api-core \\(in src/server/notes\\.js\\): " +
        "@jskit-ai/resource-runtime replaced it; import from @jskit-ai/resource-runtime/server", "u")
    );
    assert.equal(await readFile(manifestPath, "utf8"), before);

    await writeFile(featurePath, "import { createStandaloneResources } from \"@jskit-ai/resource-runtime/server\";\n");
    const result = await updateProject({ projectRoot, catalog: CATALOG, install: false });
    assert.deepEqual(result.retiredPackages, [{ packageId: "@jskit-ai/json-rest-api-core", replacedBy: "@jskit-ai/resource-runtime" }]);
    assert.deepEqual((await readJson(manifestPath)).dependencies, { "@jskit-ai/shell-web": "0.1.4" });
  });
});

test("project updates reject private JSKIT overrides before changing manifests or installing", async () => {
  await withProject(async (projectRoot) => {
    const manifestPath = path.join(projectRoot, "package.json");
    await writeJson(manifestPath, {
      name: "example-app",
      private: true,
      dependencies: { "@jskit-ai/shell-web": "0.1.3" },
      overrides: { "@jskit-ai/shell-web": "0.1.2" }
    });
    const before = await readFile(manifestPath, "utf8");
    let installCalls = 0;

    await assert.rejects(
      updateProject({
        projectRoot,
        catalog: CATALOG,
        async installProject() {
          installCalls += 1;
          return { async commit() {}, async rollback() {} };
        }
      }),
      /private JSKIT overrides.*package\.json#overrides\.@jskit-ai\/shell-web/u
    );
    assert.equal(installCalls, 0);
    assert.equal(await readFile(manifestPath, "utf8"), before);
  });
});

test("lockfile collection recognizes root and privately nested scoped packages", () => {
  assert.deepEqual(collectLockInstallations({
    lockfileVersion: 3,
    packages: {
      "node_modules/@jskit-ai/shell-web": { version: "0.1.4" },
      "node_modules/@jskit-ai/assistant-runtime/node_modules/@jskit-ai/shell-web": {
        version: "0.1.3"
      },
      "node_modules/vue": { version: "3.5.0" }
    }
  }), [
    {
      packageId: "@jskit-ai/shell-web",
      version: "0.1.4",
      path: "node_modules/@jskit-ai/shell-web"
    },
    {
      packageId: "@jskit-ai/shell-web",
      version: "0.1.3",
      path: "node_modules/@jskit-ai/assistant-runtime/node_modules/@jskit-ai/shell-web"
    }
  ]);
});

test("jskit CLI parses supported update and check options", () => {
  assert.deepEqual(parseArgs(["--help"]), {
    command: "help",
    projectRoot: process.cwd(),
    install: true
  });
  assert.deepEqual(parseArgs(["update", "--root", "/tmp/example", "--no-install"]), {
    command: "update",
    projectRoot: path.resolve("/tmp/example"),
    install: false
  });
  assert.deepEqual(parseArgs(["check", "--root=/tmp/example"]), {
    command: "check",
    projectRoot: path.resolve("/tmp/example"),
    install: true
  });
  assert.throws(() => parseArgs(["check", "--no-install"]), /only valid with jskit update/u);
  assert.throws(() => parseArgs(["upgrade"]), /Usage:/u);
});

test("jskit CLI recognizes the npm bin symlink as its executable entrypoint", async () => {
  await withProject(async (projectRoot) => {
    const executablePath = path.join(projectRoot, "jskit");
    await symlink(new URL("../scripts/jskit.mjs", import.meta.url), executablePath);

    assert.equal(isCliEntrypoint(executablePath), true);
  });
});

test("jskit CLI updates a project through its npm-style executable symlink", async () => {
  await withProject(async (projectRoot) => {
    const executablePath = path.join(projectRoot, "jskit");
    await symlink(new URL("../scripts/jskit.mjs", import.meta.url), executablePath);
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app",
      private: true,
      dependencies: { "@jskit-ai/kernel": "0.0.1" }
    });

    const { stdout } = await execFileAsync(executablePath, [
      "update",
      "--root",
      projectRoot,
      "--no-install"
    ]);
    const catalog = await readJson(new URL("../catalog/packages.json", import.meta.url));
    const manifest = await readJson(path.join(projectRoot, "package.json"));

    assert.equal(manifest.dependencies["@jskit-ai/kernel"], catalog.release.packages["@jskit-ai/kernel"]);
    assert.equal(
      manifest.devDependencies["@jskit-ai/jskit-catalog"],
      catalog.release.packages["@jskit-ai/jskit-catalog"]
    );
    assert.equal(manifest.scripts["jskit:update"], UPDATE_SCRIPT);
    assert.equal(manifest.scripts["jskit:check"], CHECK_SCRIPT);
    assert.match(stdout, /Skipped npm install; run it before jskit check\./u);
    assert.match(stdout, /If it installs new package migrations, run npm run db:migrate before the app serves requests\./u);
    // The update writes the catalog's JSKIT block in AGENTS.md, as jskit agents does, so jskit check finds it current.
    const catalogManifest = await readJson(new URL("../package.json", import.meta.url));
    assert.ok(stdout.endsWith(
      `Wrote the JSKIT block of @jskit-ai/jskit-catalog ${catalogManifest.version} in a new AGENTS.md. Commit AGENTS.md.\n`
    ), stdout);
    const block = await readFile(new URL("../app-guidance/AGENTS.block.md", import.meta.url), "utf8");
    assert.equal(
      await readFile(path.join(projectRoot, "AGENTS.md"), "utf8"),
      `<!-- jskit:begin app guidance (written by npx jskit agents; edit outside this block) -->\n${block}<!-- jskit:end app guidance -->\n`
    );
  });
});

test("the update keeps the root's catalog in the ordinary field the app declares it in, and names each change", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app", private: true, scripts: { "jskit:update": "jskit update", "jskit:check": "jskit check" },
      dependencies: { "@jskit-ai/jskit-catalog": "0.1.8", "@jskit-ai/shell-web": "^0.1.2" }
    });
    const before = await readFile(path.join(projectRoot, "package.json"), "utf8");
    const plan = await planProjectUpdate({ projectRoot, catalog: CATALOG });
    assert.equal(await readFile(path.join(projectRoot, "package.json"), "utf8"), before, "the plan writes nothing");
    assert.deepEqual(plan.updates.map((update) => update.changes), [[
      "dependencies.@jskit-ai/jskit-catalog 0.1.8 -> 0.1.9", "dependencies.@jskit-ai/shell-web ^0.1.2 -> 0.1.4"
    ]]);
    await updateProject({ projectRoot, catalog: CATALOG, install: false });
    const root = await readJson(path.join(projectRoot, "package.json"));
    assert.deepEqual(root.dependencies, { "@jskit-ai/jskit-catalog": "0.1.9", "@jskit-ai/shell-web": "0.1.4" });
    assert.equal(root.devDependencies, undefined, "no second, development entry");
  });
});

// An app's modules are its root's npm workspaces and the folders its root's jskitRelease.manifests names: a module the
// app composes itself (into another app, say) rather than installing as a workspace. The update and the pin rewrite the
// JSKIT entries of all of them, and the check checks all of them, a composed module without an entry in the root's
// lockfile. An entry the workspaces already cover is redundant, and a folder that holds no package.json is refused.
test("a jskitRelease.manifests module outside the workspaces is rewritten by the update and checked by the check", async () => {
  await withProject(async (projectRoot) => {
    const root = {
      name: "example-app", private: true, workspaces: ["modules/*"],
      jskitRelease: { manifests: ["modules/reports", "composed/billing", "composed/*"] },
      dependencies: { "@jskit-ai/shell-web": "0.1.2" }
    };
    await writeJson(path.join(projectRoot, "package.json"), root);
    await writeJson(path.join(projectRoot, "modules/reports/package.json"), { name: "reports", dependencies: { "@jskit-ai/shell-web": "0.1.2" } });
    await writeJson(path.join(projectRoot, "composed/billing/package.json"), { name: "billing", dependencies: { "@jskit-ai/shell-web": "0.1.2" } });
    await writeJson(path.join(projectRoot, "composed/mail/package.json"), { name: "mail", optionalDependencies: { "@jskit-ai/shell-web": "^0.1.2" } });

    const result = await updateProject({ projectRoot, catalog: CATALOG, install: false });
    assert.deepEqual(result.changedFiles, ["package.json", "modules/reports/package.json", "composed/billing/package.json", "composed/mail/package.json"]);
    assert.deepEqual(result.redundantReleaseManifests, ["modules/reports"], "only the entry the workspaces cover");
    assert.equal((await readJson(path.join(projectRoot, "composed/billing/package.json"))).dependencies["@jskit-ai/shell-web"], "0.1.4");
    assert.equal((await readJson(path.join(projectRoot, "composed/mail/package.json"))).optionalDependencies["@jskit-ai/shell-web"], "0.1.4");

    // The installed check finds the composed modules coordinated without an entry for them in the root's lockfile.
    const manifest = (file) => readJson(path.join(projectRoot, file));
    const record = ({ dependencies, devDependencies }) => ({ ...(dependencies ? { dependencies } : {}), ...(devDependencies ? { devDependencies } : {}) });
    await writeJson(path.join(projectRoot, "package-lock.json"), { packages: {
      "": { name: "example-app", ...record(await manifest("package.json")) },
      "modules/reports": { name: "reports", ...record(await manifest("modules/reports/package.json")) },
      "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" },
      "node_modules/@jskit-ai/shell-web": { version: "0.1.4" }
    } });
    await writeJson(path.join(projectRoot, "node_modules/@jskit-ai/jskit-catalog/package.json"), { name: "@jskit-ai/jskit-catalog", version: "0.1.9" });
    await writeJson(path.join(projectRoot, "node_modules/@jskit-ai/shell-web/package.json"), { name: "@jskit-ai/shell-web", version: "0.1.4" });
    assert.deepEqual((await checkProject({ projectRoot, catalog: CATALOG, checkInstalled: true })).issues, []);

    await writeJson(path.join(projectRoot, "composed/mail/package.json"), { name: "mail", dependencies: { "@jskit-ai/shell-web": "0.1.3" } });
    const { issues } = await checkProject({ projectRoot, catalog: CATALOG, checkInstalled: true });
    assert.equal(issues.length, 1, issues.join("\n"));
    assert.match(issues[0], /^composed\/mail\/package\.json#dependencies\.@jskit-ai\/shell-web is 0\.1\.3; expected 0\.1\.4\. Run npm run jskit:update/u);
  });
});

// A composed module loads only inside the app that composes it (its providers import that app's packages), so the
// check's other rules, which read result.manifests (the test runs, each manifest's capabilities), read what they read
// before: the root, its workspaces and the files --manifest names. Only the JSKIT entries of a composed module are checked.
test("the check's other rules read the root, its workspaces and --manifest files, not a module only jskitRelease.manifests names", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app", private: true, workspaces: ["modules/*"], jskitRelease: { manifests: ["composed/billing", "composed/mail"] },
      devDependencies: { "@jskit-ai/jskit-catalog": "0.1.9" }
    });
    await writeJson(path.join(projectRoot, "modules/reports/package.json"), { name: "reports", dependencies: { "@jskit-ai/shell-web": "0.1.4" } });
    await writeJson(path.join(projectRoot, "composed/billing/package.json"), { name: "billing", dependencies: { "@jskit-ai/shell-web": "0.1.3" } });
    await writeJson(path.join(projectRoot, "composed/mail/package.json"), { name: "mail", dependencies: { "@jskit-ai/shell-web": "0.1.4" } });
    const read = (result) => result.manifests.map((manifest) => path.relative(projectRoot, manifest.absolutePath).split(path.sep).join("/"));

    const plain = await checkProject({ projectRoot, catalog: CATALOG });
    assert.deepEqual(read(plain), ["package.json", "modules/reports/package.json"]);
    assert.match(plain.issues.join("\n"), /composed\/billing\/package\.json#dependencies\.@jskit-ai\/shell-web is 0\.1\.3; expected 0\.1\.4/u);

    const named = await checkProject({ projectRoot, catalog: CATALOG, additionalManifests: ["composed/mail/package.json"] });
    assert.deepEqual(read(named), ["package.json", "modules/reports/package.json", "composed/mail/package.json"]);
  });
});

test("the update refuses a jskitRelease.manifests folder that holds no package.json, before changing any manifest", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app", private: true, jskitRelease: { manifests: ["composed/billing", "composed/gone"] },
      dependencies: { "@jskit-ai/shell-web": "0.1.2" }
    });
    await writeJson(path.join(projectRoot, "composed/billing/package.json"), { name: "billing", dependencies: { "@jskit-ai/shell-web": "0.1.2" } });
    const files = ["package.json", "composed/billing/package.json"];
    const before = await Promise.all(files.map((file) => readFile(path.join(projectRoot, file), "utf8")));
    await assert.rejects(updateProject({ projectRoot, catalog: CATALOG, install: false }),
      /package\.json jskitRelease\.manifests names composed\/gone, which holds no package\.json/u);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(path.join(projectRoot, file), "utf8"))), before);
    assert.match((await checkProject({ projectRoot, catalog: CATALOG }).catch((error) => error)).message,
      /composed\/gone, which holds no package\.json/u, "the check refuses it too");
  });
});

test("the update says which jskitRelease.manifests entries the root's workspaces already cover", async () => {
  await withProject(async (projectRoot) => {
    const executablePath = path.join(projectRoot, "jskit");
    await symlink(new URL("../scripts/jskit.mjs", import.meta.url), executablePath);
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app", private: true, workspaces: ["modules/*"],
      jskitRelease: { manifests: ["modules/reports", "modules/*"], afterPin: ["node", "sync.mjs"] },
      dependencies: { "@jskit-ai/kernel": "0.0.1" }
    });
    await writeJson(path.join(projectRoot, "modules/reports/package.json"), { name: "reports", dependencies: { "@jskit-ai/kernel": "0.0.1" } });
    await writeJson(path.join(projectRoot, "modules/mail/package.json"), { name: "mail", dependencies: { "@jskit-ai/kernel": "0.0.1" } });

    const { stdout } = await execFileAsync(executablePath, ["update", "--root", projectRoot, "--no-install"]);
    const catalog = await readJson(new URL("../catalog/packages.json", import.meta.url));
    for (const file of ["package.json", "modules/reports/package.json", "modules/mail/package.json"]) {
      assert.equal((await readJson(path.join(projectRoot, file))).dependencies["@jskit-ai/kernel"], catalog.release.packages["@jskit-ai/kernel"], file);
    }
    assert.match(stdout, /^package\.json jskitRelease\.manifests names modules\/reports, modules\/\*, which the root's workspaces already name: remove those entries; the workspaces find each module\.$/mu);
    assert.deepEqual((await readJson(path.join(projectRoot, "package.json"))).jskitRelease,
      { manifests: ["modules/reports", "modules/*"], afterPin: ["node", "sync.mjs"] }, "the update leaves the field to the app");

    const result = await updateProject({ projectRoot, catalog, install: false });
    assert.deepEqual(result.redundantReleaseManifests, ["modules/reports", "modules/*"]);
  });
});

test("jskit CLI update names the updated packages it could not compare instead of counting their migrations as new", async () => {
  await withProject(async (projectRoot) => {
    const executablePath = path.join(projectRoot, "jskit");
    await symlink(new URL("../scripts/jskit.mjs", import.meta.url), executablePath);
    const catalog = await readJson(new URL("../catalog/packages.json", import.meta.url));
    const kernelVersion = catalog.release.packages["@jskit-ai/kernel"];
    const catalogVersion = catalog.release.packages["@jskit-ai/jskit-catalog"];
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app",
      private: true,
      dependencies: { "@jskit-ai/kernel": "0.0.1" }
    });
    // A checkout never installed: its lock records kernel 0.0.1, and node_modules does not exist.
    await writeJson(path.join(projectRoot, "package-lock.json"), {
      name: "example-app",
      lockfileVersion: 3,
      packages: { "": { name: "example-app" }, "node_modules/@jskit-ai/kernel": { version: "0.0.1" } }
    });
    const lock = {
      name: "example-app",
      lockfileVersion: 3,
      packages: {
        "": { name: "example-app" },
        "node_modules/@jskit-ai/jskit-catalog": { version: catalogVersion },
        "node_modules/@jskit-ai/kernel": { version: kernelVersion }
      }
    };
    const kernelManifest = {
      name: "@jskit-ai/kernel",
      version: kernelVersion,
      jskit: { migrations: { directories: ["migrations"] } }
    };
    const fakeNpm = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const kernel = path.join(process.cwd(), "node_modules/@jskit-ai/kernel");
fs.mkdirSync(path.join(kernel, "migrations"), { recursive: true });
fs.writeFileSync(path.join(kernel, "package.json"), ${JSON.stringify(JSON.stringify(kernelManifest))});
fs.writeFileSync(path.join(kernel, "migrations/kernel_initial.cjs"), "module.exports = {};\\n");
fs.writeFileSync(path.join(process.cwd(), "package-lock.json"), ${JSON.stringify(JSON.stringify(lock))});
`;

    let stdout = "";
    await withFakeNpm(projectRoot, fakeNpm, async () => {
      ({ stdout } = await execFileAsync(executablePath, ["update", "--root", projectRoot]));
    });

    assert.doesNotMatch(stdout, /new package migration/u);
    assert.ok(stdout.includes(
      "The update could not tell whether 1 updated package(s) add migrations, since node_modules did not hold their " +
      "previous versions; run npm run db:migrate before the app serves requests:\n" +
      `- @jskit-ai/kernel 0.0.1 -> ${kernelVersion}\n`
    ), stdout);
  });
});

test("additional manifests are updated once, keep host scripts, and need no root lock installation", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "host", scripts: { "jskit:update": "node host-update.mjs", "jskit:check": "node host-check.mjs" }
    });
    const privateFile = "private/service/package.json";
    await writeJson(path.join(projectRoot, privateFile), {
      name: "private-service", dependencies: { "@jskit-ai/shell-web": "0.1.1" }
    });
    const additionalManifests = [privateFile, privateFile];
    const result = await updateProject({ projectRoot, catalog: CATALOG, additionalManifests, install: false });
    assert.deepEqual(result.changedFiles, ["package.json", privateFile]);
    assert.equal((await readJson(path.join(projectRoot, privateFile))).dependencies["@jskit-ai/shell-web"], "0.1.4");
    const root = await readJson(path.join(projectRoot, "package.json"));
    assert.equal(root.workspaces, undefined);
    assert.equal(root.scripts["jskit:update"], "node host-update.mjs");
    assert.equal(root.scripts["jskit:check"], "node host-check.mjs");
    await writeJson(path.join(projectRoot, "package-lock.json"), { packages: {
      "": root, "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" }
    } });
    assert.equal((await checkProject({ projectRoot, catalog: CATALOG, additionalManifests })).ok, true);
    await writeJson(path.join(projectRoot, privateFile), { dependencies: { "@jskit-ai/shell-web": "0.1.1" } });
    assert.match((await checkProject({ projectRoot, catalog: CATALOG, additionalManifests })).issues.join("\n"), /private\/service.*0\.1\.1.*0\.1\.4/u);
  });
});

test("installed check detects stale files and lock declarations, including non-JSKIT packages", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), { dependencies: { vue: "^3.5.0" } });
    await writeJson(path.join(projectRoot, "package-lock.json"), { packages: {
      "": { dependencies: { vue: "^3.4.0" } },
      "node_modules/vue": { version: "3.5.0" }
    } });
    await writeJson(path.join(projectRoot, "node_modules/vue/package.json"), { name: "vue", version: "3.4.0" });
    const result = await checkProject({ projectRoot, catalog: CATALOG, checkInstalled: true });
    assert.match(result.issues.join("\n"), /installed 3\.4\.0; lockfile requires 3\.5\.0/u);
    assert.match(result.issues.join("\n"), /vue is \^3\.5\.0; lockfile records \^3\.4\.0/u);
  });
});

test("a module's JSKIT entry changed by hand names npm run jskit:update for the lockfile too, never npm install", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      workspaces: ["packages/*"], devDependencies: { "@jskit-ai/jskit-catalog": "0.1.9" }
    });
    await writeJson(path.join(projectRoot, "packages/a/package.json"), { name: "a", dependencies: { "@jskit-ai/shell-web": "0.1.3" } });
    await writeJson(path.join(projectRoot, "package-lock.json"), { packages: {
      "": { workspaces: ["packages/*"], devDependencies: { "@jskit-ai/jskit-catalog": "0.1.9" } },
      "packages/a": { name: "a", dependencies: { "@jskit-ai/shell-web": "0.1.4" } },
      "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" },
      "node_modules/@jskit-ai/shell-web": { version: "0.1.4" }
    } });
    await writeJson(path.join(projectRoot, "node_modules/@jskit-ai/jskit-catalog/package.json"), { name: "@jskit-ai/jskit-catalog", version: "0.1.9" });
    await writeJson(path.join(projectRoot, "node_modules/@jskit-ai/shell-web/package.json"), { name: "@jskit-ai/shell-web", version: "0.1.4" });
    const { issues } = await checkProject({ projectRoot, catalog: CATALOG, checkInstalled: true });
    const drift = issues.filter((issue) => issue.includes("packages/a/package.json#dependencies.@jskit-ai/shell-web"));
    assert.equal(drift.length, 2, issues.join("\n"));
    assert.match(drift[0], /^packages\/a\/package\.json#dependencies\.@jskit-ai\/shell-web is 0\.1\.3; expected 0\.1\.4\. Run npm run jskit:update/u);
    assert.match(drift[1], /packages\/a\/package\.json#dependencies\.@jskit-ai\/shell-web is 0\.1\.3; lockfile records 0\.1\.4\. Run npm run jskit:update/u);
    assert.doesNotMatch(issues.join("\n"), /npm install/u);
  });
});

test("pins behind the installed catalog name npm run jskit:update, and npm ci only for a copy the catalog does not name", async () => {
  await withProject(async (projectRoot) => {
    // A newer JSKIT source in node_modules in place of the locked copies, as a connected source leaves it: the
    // catalog that runs is the installed one, and the project's pins are behind it.
    const pins = { "@jskit-ai/jskit-catalog": "0.1.8", "@jskit-ai/shell-web": "0.1.4" };
    await writeJson(path.join(projectRoot, "package.json"), { name: "example-app", devDependencies: pins });
    await writeJson(path.join(projectRoot, "package-lock.json"), { packages: {
      "": { name: "example-app", devDependencies: pins },
      "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.8" },
      "node_modules/@jskit-ai/shell-web": { version: "0.1.4" }
    } });
    await writeJson(path.join(projectRoot, "node_modules/@jskit-ai/jskit-catalog/package.json"), { name: "@jskit-ai/jskit-catalog", version: "0.1.9" });
    await writeJson(path.join(projectRoot, "node_modules/@jskit-ai/shell-web/package.json"), { name: "@jskit-ai/shell-web", version: "0.1.3" });

    const { issues } = await checkProject({ projectRoot, catalog: CATALOG, checkInstalled: true });
    const issue = (pattern) => issues.find((entry) => pattern.test(entry)) || assert.fail(`no issue matches ${pattern}:\n${issues.join("\n")}`);
    const update = /Run npm run jskit:update, which moves every JSKIT pin to this catalog and installs it\./u;
    assert.match(issue(/devDependencies\.@jskit-ai\/jskit-catalog is 0\.1\.8; expected 0\.1\.9\./u), update);
    assert.match(issue(/jskit-catalog resolves @jskit-ai\/jskit-catalog@0\.1\.8; expected 0\.1\.9\./u), update);
    const ahead = issue(/node_modules\/@jskit-ai\/jskit-catalog installed 0\.1\.9; lockfile requires 0\.1\.8/u);
    assert.match(ahead, /0\.1\.9 is the version this catalog names, so the project's pins are behind it\./u);
    assert.match(ahead, update);
    assert.doesNotMatch(ahead, /npm ci/u);
    // A copy that is neither the lockfile's version nor the catalog's is a stale install.
    assert.match(issue(/node_modules\/@jskit-ai\/shell-web installed 0\.1\.3; lockfile requires 0\.1\.4/u), /\. Run npm ci\.$/u);
  });
});

// An app's JSKIT version is one value, the exact @jskit-ai/jskit-catalog version its root declares: every other
// @jskit-ai/* entry, in the root and in each workspace module, is a copy of that catalog's version for its package.
test("the check refuses each JSKIT entry that is not a copy of the root's catalog, naming its file and npm run jskit:update", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app", private: true, workspaces: ["modules/*"], dependencies: { "@jskit-ai/shell-web": "0.1.4" }
    });
    await writeJson(path.join(projectRoot, "modules/reports/package.json"), {
      name: "reports", private: true, dependencies: { "@jskit-ai/shell-web": "0.1.3", "@jskit-ai/not-in-catalog": "0.1.1" },
      optionalDependencies: { "@jskit-ai/assistant-runtime": "^0.1.7" }
    });
    const { issues } = await checkProject({ projectRoot, catalog: CATALOG });
    const issue = (pattern) => issues.find((entry) => pattern.test(entry)) || assert.fail(`no issue matches ${pattern}:\n${issues.join("\n")}`);
    const update = /npm run jskit:update/u;
    assert.match(issue(/^package\.json declares no @jskit-ai\/jskit-catalog/u), update);
    assert.match(issue(/^modules\/reports\/package\.json#dependencies\.@jskit-ai\/shell-web is 0\.1\.3; expected 0\.1\.4\./u), update);
    assert.match(issue(/^modules\/reports\/package\.json#optionalDependencies\.@jskit-ai\/assistant-runtime is \^0\.1\.7; expected 0\.1\.7\./u), update);
    assert.match(issue(/^modules\/reports\/package\.json#dependencies\.@jskit-ai\/not-in-catalog is not in JSKIT catalog 0\.1\.9/u), update);

    // The catalog in the root, and every entry its copy, leave nothing to report about them.
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app", private: true, workspaces: ["modules/*"],
      dependencies: { "@jskit-ai/shell-web": "0.1.4" }, devDependencies: { "@jskit-ai/jskit-catalog": "0.1.9" }
    });
    await writeJson(path.join(projectRoot, "modules/reports/package.json"), {
      name: "reports", private: true, dependencies: { "@jskit-ai/shell-web": "0.1.4" }
    });
    assert.deepEqual((await checkProject({ projectRoot, catalog: CATALOG })).issues.filter((entry) => /package\.json/u.test(entry)), []);

    // A project that declares no JSKIT package has no JSKIT version to keep, and so needs no catalog.
    await writeJson(path.join(projectRoot, "package.json"), { name: "example-app", private: true, workspaces: ["modules/*"] });
    await writeJson(path.join(projectRoot, "modules/reports/package.json"), { name: "reports", private: true });
    assert.deepEqual((await checkProject({ projectRoot, catalog: CATALOG })).issues.filter((entry) => /package\.json/u.test(entry)), []);
    // One JSKIT entry, in a module alone, needs the root's catalog.
    await writeJson(path.join(projectRoot, "modules/reports/package.json"), {
      name: "reports", private: true, dependencies: { "@jskit-ai/shell-web": "0.1.4" }
    });
    assert.match((await checkProject({ projectRoot, catalog: CATALOG })).issues.join("\n"), /^package\.json declares no @jskit-ai\/jskit-catalog/mu);
  });
});

// The root is always read as the root: a jskitRelease.manifests entry that names it would make it a composed module,
// whose test runs and package capabilities the check's other rules then skip.
test("a jskitRelease.manifests entry that names the root is refused, naming the fix", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "modules/a/package.json"), { name: "a", private: true });
    for (const entry of [".", "./", "modules/.."]) {
      await writeJson(path.join(projectRoot, "package.json"), {
        name: "example-app", private: true, jskitRelease: { manifests: ["modules/a", entry] },
        devDependencies: { "@jskit-ai/jskit-catalog": "0.1.9" }
      });
      const refusal = new RegExp(`package\\.json jskitRelease\\.manifests names ${entry.replace(/[./]/gu, "\\$&")}, which is the app's ` +
        "root, not a module: the root is always read as the root\\. Remove the entry\\.", "u");
      await assert.rejects(checkProject({ projectRoot, catalog: CATALOG }), refusal, entry);
      await assert.rejects(planProjectUpdate({ projectRoot, catalog: CATALOG }), refusal, entry);
    }
  });
});

// A folder the app installs through a `file:` dependency inside it is one of its modules, as a workspace is: the check
// reads its JSKIT entries and the update writes them, followed from module to module; a `file:` outside the app is not.
test("a module only a file: dependency names is one of the app's modules, checked and written like a workspace", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app", private: true, workspaces: ["modules/*"],
      dependencies: { "local-lib": "file:./vendor/local-lib", outside: "file:../outside" },
      devDependencies: { "@jskit-ai/jskit-catalog": "0.1.9" }
    });
    await writeJson(path.join(projectRoot, "vendor/local-lib/package.json"), {
      name: "local-lib", private: true, dependencies: { "@jskit-ai/shell-web": "0.1.3", deeper: "file:../deeper" }
    });
    await writeJson(path.join(projectRoot, "vendor/deeper/package.json"), {
      name: "deeper", private: true, dependencies: { "@jskit-ai/shell-web": "^0.1.4" }
    });
    const relative = (file) => path.relative(projectRoot, file).split(path.sep).join("/");
    assert.deepEqual((await appManifests(projectRoot)).map(relative),
      ["package.json", "vendor/deeper/package.json", "vendor/local-lib/package.json"]);
    const checked = await checkProject({ projectRoot, catalog: CATALOG });
    const issue = (pattern) => checked.issues.find((entry) => pattern.test(entry)) ||
      assert.fail(`no issue matches ${pattern}:\n${checked.issues.join("\n")}`);
    assert.match(issue(/^vendor\/local-lib\/package\.json#dependencies\.@jskit-ai\/shell-web is 0\.1\.3; expected 0\.1\.4\./u),
      /npm run jskit:update/u);
    issue(/^vendor\/deeper\/package\.json#dependencies\.@jskit-ai\/shell-web is \^0\.1\.4; expected 0\.1\.4\./u);
    // As a composed module, it loads only through the app: the check's other rules read the root and workspaces.
    assert.deepEqual(checked.manifests.map(({ absolutePath }) => relative(absolutePath)), ["package.json"]);
    const plan = await planProjectUpdate({ projectRoot, catalog: CATALOG });
    assert.deepEqual(plan.manifests.map(relative), ["package.json", "vendor/deeper/package.json", "vendor/local-lib/package.json"]);
    assert.deepEqual(plan.updates.map(({ manifest, changes }) => [relative(manifest.absolutePath), changes]).filter(([file]) => file !== "package.json"), [
      ["vendor/deeper/package.json", ["dependencies.@jskit-ai/shell-web ^0.1.4 -> 0.1.4"]],
      ["vendor/local-lib/package.json", ["dependencies.@jskit-ai/shell-web 0.1.3 -> 0.1.4"]]
    ]);
  });
});

test("composed graph follows symlinks and rejects identical-version singleton copies", async () => {
  const { checkInstalledGraph } = await import("../scripts/project-packages.mjs");
  await withProject(async (root) => {
    const app = path.join(root, "app");
    const external = path.join(root, "external");
    await writeJson(path.join(app, "package.json"), { dependencies: { feature: "1.0.0", "@jskit-ai/shell-web": "0.1.4" } });
    await writeJson(path.join(external, "package.json"), { name: "feature", version: "1.0.0", dependencies: { "@jskit-ai/shell-web": "0.1.4" } });
    const runtime = { name: "@jskit-ai/shell-web", version: "0.1.4" };
    await writeJson(path.join(app, "node_modules/@jskit-ai/shell-web/package.json"), runtime);
    await writeJson(path.join(external, "node_modules/@jskit-ai/shell-web/package.json"), runtime);
    await symlink(external, path.join(app, "node_modules/feature"));
    const options = { catalog: CATALOG, manifestPaths: [path.join(app, "package.json")] };
    const failure = await checkInstalledGraph(options);
    assert.match(failure.issues.join("\n"), /shell-web has duplicate singleton installations.*0\.1\.4.*app.*0\.1\.4.*external/u);
    await rm(path.join(app, "node_modules/feature"));
    await writeJson(path.join(app, "node_modules/feature/package.json"), { name: "feature", dependencies: { "@jskit-ai/shell-web": "0.1.4" } });
    assert.equal((await checkInstalledGraph(options)).ok, true);
    await rm(path.join(app, "node_modules/@jskit-ai/shell-web"), { recursive: true });
    assert.match((await checkInstalledGraph(options)).issues.join("\n"), /shell-web@0\.1\.4.*unavailable/u);
  });
});

test("additional manifests participate in failed-update rollback", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), { name: "host" });
    const file = path.join(projectRoot, "private/package.json");
    await writeJson(file, { dependencies: { "@jskit-ai/shell-web": "0.1.1" } });
    const before = await readFile(file, "utf8");
    await assert.rejects(updateProject({ projectRoot, catalog: CATALOG, additionalManifests: [file],
      installProject: async () => { throw new Error("installation refused"); }
    }), /installation refused/u);
    assert.equal(await readFile(file, "utf8"), before);
  });
});

test("explicit source packages exempt only their published pins and leave release checks strict", async () => {
  await withProject(async (projectRoot) => {
    const name = "@jskit-ai/shell-web";
    const manifestFile = path.join(projectRoot, "package.json");
    const lockFile = path.join(projectRoot, "package-lock.json");
    const catalogPin = { "@jskit-ai/jskit-catalog": "0.1.9" };
    const manifest = { dependencies: { [name]: "0.1.1", vue: "3.5.0" }, devDependencies: catalogPin };
    await writeJson(manifestFile, manifest);
    await writeJson(lockFile, { packages: {
      "": { dependencies: { [name]: "0.1.2", vue: "3.5.0" }, devDependencies: catalogPin },
      [`node_modules/${name}`]: { version: "0.1.2" },
      "node_modules/@jskit-ai/jskit-catalog": { version: "0.1.9" },
      "node_modules/vue": { version: "3.5.0" }
    } });
    await writeJson(path.join(projectRoot, "node_modules/vue/package.json"), { name: "vue", version: "3.5.0" });
    await writeJson(path.join(projectRoot, "node_modules/@jskit-ai/jskit-catalog/package.json"), { name: "@jskit-ai/jskit-catalog", version: "0.1.9" });
    const before = await Promise.all([manifestFile, lockFile].map(file => readFile(file, "utf8")));
    const options = { projectRoot, catalog: CATALOG, checkInstalled: true };
    assert.equal((await checkProject(options)).ok, false);
    const sourcePackages = { [name]: path.join(projectRoot, "selected/shell") };
    assert.equal((await checkProject({ ...options, sourcePackages })).ok, true);
    assert.deepEqual(await Promise.all([manifestFile, lockFile].map(file => readFile(file, "utf8"))), before);
    await writeJson(path.join(projectRoot, "node_modules/vue/package.json"), { name: "vue", version: "3.4.0" });
    assert.match((await checkProject({ ...options, sourcePackages })).issues.join("\n"), /vue installed 3\.4\.0; lockfile requires 3\.5\.0/u);
    await writeJson(manifestFile, { ...manifest, dependencies: { ...manifest.dependencies, "@jskit-ai/assistant-runtime": "0.1.7" } });
    assert.match((await checkProject({ ...options, sourcePackages })).issues.join("\n"), /assistant-runtime is declared but has no resolved/u);
  });
});

test("selected source graph permits version differences but enforces exact paths, required packages and singletons", async () => {
  await withProject(async (root) => {
    const name = "@jskit-ai/shell-web";
    const app = path.join(root, "app");
    const selected = path.join(app, "node_modules", name);
    const external = path.join(root, "external");
    await writeJson(path.join(app, "package.json"), { dependencies: { [name]: "0.1.1" } });
    await writeJson(path.join(selected, "package.json"), { name, version: "9.0.0" });
    const options = { catalog: CATALOG, manifestPaths: [path.join(app, "package.json")] };
    assert.equal((await checkInstalledGraph(options)).ok, false);
    options.sourcePackages = { [name]: selected };
    assert.equal((await checkInstalledGraph(options)).ok, true);
    await writeJson(path.join(selected, "package.json"), { name, version: "9.0.0", dependencies: { missing: "1.0.0" } });
    assert.match((await checkInstalledGraph(options)).issues.join("\n"), /missing@1\.0\.0.*unavailable/u);
    await writeJson(path.join(selected, "package.json"), { name, version: "9.0.0" });
    await writeJson(path.join(external, "package.json"), { dependencies: { [name]: "0.1.4" } });
    await writeJson(path.join(external, "node_modules", name, "package.json"), { name, version: "9.0.0" });
    options.manifestPaths.push(path.join(external, "package.json"));
    const duplicate = await checkInstalledGraph(options);
    assert.match(duplicate.issues.join("\n"), /not its selected source/u);
    assert.match(duplicate.issues.join("\n"), /duplicate singleton installations/u);
    await writeJson(path.join(external, "node_modules", name, "package.json"), { name: "wrong-name", version: "9.0.0" });
    assert.match((await checkInstalledGraph(options)).issues.join("\n"), /not its selected source/u);
    await writeJson(path.join(selected, "package.json"), { name: "wrong-name", version: "9.0.0" });
    await assert.rejects(checkInstalledGraph(options), /must provide @jskit-ai\/shell-web/u);
  });
});


test("CLI forwards repeated explicit manifests and rejects a missing path", () => {
  assert.deepEqual(parseArgs(["check", "--manifest", "private/a/package.json", "--manifest", "private/b/package.json"]).additionalManifests,
    ["private/a/package.json", "private/b/package.json"]);
  assert.throws(() => parseArgs(["update", "--manifest", "--root", "/tmp"]), /requires a package.json path/u);
});

test("jskit add puts each missing JSKIT package in the root's dependencies at the catalog's version and leaves one declared anywhere", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app",
      private: true,
      dependencies: { vue: "^3.5.0" },
      devDependencies: { "@jskit-ai/jskit-catalog": "0.1.9", "@jskit-ai/shell-web": "0.1.4" }
    });

    const result = await updateProject({
      projectRoot,
      catalog: CATALOG,
      install: false,
      addPackageIds: ["@jskit-ai/assistant-runtime", "@jskit-ai/shell-web"]
    });

    const manifest = await readJson(path.join(projectRoot, "package.json"));
    assert.deepEqual(manifest.dependencies, { vue: "^3.5.0", "@jskit-ai/assistant-runtime": "0.1.7" });
    assert.deepEqual(manifest.devDependencies, { "@jskit-ai/jskit-catalog": "0.1.9", "@jskit-ai/shell-web": "0.1.4" });
    assert.deepEqual(result.addedPackages, [{ packageId: "@jskit-ai/assistant-runtime", version: "0.1.7" }]);
    assert.deepEqual(result.changedFiles, ["package.json"]);
  });
});

test("jskit add refuses a package the catalog lacks, a retired one and one outside JSKIT, before changing any manifest", async () => {
  await withProject(async (projectRoot) => {
    const manifestPath = path.join(projectRoot, "package.json");
    await writeJson(manifestPath, { name: "example-app", private: true, dependencies: { "@jskit-ai/shell-web": "0.1.2" } });
    const before = await readFile(manifestPath, "utf8");

    await assert.rejects(
      updateProject({ projectRoot, catalog: CATALOG, install: false, addPackageIds: ["@jskit-ai/not-in-catalog"] }),
      /Cannot add JSKIT packages missing from the coordinated catalog: @jskit-ai\/not-in-catalog\./u
    );
    await assert.rejects(
      updateProject({ projectRoot, catalog: CATALOG, install: false, addPackageIds: ["@jskit-ai/json-rest-api-core"] }),
      /@jskit-ai\/json-rest-api-core was retired: @jskit-ai\/resource-runtime replaced it\./u
    );
    await assert.rejects(
      updateProject({ projectRoot, catalog: CATALOG, install: false, addPackageIds: ["vue"] }),
      /jskit add adds JSKIT packages only \(@jskit-ai\/\.\.\.\): vue; install others with npm install\./u
    );
    assert.equal(await readFile(manifestPath, "utf8"), before);
  });
});

test("a jskit add whose install fails leaves package.json as it was, without the added package", async () => {
  await withProject(async (projectRoot) => {
    const manifestPath = path.join(projectRoot, "package.json");
    await writeJson(manifestPath, {
      name: "example-app",
      private: true,
      devDependencies: { "@jskit-ai/jskit-catalog": "0.1.9" }
    });
    const before = await readFile(manifestPath, "utf8");

    await assert.rejects(
      updateProject({
        projectRoot,
        catalog: CATALOG,
        addPackageIds: ["@jskit-ai/assistant-runtime"],
        async installProject() {
          throw new Error("npm install failed");
        }
      }),
      /npm install failed/u
    );
    assert.equal(await readFile(manifestPath, "utf8"), before);
  });
});

test("jskit CLI parses add with its packages and refuses add without one", () => {
  assert.deepEqual(parseArgs(["add", "@jskit-ai/push-core", "@jskit-ai/push-web", "--root", "/tmp/example", "--no-install"]), {
    command: "add",
    packageIds: ["@jskit-ai/push-core", "@jskit-ai/push-web"],
    projectRoot: path.resolve("/tmp/example"),
    install: false
  });
  assert.throws(() => parseArgs(["add"]), /jskit add needs one or more JSKIT packages, such as @jskit-ai\/push-core\./u);
  assert.throws(() => parseArgs(["add", "@jskit-ai/push-core", "--manifest", "a/package.json"]), /only valid with jskit update and jskit check/u);
});

test("jskit CLI adds a package at the bundled catalog's version through its npm-style executable symlink", async () => {
  await withProject(async (projectRoot) => {
    const executablePath = path.join(projectRoot, "jskit");
    await symlink(new URL("../scripts/jskit.mjs", import.meta.url), executablePath);
    const catalog = await readJson(new URL("../catalog/packages.json", import.meta.url));
    const versions = catalog.release.packages;
    await writeJson(path.join(projectRoot, "package.json"), {
      name: "example-app",
      private: true,
      dependencies: { "@jskit-ai/kernel": versions["@jskit-ai/kernel"] },
      devDependencies: { "@jskit-ai/jskit-catalog": versions["@jskit-ai/jskit-catalog"] }
    });

    const { stdout } = await execFileAsync(executablePath, ["add", "@jskit-ai/push-core", "--root", projectRoot, "--no-install"]);
    const manifest = await readJson(path.join(projectRoot, "package.json"));

    assert.equal(manifest.dependencies["@jskit-ai/push-core"], versions["@jskit-ai/push-core"]);
    assert.equal(manifest.dependencies["@jskit-ai/kernel"], versions["@jskit-ai/kernel"]);
    assert.match(stdout, new RegExp(`^Added @jskit-ai/push-core ${versions["@jskit-ai/push-core"].replaceAll(".", "\\.")} to package\\.json\\.$`, "mu"));
    assert.match(stdout, /Skipped npm install; run it before jskit check\./u);
  });
});

// Catalogs on two lines: 0.2.x, the app's, and 0.3.0, which starts the next, breaking one.
const LINE_APP = Object.freeze({
  name: "example-app",
  private: true,
  scripts: { "jskit:update": UPDATE_SCRIPT, "jskit:check": CHECK_SCRIPT },
  dependencies: { "@jskit-ai/shell-web": "0.2.10" },
  devDependencies: { "@jskit-ai/jskit-catalog": "0.2.245" }
});
const NEXT_LINE_CATALOG = Object.freeze({
  schemaVersion: 3,
  release: { packages: { "@jskit-ai/jskit-catalog": "0.3.0", "@jskit-ai/shell-web": "0.3.0" }, singletonPackages: [] }
});

test("an update whose catalog starts another line changes nothing and runs the latest catalog of the app's own line", async () => {
  await withProject(async (projectRoot) => {
    const manifestPath = path.join(projectRoot, "package.json");
    await writeJson(manifestPath, LINE_APP);
    const before = await readFile(manifestPath, "utf8");
    const commands = [];
    const commandArgs = ["update", "--root", projectRoot];

    const result = await updateProject({
      projectRoot,
      catalog: NEXT_LINE_CATALOG,
      commandArgs,
      async installProject() {
        assert.fail("a line change installs nothing");
      },
      async runCommand(command, args, options) {
        commands.push([command, args, options]);
        return command === "npm"
          ? { status: 0, stdout: "[\"0.2.244\", \"0.2.247\", \"0.2.246\"]\n" }
          : { status: 0, stdout: "" };
      }
    });

    assert.equal(await readFile(manifestPath, "utf8"), before, "no manifest is written");
    assert.deepEqual(commands, [
      ["npm", ["view", "@jskit-ai/jskit-catalog@0.2", "version", "--json", "--prefer-online"], { capture: true }],
      ["npx", ["--yes", "@jskit-ai/jskit-catalog@0.2.247", ...commandArgs], { capture: false }]
    ]);
    assert.deepEqual(result.stayedOnLine, {
      line: "0.2",
      version: "0.2.247",
      nextLine: "0.3",
      status: 0,
      message: "Stayed on JSKIT 0.2: ran @jskit-ai/jskit-catalog@0.2.247, the latest of the app's line, since this " +
        "catalog (0.3.0) starts the breaking line 0.3; npm run jskit:update -- --next-line moves the app to 0.3."
    });
  });
});

test("the app's line's catalog runs without the --package of an npm exec that started this catalog, which would make npx run its spec as a command", async () => {
  await withProject(async (projectRoot) => {
    await writeJson(path.join(projectRoot, "package.json"), LINE_APP);
    const binRoot = path.join(projectRoot, ".fake-bin");
    const seenPath = path.join(projectRoot, "npx-saw.json");
    await mkdir(binRoot, { recursive: true });
    await writeFile(path.join(binRoot, "npm"), `#!${process.execPath}\nprocess.stdout.write('["0.2.247"]\\n');\n`, "utf8");
    await writeFile(path.join(binRoot, "npx"), `#!${process.execPath}\n` +
      "const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^npm_config_/iu.test(key)));\n" +
      `require("node:fs").writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify({ args: process.argv.slice(2), env }));\n`, "utf8");
    await Promise.all(["npm", "npx"].map((name) => chmod(path.join(binRoot, name), 0o755)));
    // What `npx --package=@jskit-ai/jskit-catalog@latest jskit update` (or npm exec --package) exports to its command.
    const exported = { PATH: `${binRoot}${path.delimiter}${process.env.PATH}`, npm_config_package: "@jskit-ai/jskit-catalog@latest",
      NPM_CONFIG_PACKAGE: "@jskit-ai/jskit-catalog@latest", npm_config_yes: "true" };
    const previous = Object.fromEntries(Object.keys(exported).map((key) => [key, process.env[key]]));
    Object.assign(process.env, exported);
    try {
      const result = await updateProject({
        projectRoot,
        catalog: NEXT_LINE_CATALOG,
        commandArgs: ["update"],
        async installProject() { assert.fail("a line change installs nothing"); }
      });
      assert.equal(result.stayedOnLine.status, 0);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const seen = JSON.parse(await readFile(seenPath, "utf8"));
    assert.deepEqual(seen.args, ["--yes", "@jskit-ai/jskit-catalog@0.2.247", "update"]);
    assert.deepEqual(Object.keys(seen.env).filter((key) => /^npm_config_package$/iu.test(key)), [],
      "npx given a --package runs @jskit-ai/jskit-catalog@0.2.247 through sh as a command: No such file or directory");
    assert.equal(seen.env.npm_config_yes, "true", "the rest of npm's configuration still reaches npx");
  });
});

test("an update refuses a catalog on an older line than the app's, with --next-line too, changing nothing", async () => {
  await withProject(async (projectRoot) => {
    const manifestPath = path.join(projectRoot, "package.json");
    await writeJson(manifestPath, { ...LINE_APP, devDependencies: { "@jskit-ai/jskit-catalog": "0.3.1" } });
    const before = await readFile(manifestPath, "utf8");
    for (const nextLine of [false, true]) {
      await assert.rejects(
        updateProject({
          projectRoot, catalog: { ...NEXT_LINE_CATALOG, release: { packages: { "@jskit-ai/jskit-catalog": "0.2.246", "@jskit-ai/shell-web": "0.2.11" } } },
          nextLine,
          async installProject() { assert.fail("a refused update installs nothing"); },
          async runCommand() { assert.fail("a refused update runs no other catalog"); }
        }),
        (error) => {
          assert.equal(error.message, "This catalog, 0.2.246, is on JSKIT 0.2, older than the app's 0.3 (package.json's " +
            "@jskit-ai/jskit-catalog is 0.3.1); nothing was changed. Run npm run jskit:update, which runs the latest catalog.");
          return true;
        }
      );
    }
    assert.equal(await readFile(manifestPath, "utf8"), before);
  });
});

test("an update with --next-line moves the app to the next line and names the Breaking entries of each package that changed line", async () => {
  await withProject(async (projectRoot) => {
    const manifestPath = path.join(projectRoot, "package.json");
    await writeJson(manifestPath, LINE_APP);
    const installed = (packageId) => path.join(projectRoot, "node_modules", packageId);
    const result = await updateProject({
      projectRoot,
      catalog: NEXT_LINE_CATALOG,
      nextLine: true,
      async runCommand() { assert.fail("--next-line runs this catalog itself"); },
      async installProject() {
        await writeJson(path.join(installed("@jskit-ai/shell-web"), "package.json"), { name: "@jskit-ai/shell-web", version: "0.3.0" });
        await writeFile(path.join(installed("@jskit-ai/shell-web"), "CHANGELOG.md"), [
          "# Changelog", "",
          "## 0.3.0 - 2026-12-30", "",
          "- **Breaking.** `ShellLayout` drops its `title` prop:",
          "  pass `heading`.",
          "- **Fix.** The drawer closes on Escape.", "",
          "### Notes", "",
          "## 0.2.11 - 2026-12-20", "",
          "- **Breaking (security).** The shell sends no referrer.", "",
          "## 0.2.10 - 2026-12-10", "",
          "- **Breaking.** An entry the app already had.", ""
        ].join("\n"));
        await writeJson(path.join(installed("@jskit-ai/jskit-catalog"), "package.json"), { name: "@jskit-ai/jskit-catalog", version: "0.3.0" });
        await writeFile(path.join(installed("@jskit-ai/jskit-catalog"), "CHANGELOG.md"), [
          "# Changelog", "", "## Unreleased", "", "- **Breaking.** Not released yet.", "",
          "## 0.3.0 - 2026-12-30", "", "- **Breaking.** `jskit check` fails a raw colour.", "",
          "## 0.2.245 - 2026-12-23", "", "- **Breaking.** An entry the app already had.", ""
        ].join("\n"));
        await writeJson(path.join(projectRoot, "package-lock.json"), {
          name: "example-app",
          lockfileVersion: 3,
          packages: {
            "": { name: "example-app" },
            "node_modules/@jskit-ai/jskit-catalog": { version: "0.3.0" },
            "node_modules/@jskit-ai/shell-web": { version: "0.3.0" }
          }
        });
        return { async commit() {}, async rollback() {} };
      }
    });

    const manifest = await readJson(manifestPath);
    assert.equal(manifest.dependencies["@jskit-ai/shell-web"], "0.3.0");
    assert.equal(manifest.devDependencies["@jskit-ai/jskit-catalog"], "0.3.0");
    assert.deepEqual(result.changedFiles, ["package.json"]);
    assert.equal(result.stayedOnLine, undefined);
    assert.equal(result.breakingReport, [
      "The update moved these JSKIT packages to another line; the Breaking entries of their CHANGELOG.md since the app's versions:",
      "@jskit-ai/jskit-catalog 0.2.245 -> 0.3.0",
      "- 0.3.0: **Breaking.** `jskit check` fails a raw colour.",
      "@jskit-ai/shell-web 0.2.10 -> 0.3.0",
      "- 0.3.0: **Breaking.** `ShellLayout` drops its `title` prop: pass `heading`.",
      "- 0.2.11: **Breaking (security).** The shell sends no referrer."
    ].join("\n"));
  });
});

test("an update within the app's line proceeds as before, running no other catalog and naming no Breaking entries", async () => {
  await withProject(async (projectRoot) => {
    const manifestPath = path.join(projectRoot, "package.json");
    await writeJson(manifestPath, LINE_APP);
    const result = await updateProject({
      projectRoot,
      catalog: { ...NEXT_LINE_CATALOG, release: { packages: { "@jskit-ai/jskit-catalog": "0.2.246", "@jskit-ai/shell-web": "0.2.11" } } },
      install: false,
      async runCommand() { assert.fail("an update within the line runs no other catalog"); }
    });
    const manifest = await readJson(manifestPath);
    assert.equal(manifest.dependencies["@jskit-ai/shell-web"], "0.2.11");
    assert.equal(manifest.devDependencies["@jskit-ai/jskit-catalog"], "0.2.246");
    assert.deepEqual(result.changedFiles, ["package.json"]);
    assert.equal(result.stayedOnLine, undefined);
    assert.equal(result.breakingReport, "");
  });
});

test("jskit CLI takes --next-line for update and add only, and documents it", () => {
  assert.equal(parseArgs(["update", "--next-line"]).nextLine, true);
  assert.equal(parseArgs(["add", "@jskit-ai/push-core", "--next-line"]).nextLine, true);
  assert.equal(parseArgs(["update"]).nextLine, undefined);
  for (const argv of [["check", "--next-line"], ["agents", "--next-line"], ["check", "m3", "--next-line"],
    ["i18n", "export", "fr", "--next-line"], ["package", "nix", "--next-line"]]) {
    assert.throws(() => parseArgs(argv), /^Error: --next-line is only valid with jskit update and jskit add\.$/u, argv.join(" "));
  }
  assert.match(usage(), /^ {2}jskit update \[--root <path>\] \[--no-install\] \[--next-line\] \[--manifest <path> \.\.\.\]$/mu);
  assert.match(usage(), /^ {2}jskit add <package> \.\.\. \[--root <path>\] \[--no-install\] \[--next-line\]$/mu);
  assert.match(usage().replace(/\s+/gu, " "), /with --next-line they move the app to this catalog's line/u);
});
