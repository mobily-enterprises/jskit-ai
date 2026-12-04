import { existsSync } from "node:fs";
import path from "node:path";
import { access, readFile } from "node:fs/promises";
import { discoverInstalledPackages } from "@jskit-ai/kernel/server/support";
import {
  normalizeDatabaseClient,
  toKnexClientId
} from "../shared/databaseClient.js";
import { resolveKnexConnectionFromEnvironment, resolveKnexPool } from "../shared/databaseConnection.js";
import { refuseNonTestDatabase } from "./testDatabaseGuard.js";

/**
 * The Knex configuration for migrating the database the application's environment names. In a process a test run
 * gave its databases, it refuses any other (testDatabaseGuard.js).
 * @param {object} options
 * @param {string} options.client The dialect id: "mysql2" or "pg".
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} options.environment The application's environment, such as `process.env`.
 * @param {string} [options.appRoot]
 * @param {string} [options.migrationsDirectory]
 * @param {readonly string[]} [options.packageMigrationDirectories]
 * @param {readonly string[]} [options.packageConstraintDirectories]
 */
function createKnexMigrationConfig({
  client,
  environment,
  appRoot = process.cwd(),
  migrationsDirectory = "migrations",
  // readable-check: allow dependency-default - data: a list of directory paths, not a collaborator
  packageMigrationDirectories = [],
  // readable-check: allow dependency-default - data: a list of directory paths, not a collaborator
  packageConstraintDirectories = []
}) {
  if (!environment) {
    throw new TypeError("createKnexMigrationConfig requires the application's environment, such as process.env.");
  }
  const dialectId = normalizeDatabaseClient(client);
  const resolvedMigrationsDirectory = path.resolve(appRoot, migrationsDirectory);
  // An application needs no migrations/ until it has a migration of its own (its packages may hold all its tables), and
  // no constraints/ until it has a constraint; Knex refuses a missing directory.
  const applicationConstraintsDirectory = path.join(resolvedMigrationsDirectory, "constraints");
  const pool = resolveKnexPool(dialectId, environment);
  const connection = resolveKnexConnectionFromEnvironment(environment, {
    client: dialectId,
    defaultPort: dialectId === "pg" ? 5432 : 3306,
    context: "knex migrations"
  });
  refuseNonTestDatabase(environment, connection.database);

  return {
    client: toKnexClientId(dialectId),
    connection,
    ...(pool ? { pool } : {}),
    migrations: {
      // Packages create the tables application migrations build on; package constraints
      // can then reference application tables such as users.
      directory: [
        ...packageMigrationDirectories.map((directory) => path.resolve(directory)),
        ...(existsSync(resolvedMigrationsDirectory) ? [resolvedMigrationsDirectory] : []),
        ...packageConstraintDirectories.map((directory) => path.resolve(directory)),
        ...(existsSync(applicationConstraintsDirectory) ? [applicationConstraintsDirectory] : [])
      ],
      extension: "cjs",
      sortDirsSeparately: true
    }
  };
}

async function directoryExists(directory) {
  try {
    await access(directory);
    return true;
  } catch {
    return false;
  }
}

/**
 * A package's `jskit.migrations.after`: the installed JSKIT packages whose
 * migrations its own follow, or none.
 * @param {{ packageId: string, packageMetadata: Record<string, any> }} installedPackage
 * @param {ReadonlySet<string>} installedPackageIds
 */
function migrationsAfterOf({ packageId, packageMetadata }, installedPackageIds) {
  const { directories, after: declared } = packageMetadata.migrations ?? {};
  if (declared === undefined) {
    return [];
  }
  if (directories === undefined) {
    throw new TypeError(`${packageId} package.json#jskit.migrations.after needs jskit.migrations.directories.`);
  }
  if (!Array.isArray(declared) || declared.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new TypeError(`${packageId} package.json#jskit.migrations.after must be an array of package names.`);
  }
  const after = declared.map((entry) => entry.trim());
  for (const prerequisite of after) {
    if (prerequisite === packageId) {
      throw new TypeError(`${packageId} package.json#jskit.migrations.after names the package itself.`);
    }
    if (!installedPackageIds.has(prerequisite)) {
      throw new Error(
        `${packageId} package.json#jskit.migrations.after names ${prerequisite}, which is not an installed JSKIT package.`
      );
    }
  }
  return after;
}

/**
 * Package migration directories in path order, except that a directory of a
 * package whose `jskit.migrations.after` names other packages runs after all of
 * their directories. With no `after` the path order is unchanged.
 * @param {readonly string[]} directories
 * @param {ReadonlyMap<string, string>} packageIdOf the package that declares each directory
 * @param {ReadonlyMap<string, readonly string[]>} afterOf each package's `after`
 */
function orderPackageMigrationDirectories(directories, packageIdOf, afterOf) {
  const directoriesOf = new Map();
  for (const directory of directories) {
    const packageId = packageIdOf.get(directory);
    directoriesOf.set(packageId, [...(directoriesOf.get(packageId) || []), directory]);
  }
  const ordered = [];
  const states = new Map();

  function visit(directory, ancestry) {
    const packageId = packageIdOf.get(directory);
    if (states.get(directory) === "ordered") {
      return;
    }
    if (states.get(directory) === "visiting") {
      throw new Error(`Package migrations cannot each run after the other: ${[...ancestry, packageId].join(" -> ")}.`);
    }
    states.set(directory, "visiting");
    for (const prerequisite of afterOf.get(packageId) || []) {
      for (const prerequisiteDirectory of directoriesOf.get(prerequisite) || []) {
        visit(prerequisiteDirectory, [...ancestry, packageId]);
      }
    }
    states.set(directory, "ordered");
    ordered.push(directory);
  }

  for (const directory of directories) {
    visit(directory, []);
  }
  return ordered;
}

/**
 * The installed packages' migration directories in path order, the package that declares each, each package's
 * `after`, and the installed package names.
 */
async function packageMigrationDirectoriesOf(appRoot) {
  const normalizedAppRoot = path.resolve(appRoot);
  const installedPackages = await discoverInstalledPackages({ appRoot: normalizedAppRoot });
  const installedPackageIds = new Set(installedPackages.map(({ packageId }) => packageId));
  const packageIdOf = new Map();
  const afterOf = new Map();

  for (const installedPackage of installedPackages) {
    const declaredDirectories = installedPackage.packageMetadata?.migrations?.directories;
    afterOf.set(installedPackage.packageId, migrationsAfterOf(installedPackage, installedPackageIds));
    if (typeof declaredDirectories === "undefined") {
      continue;
    }
    if (!Array.isArray(declaredDirectories) || declaredDirectories.length < 1) {
      throw new TypeError(
        `${installedPackage.packageId} package.json#jskit.migrations.directories must be a non-empty array.`
      );
    }

    for (const declaredDirectory of declaredDirectories) {
      const relativeDirectory = String(declaredDirectory || "").trim();
      if (
        !relativeDirectory ||
        path.isAbsolute(relativeDirectory) ||
        relativeDirectory === ".." ||
        relativeDirectory.startsWith(`..${path.sep}`)
      ) {
        throw new TypeError(
          `${installedPackage.packageId} declares an invalid package migration directory: ${relativeDirectory || "<empty>"}.`
        );
      }
      const absoluteDirectory = path.resolve(installedPackage.packageRoot, relativeDirectory);
      const relativeToPackage = path.relative(installedPackage.packageRoot, absoluteDirectory);
      if (relativeToPackage.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToPackage)) {
        throw new TypeError(
          `${installedPackage.packageId} package migration directory escapes its package root: ${relativeDirectory}.`
        );
      }
      if (!(await directoryExists(absoluteDirectory))) {
        throw new Error(
          `${installedPackage.packageId} declares a missing package migration directory: ${relativeDirectory}.`
        );
      }
      if (!packageIdOf.has(absoluteDirectory)) {
        packageIdOf.set(absoluteDirectory, installedPackage.packageId);
      }
    }
  }

  const pathOrder = [...packageIdOf.keys()].sort((left, right) => left.localeCompare(right));
  return { pathOrder, packageIdOf, afterOf, installedPackageIds };
}

async function discoverPackageMigrationDirectories({ appRoot = process.cwd() } = {}) {
  const { pathOrder, packageIdOf, afterOf } = await packageMigrationDirectoriesOf(appRoot);
  return Object.freeze(orderPackageMigrationDirectories(pathOrder, packageIdOf, afterOf));
}

/**
 * The application's own `package.json#jskit.migrations.before`: for each installed package named, the application's
 * folders whose migrations run just before that package's, as an array of folders, or as `{ directories, after }` when
 * the folders' migrations also need tables of packages that would otherwise run later (`after`, as a package's own).
 * An application that had a table of its own under the name a package now uses moves the migration that created it,
 * unchanged, into such a folder, beside one that renames the table aside, so the package creates its own table and a
 * migration of the application's then carries the rows across.
 * A folder is the application's own: never its migrations/ or migrations/constraints/, a package's migration folder, or
 * one named twice, whose files Knex would otherwise list twice.
 * @param {string} appRoot
 * @param {string} migrationsDirectory the application's own migrations/, absolute
 * @param {ReadonlyMap<string, string>} packageIdOf the package that declares each package migration directory
 * @param {ReadonlySet<string>} installedPackageIds
 * @returns {Promise<Map<string, { directories: string[], after: string[] }>>} absolute folders, by package
 */
async function appMigrationsBeforeOf(appRoot, migrationsDirectory, packageIdOf, installedPackageIds) {
  const packagesWithMigrations = new Set(packageIdOf.values());
  const appOwnFolders = new Set([migrationsDirectory, path.join(migrationsDirectory, "constraints")]);
  const named = new Set();
  const manifest = JSON.parse(await readFile(path.join(appRoot, "package.json"), "utf8"));
  const declared = manifest.jskit?.migrations?.before;
  const before = new Map();
  if (declared === undefined) {
    return before;
  }
  const where = "The application's package.json#jskit.migrations.before";
  const names = (list) => Array.isArray(list) && list.every((entry) => typeof entry === "string" && entry.trim());
  const entries = declared && typeof declared === "object" && !Array.isArray(declared)
    ? Object.entries(declared).map(([packageId, entry]) => [packageId, Array.isArray(entry) ? { directories: entry } : entry])
    : null;
  if (!entries || entries.some(([, entry]) => !entry || !names(entry.directories) || (entry.after !== undefined && !names(entry.after)))) {
    throw new TypeError(`${where} must map each package name to an array of the app's folders, or to { directories, after }.`);
  }
  for (const [packageId, entry] of entries) {
    if (!packagesWithMigrations.has(packageId)) {
      throw new Error(`${where} names ${packageId}, which is not an installed JSKIT package with migrations.`);
    }
    const after = (entry.after || []).map((name) => name.trim());
    for (const prerequisite of after) {
      if (prerequisite === packageId) {
        throw new TypeError(`${where}'s after names ${packageId}, the package it runs before.`);
      }
      if (!installedPackageIds.has(prerequisite)) {
        throw new Error(`${where}'s after names ${prerequisite}, which is not an installed JSKIT package.`);
      }
    }
    const directories = [];
    for (const folder of entry.directories) {
      const directory = path.resolve(appRoot, folder.trim());
      const relative = path.relative(appRoot, directory);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new TypeError(`${where} names ${folder}, which is outside the app.`);
      }
      if (appOwnFolders.has(directory)) {
        throw new TypeError(`${where} names ${folder}, which is the app's own migrations folder; name a folder of its own.`);
      }
      if (packageIdOf.has(directory) || [...packageIdOf.keys()].some((packageDirectory) => directory.startsWith(`${packageDirectory}${path.sep}`))) {
        throw new TypeError(`${where} names ${folder}, which is a package's migrations folder.`);
      }
      if (named.has(directory)) {
        throw new TypeError(`${where} names ${folder} twice.`);
      }
      if (!(await directoryExists(directory))) {
        throw new Error(`${where} names ${folder}, which does not exist.`);
      }
      named.add(directory);
      directories.push(directory);
    }
    before.set(packageId, { directories, after });
  }
  return before;
}

/**
 * The application's and the packages' migration directories in the order they run: each `jskit.migrations.before`
 * folder is ordered as a package of its own that runs after what the named package runs after and what it names, and
 * the named package runs after it. Without an `after` of its own it runs just before that package.
 * @param {string} appRoot
 * @param {string} migrationsDirectory the application's own migrations/, relative to appRoot
 * @returns {Promise<{ directories: string[], packageDirectories: string[] }>}
 */
async function orderedMigrationDirectories(appRoot, migrationsDirectory) {
  const { pathOrder, packageIdOf, afterOf, installedPackageIds } = await packageMigrationDirectoriesOf(appRoot);
  const beforeOf = await appMigrationsBeforeOf(appRoot, path.resolve(appRoot, migrationsDirectory), packageIdOf, installedPackageIds);
  const order = [...pathOrder];
  for (const [packageId, { directories, after }] of beforeOf) {
    const folderId = `the application's folders before ${packageId}`;
    afterOf.set(folderId, [...new Set([...(afterOf.get(packageId) || []), ...after])]);
    afterOf.set(packageId, [...(afterOf.get(packageId) || []), folderId]);
    for (const directory of directories) packageIdOf.set(directory, folderId);
    order.splice(order.findIndex((directory) => packageIdOf.get(directory) === packageId), 0, ...directories);
  }
  const directories = orderPackageMigrationDirectories(order, packageIdOf, afterOf);
  const appFolders = new Set([...beforeOf.values()].flatMap((entry) => entry.directories));
  return { directories, packageDirectories: directories.filter((directory) => !appFolders.has(directory)) };
}

/**
 * A package's migration directory may hold a constraints/ subdirectory; it runs after the
 * application's migrations/, like the application's own migrations/constraints/.
 * @param {readonly string[]} packageMigrationDirectories
 */
async function packageConstraintDirectoriesOf(packageMigrationDirectories) {
  const directories = [];
  for (const directory of packageMigrationDirectories) {
    const constraintsDirectory = path.join(directory, "constraints");
    if (await directoryExists(constraintsDirectory)) {
      directories.push(constraintsDirectory);
    }
  }
  return Object.freeze(directories);
}

/**
 * The Knex migration configuration of an application: its own migrations and those of every
 * installed JSKIT package that declares some.
 * @param {Omit<Parameters<typeof createKnexMigrationConfig>[0],
 *   "packageMigrationDirectories" | "packageConstraintDirectories">} options
 */
async function createKnexMigrationConfigFromApp(options) {
  const appRoot = path.resolve(options.appRoot || process.cwd());
  const { directories, packageDirectories } = await orderedMigrationDirectories(appRoot, options.migrationsDirectory || "migrations");
  return createKnexMigrationConfig({
    ...options,
    appRoot,
    packageMigrationDirectories: directories,
    packageConstraintDirectories: await packageConstraintDirectoriesOf(packageDirectories)
  });
}

export {
  createKnexMigrationConfig,
  createKnexMigrationConfigFromApp,
  discoverPackageMigrationDirectories
};
