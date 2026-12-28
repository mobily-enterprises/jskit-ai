import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  validateApiSummarySurfaces,
  validateCapabilityClosure,
  validateMigrations,
  validatePackage,
  validateProviderList,
  validateRemovedProps,
  validateSingletonPeerDependencies
} from "../scripts/verify-packages.mjs";

function packageRecord(packageRoot, {
  name = "@jskit-ai/example",
  serverProviders = [],
  migrationDirectories
} = {}) {
  return {
    packageRoot,
    packageJson: {
      name,
      jskit: {
        runtime: {
          server: { providers: serverProviders },
          client: { providers: [] }
        },
        ...(migrationDirectories
          ? { migrations: { directories: migrationDirectories } }
          : {})
      }
    }
  };
}

async function withTempPackage(run) {
  const packageRoot = await mkdtemp(path.join(os.tmpdir(), "jskit-package-verification-"));
  try {
    await run(packageRoot);
  } finally {
    await rm(packageRoot, { recursive: true, force: true });
  }
}

test("server provider verification imports the declared export and checks its capability contract", async () => {
  await withTempPackage(async (packageRoot) => {
    await writeFile(
      path.join(packageRoot, "provider.mjs"),
      `export const ExampleProvider = Object.freeze({
        id: "example.provider",
        requires: Object.freeze({ env: "runtime.env" }),
        optional: Object.freeze({ logger: "runtime.logger" }),
        provides: Object.freeze({ example: "example.runtime" }),
        setup() { return { example: true }; },
        boot: null,
        shutdown: null
      });\n`,
      "utf8"
    );
    const record = packageRecord(packageRoot, {
      serverProviders: [{ entrypoint: "provider.mjs", export: "ExampleProvider" }]
    });

    assert.equal(await validateProviderList(record, "server"), 1);

    record.packageJson.jskit.runtime.server.providers[0].export = "MissingProvider";
    await assert.rejects(
      validateProviderList(record, "server"),
      /export "MissingProvider" was not found/u
    );
  });
});

test("server provider verification rejects an exported object that is not a provider", async () => {
  await withTempPackage(async (packageRoot) => {
    await writeFile(path.join(packageRoot, "provider.mjs"), "export const InvalidProvider = {};\n", "utf8");
    const record = packageRecord(packageRoot, {
      serverProviders: [{ entrypoint: "provider.mjs", export: "InvalidProvider" }]
    });

    await assert.rejects(
      validateProviderList(record, "server"),
      /InvalidProvider.*\.id must match/u
    );
  });
});

test("migration verification imports every migration and requires reversible entrypoints", async () => {
  await withTempPackage(async (packageRoot) => {
    const migrationsRoot = path.join(packageRoot, "migrations");
    await mkdir(migrationsRoot);
    await writeFile(
      path.join(migrationsRoot, "example_initial.cjs"),
      "exports.up = async function up() {}; exports.down = async function down() {};\n",
      "utf8"
    );
    await mkdir(path.join(migrationsRoot, "constraints"));
    await writeFile(
      path.join(migrationsRoot, "constraints", "example_users_foreign_key.cjs"),
      "exports.up = async function up() {}; exports.down = async function down() {};\n",
      "utf8"
    );
    const record = packageRecord(packageRoot, { migrationDirectories: ["migrations"] });
    const owners = new Map();

    await validateMigrations(record, owners);
    assert.equal(owners.get("example_initial.cjs"), "@jskit-ai/example");
    assert.equal(owners.get("example_users_foreign_key.cjs"), "@jskit-ai/example");

    // Two packages may not ship the same migration filename: the application's migration directory is one folder.
    const other = packageRecord(packageRoot, { name: "@jskit-ai/other", migrationDirectories: ["migrations"] });
    await assert.rejects(validateMigrations(other, owners), {
      message: "Migration filename example_initial.cjs is owned by both @jskit-ai/example and @jskit-ai/other."
    });

    await writeFile(
      path.join(migrationsRoot, "invalid_followup.cjs"),
      "exports.up = async function up() {};\n",
      "utf8"
    );
    await assert.rejects(
      validateMigrations(record, new Map()),
      /invalid_followup\.cjs must export up\(\) and down\(\)/u
    );
  });
});

test("package verification refuses a name, version, kind or jskit field the catalog does not take, and a local dependency at another version", async () => {
  await withTempPackage(async (packageRoot) => {
    const manifestPath = path.join(packageRoot, "package.json");
    const verify = (packageJson) => validatePackage({
      packageRoot,
      manifestPath,
      packageJson: { name: "@jskit-ai/example", version: "0.1.0", ...packageJson, jskit: { kind: "runtime", ...packageJson.jskit } }
    }, new Map([["@jskit-ai/kernel", "0.4.2"]]), new Map());

    assert.deepEqual(await verify({ dependencies: { "@jskit-ai/kernel": "0.4.2", vue: "^3.5.0" } }), { patterns: [], serverProviderCount: 0 });
    for (const [packageJson, message] of [
      [{ name: "@acme/example" }, `${manifestPath} requires an @jskit-ai name and exact version-0 semver.`],
      [{ version: "1.0.0" }, `${manifestPath} requires an @jskit-ai name and exact version-0 semver.`],
      [{ version: "^0.1.0" }, `${manifestPath} requires an @jskit-ai name and exact version-0 semver.`],
      [{ jskit: { kind: "generator" } }, "@jskit-ai/example#jskit.kind must be runtime; generator packages do not exist."],
      [{ jskit: { scaffold: {} } }, "@jskit-ai/example#jskit contains unsupported field scaffold."],
      [{ jskit: { options: {} } }, "@jskit-ai/example#jskit contains unsupported field options."],
      [{ dependencies: { "@jskit-ai/kernel": "0.4.1" } }, "@jskit-ai/example#dependencies.@jskit-ai/kernel is 0.4.1; expected 0.4.2."],
      [{ peerDependencies: { "@jskit-ai/kernel": "^0.4.2" } }, "@jskit-ai/example#peerDependencies.@jskit-ai/kernel is ^0.4.2; expected 0.4.2."],
      [{ optionalDependencies: { "@jskit-ai/kernel": "0.5.0" } }, "@jskit-ai/example#optionalDependencies.@jskit-ai/kernel is 0.5.0; expected 0.4.2."]
    ]) {
      await assert.rejects(verify(packageJson), { message }, JSON.stringify(packageJson));
    }
  });
});

test("migration verification requires after to name packages the package depends on, beside its directories", async () => {
  await withTempPackage(async (packageRoot) => {
    await mkdir(path.join(packageRoot, "migrations"));
    await writeFile(
      path.join(packageRoot, "migrations", "example_initial.cjs"),
      "exports.up = async function up() {}; exports.down = async function down() {};\n",
      "utf8"
    );
    const withAfter = (migrations, dependencies = { "@jskit-ai/users-core": "1.0.0" }) => {
      const record = packageRecord(packageRoot);
      record.packageJson.dependencies = dependencies;
      record.packageJson.jskit.migrations = migrations;
      return record;
    };

    await validateMigrations(withAfter({ directories: ["migrations"], after: ["@jskit-ai/users-core"] }), new Map());
    const failures = [
      [withAfter({ directories: ["migrations"], after: ["@jskit-ai/workspaces-core"] }), /names @jskit-ai\/workspaces-core, which it does not depend on/u],
      [withAfter({ directories: ["migrations"], after: ["@jskit-ai/example"] }), /after names the package itself/u],
      [withAfter({ directories: ["migrations"], after: "@jskit-ai/users-core" }), /after must be an array of non-empty strings/u],
      [withAfter({ after: ["@jskit-ai/users-core"] }), /after needs jskit\.migrations\.directories/u]
    ];
    for (const [record, message] of failures) {
      await assert.rejects(validateMigrations(record, new Map()), message);
    }
  });
});

test("catalog capability verification accepts kernel inputs and rejects an unprovided requirement", () => {
  const packages = [
    {
      packageJson: {
        name: "@jskit-ai/base",
        jskit: {
          capabilities: {
            provides: ["example.base"],
            requires: ["runtime.env", "client.vue"]
          }
        }
      }
    },
    {
      packageJson: {
        name: "@jskit-ai/consumer",
        jskit: {
          capabilities: {
            provides: [],
            requires: ["example.base"]
          }
        }
      }
    }
  ];

  assert.doesNotThrow(() => validateCapabilityClosure(packages));
  packages[1].packageJson.jskit.capabilities.requires = ["example.missing"];
  assert.throws(
    () => validateCapabilityClosure(packages),
    /requires capability example\.missing/u
  );
});

test("application requirements are explicit, local to the consumer, and remain required", () => {
  const owner = { packageJson: { name: "@jskit-ai/example", jskit: { capabilities: {
    requires: ["example.policy"], applicationRequires: ["example.policy"]
  } } } };
  assert.doesNotThrow(() => validateCapabilityClosure([owner]));
  const other = { packageJson: { name: "@jskit-ai/other", jskit: { capabilities: {
    requires: ["example.policy"]
  } } } };
  assert.throws(() => validateCapabilityClosure([owner, other]), /requires capability example\.policy/u);
  owner.packageJson.jskit.capabilities.requires = [];
  assert.throws(() => validateCapabilityClosure([owner]), /must also appear in requires/u);
});

test("packages consume shared client runtimes through peer dependencies", () => {
  const packages = [
    {
      packageJson: {
        name: "@jskit-ai/shell-web",
        jskit: { metadata: { client: { singleton: true } } }
      }
    },
    {
      packageJson: {
        name: "@jskit-ai/assistant-runtime",
        peerDependencies: {
          "@jskit-ai/kernel": "0.1.2",
          "@jskit-ai/shell-web": "0.1.2"
        },
        jskit: { metadata: { client: { singleton: true } } }
      }
    }
  ];

  assert.doesNotThrow(() => validateSingletonPeerDependencies(packages));
  packages[1].packageJson.dependencies = { "@jskit-ai/shell-web": "0.1.2" };
  delete packages[1].packageJson.peerDependencies["@jskit-ai/shell-web"];
  assert.throws(
    () => validateSingletonPeerDependencies(packages),
    /assistant-runtime#dependencies\.@jskit-ai\/shell-web must be declared in peerDependencies/u
  );
});

test("every package takes the table runtime as a peer, the runtime's own packages too", () => {
  const consumer = (section) => [{
    packageJson: { name: "@jskit-ai/example-core", [section]: { "@jskit-ai/resource-runtime": "0.2.12" }, jskit: {} }
  }];
  assert.doesNotThrow(() => validateSingletonPeerDependencies(consumer("peerDependencies")));
  for (const section of ["dependencies", "optionalDependencies"]) {
    assert.throws(
      () => validateSingletonPeerDependencies(consumer(section)),
      new RegExp(`example-core#${section}\\.@jskit-ai/resource-runtime must be declared in peerDependencies because ` +
        "@jskit-ai/resource-runtime is the application's one table runtime", "u")
    );
  }
  for (const name of ["@jskit-ai/resource-runtime", "@jskit-ai/database-runtime-mysql"]) {
    assert.throws(
      () => validateSingletonPeerDependencies([{
        packageJson: { name, dependencies: { "@jskit-ai/database-runtime": "0.1.262" }, jskit: {} }
      }]),
      new RegExp(`${name}#dependencies\\.@jskit-ai/database-runtime must be declared in peerDependencies`, "u")
    );
  }
});

test("an apiSummary surface names an exported entrypoint or a group of them", () => {
  const packageJson = {
    name: "@jskit-ai/example",
    exports: { "./server": "./src/server/index.js", "./shared/dialect": "./src/shared/dialect.js" },
    jskit: { metadata: { apiSummary: { surfaces: [{ subpath: "./server" }, { subpath: "./shared" }] } } }
  };
  assert.doesNotThrow(() => validateApiSummarySurfaces(packageJson));
  packageJson.jskit.metadata.apiSummary.surfaces.push({ subpath: "./server/host" });
  assert.throws(
    () => validateApiSummarySurfaces(packageJson),
    /@jskit-ai\/example#jskit\.metadata\.apiSummary describes \.\/server\/host, which the package does not export/u
  );
});

test("a removed prop is listed for an exported component, with a hint", () => {
  const packageJson = {
    name: "@jskit-ai/example",
    exports: { "./client/components/RecordScreen": "./src/client/components/RecordScreen.vue" },
    jskit: { metadata: { ui: { removedProps: { RecordScreen: { pluralTitle: "The Up arrow names the list." } } } } }
  };
  assert.doesNotThrow(() => validateRemovedProps(packageJson));
  packageJson.jskit.metadata.ui.removedProps.RecordScreen.backLabel = " ";
  assert.throws(() => validateRemovedProps(packageJson), /removedProps\.RecordScreen\.backLabel says nothing/u);
  packageJson.jskit.metadata.ui.removedProps = { RecordMenu: { label: "Use title." } };
  assert.throws(() => validateRemovedProps(packageJson), /lists RecordMenu, which the package does not export as \.\/client\/components\/RecordMenu/u);
});

test("kernel is always treated as shared client infrastructure", () => {
  assert.throws(
    () => validateSingletonPeerDependencies([{
      packageJson: {
        name: "@jskit-ai/example",
        dependencies: { "@jskit-ai/kernel": "0.1.2" },
        jskit: {}
      }
    }]),
    /@jskit-ai\/kernel owns shared client runtime state/u
  );
});

test("a provider entrypoint and a migration directory must stay inside their package, however the path reaches out", async () => {
  await withTempPackage(async (packageRoot) => {
    for (const entrypoint of ["src/../../outside.js", "./../outside.js", "../outside.js"]) {
      await assert.rejects(
        validateProviderList(packageRecord(packageRoot, { serverProviders: [{ entrypoint, export: "OutsideProvider" }] }), "server"),
        /@jskit-ai\/example#jskit\.runtime\.server\.providers\[0\]\.entrypoint must stay inside its package\./u,
        entrypoint
      );
    }
    for (const directory of ["db/../../m", "./..", ".."]) {
      await assert.rejects(
        validateMigrations(packageRecord(packageRoot, { migrationDirectories: [directory] }), new Map()),
        /@jskit-ai\/example migration directory must stay inside its package\./u,
        directory
      );
    }
  });
});
