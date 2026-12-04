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
 * @param {readonly string[]} [options.afterAppMigrationDirectories] the ones that run after the application's migrations/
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
  afterAppMigrationDirectories = [],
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
        ...afterAppMigrationDirectories.map((directory) => path.resolve(directory)),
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
 * The application's own `package.json#jskit.migrations.before` or `.after`: for each installed package named, the
 * application's folders whose migrations run just before (or after) that package's, as an array of folders, or as
 * `{ directories, after }` when the folders' migrations also need tables of packages that would otherwise run later
 * (`after`, as a package's own).
 * An application that had a table of its own under the name a package now uses moves the migration that created it,
 * unchanged, into a `before` folder, beside one that renames the table aside, so the package creates its own table and a
 * migration of the application's then carries the rows across. When the old migration needs the application's own tables,
 * it stays in migrations/ and the package runs after them (`jskit.migrations.afterApp`), with the copy in an `after`
 * folder.
 * A folder is the application's own: never its migrations/ or migrations/constraints/, a package's migration folder, or
 * one named twice, whose files Knex would otherwise list twice.
 * @param {"before" | "after"} side
 * @param {{ manifest: Record<string, any>, appRoot: string, migrationsDirectory: string,
 *   packageIdOf: ReadonlyMap<string, string>, installedPackageIds: ReadonlySet<string>, named: Set<string> }} context
 *   `migrationsDirectory` absolute; `packageIdOf` the package that declares each package migration directory; `named`
 *   the folders already named, shared by both sides
 * @returns {Promise<Map<string, { directories: string[], after: string[] }>>} absolute folders, by package
 */
async function appMigrationFoldersOf(side, { manifest, appRoot, migrationsDirectory, packageIdOf, installedPackageIds, named }) {
  const packagesWithMigrations = new Set(packageIdOf.values());
  const appOwnFolders = new Set([migrationsDirectory, path.join(migrationsDirectory, "constraints")]);
  const declared = manifest.jskit?.migrations?.[side];
  const folders = new Map();
  if (declared === undefined) {
    return folders;
  }
  const where = `The application's package.json#jskit.migrations.${side}`;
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
        throw new TypeError(`${where}'s after names ${packageId}, the package it runs ${side}.`);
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
    folders.set(packageId, { directories, after });
  }
  return folders;
}

/**
 * The application's own `package.json#jskit.migrations.afterApp`: the installed packages with migrations that run after
 * the application's migrations/ instead of before it.
 * @param {Record<string, any>} manifest
 * @param {ReadonlyMap<string, string>} packageIdOf
 * @returns {string[]}
 */
function appMigrationsAfterAppOf(manifest, packageIdOf) {
  const declared = manifest.jskit?.migrations?.afterApp;
  if (declared === undefined) {
    return [];
  }
  const where = "The application's package.json#jskit.migrations.afterApp";
  if (!Array.isArray(declared) || declared.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new TypeError(`${where} must be an array of package names.`);
  }
  const packagesWithMigrations = new Set(packageIdOf.values());
  const afterApp = declared.map((entry) => entry.trim());
  for (const packageId of afterApp) {
    if (!packagesWithMigrations.has(packageId)) {
      throw new Error(`${where} names ${packageId}, which is not an installed JSKIT package with migrations.`);
    }
  }
  return afterApp;
}

/**
 * The application's and the packages' migration directories in the order they run: each `jskit.migrations.before`
 * folder is ordered as a package of its own that runs after what the named package runs after and what it names, and
 * the named package runs after it. Without an `after` of its own it runs just before that package. Each
 * `jskit.migrations.after` folder runs as soon as the named package and what it names have run.
 * The packages `jskit.migrations.afterApp` names, and every package and folder that runs after one of them, run after the
 * application's migrations/ (`afterApp`), the rest before it (`beforeApp`), each in that order.
 * @param {string} appRoot
 * @param {string} migrationsDirectory the application's own migrations/, relative to appRoot
 * @returns {Promise<{ beforeApp: string[], afterApp: string[], packageDirectories: string[] }>}
 */
async function orderedMigrationDirectories(appRoot, migrationsDirectory) {
  const { pathOrder, packageIdOf, afterOf, installedPackageIds } = await packageMigrationDirectoriesOf(appRoot);
  const manifest = JSON.parse(await readFile(path.join(appRoot, "package.json"), "utf8"));
  const context = { manifest, appRoot, migrationsDirectory: path.resolve(appRoot, migrationsDirectory), packageIdOf, installedPackageIds, named: new Set() };
  const beforeOf = await appMigrationFoldersOf("before", context);
  const afterFoldersOf = await appMigrationFoldersOf("after", context);
  const afterApp = appMigrationsAfterAppOf(manifest, packageIdOf);
  const order = [...pathOrder];
  for (const [packageId, { directories, after }] of beforeOf) {
    const folderId = `the application's folders before ${packageId}`;
    afterOf.set(folderId, [...new Set([...(afterOf.get(packageId) || []), ...after])]);
    afterOf.set(packageId, [...(afterOf.get(packageId) || []), folderId]);
    for (const directory of directories) packageIdOf.set(directory, folderId);
    order.splice(order.findIndex((directory) => packageIdOf.get(directory) === packageId), 0, ...directories);
  }
  for (const [packageId, { directories, after }] of afterFoldersOf) {
    const folderId = `the application's folders after ${packageId}`;
    afterOf.set(folderId, [...new Set([packageId, ...after])]);
    for (const directory of directories) packageIdOf.set(directory, folderId);
    order.splice(order.findLastIndex((directory) => packageIdOf.get(directory) === packageId) + 1, 0, ...directories);
  }
  const directories = orderPackageMigrationDirectories(order, packageIdOf, afterOf);
  // An after folder runs as soon as what it names has run: nothing runs after a folder, so it can move up to there.
  for (const packageId of afterFoldersOf.keys()) {
    const folderId = `the application's folders after ${packageId}`;
    const folders = directories.filter((directory) => packageIdOf.get(directory) === folderId);
    const rest = directories.filter((directory) => packageIdOf.get(directory) !== folderId);
    const prerequisites = new Set(afterOf.get(folderId));
    const at = rest.findLastIndex((directory) => prerequisites.has(packageIdOf.get(directory))) + 1;
    directories.splice(0, directories.length, ...rest.slice(0, at), ...folders, ...rest.slice(at));
  }
  // What runs after a package that runs after the app's migrations runs after them too.
  const late = new Set(afterApp);
  for (let grew = late.size > 0; grew;) {
    grew = false;
    for (const [id, prerequisites] of afterOf) {
      if (!late.has(id) && prerequisites.some((prerequisite) => late.has(prerequisite))) {
        late.add(id);
        grew = true;
      }
    }
  }
  const appFolders = new Set([...beforeOf.values(), ...afterFoldersOf.values()].flatMap((entry) => entry.directories));
  return {
    beforeApp: directories.filter((directory) => !late.has(packageIdOf.get(directory))),
    afterApp: directories.filter((directory) => late.has(packageIdOf.get(directory))),
    packageDirectories: directories.filter((directory) => !appFolders.has(directory))
  };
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
  const { beforeApp, afterApp, packageDirectories } = await orderedMigrationDirectories(appRoot, options.migrationsDirectory || "migrations");
  return createKnexMigrationConfig({
    ...options,
    appRoot,
    packageMigrationDirectories: beforeApp,
    afterAppMigrationDirectories: afterApp,
    packageConstraintDirectories: await packageConstraintDirectoriesOf(packageDirectories)
  });
}

export {
  createKnexMigrationConfig,
  createKnexMigrationConfigFromApp,
  discoverPackageMigrationDirectories
};
