import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdtemp, readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { list } from "tar";

const execute = promisify(execFile);

// The environment of every npm the release starts: `env` with npm's update notifier off. Each pack's new --cache holds
// no record of an earlier update check, so every npm would otherwise ask the registry for a newer npm.
function npmEnvironment(env = process.env) {
  return { ...env, npm_config_update_notifier: "false" };
}

async function npmJson(args, { cwd, env = process.env, allowMissing = false } = {}) {
  let stdout;
  try {
    ({ stdout } = await execute("npm", args, {
      cwd, env: npmEnvironment(env), encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 120_000
    }));
  } catch (error) {
    let detail;
    try { detail = JSON.parse(error.stdout || ""); } catch { /* npm did not return JSON. */ }
    if (allowMissing && error.code === 1 && detail?.error?.code === "E404") return null;
    throw new Error(`npm ${args[0]} failed (${detail?.error?.code || error.code}). Registry state is unknown.`, { cause: error });
  }
  try {
    const value = JSON.parse(stdout);
    if (value === null) throw new Error("Missing JSON value.");
    return value;
  }
  catch { throw new Error(`npm ${args[0]} returned invalid JSON. Registry state is unknown.`); }
}

function matchesIntegrity(bytes, integrity) {
  for (const algorithm of ["sha512", "sha384", "sha256", "sha1"]) {
    const hashes = String(integrity || "").split(/\s+/u)
      .filter(value => value.startsWith(`${algorithm}-`))
      .map(value => value.slice(algorithm.length + 1));
    if (hashes.length) {
      const actual = createHash(algorithm).update(bytes).digest("base64");
      return hashes.includes(actual);
    }
  }
  throw new Error("Registry metadata has no supported tarball integrity hash.");
}

async function archiveContents(file) {
  const contents = new Map();
  let invalid = "";
  await list({
    file, strict: true,
    // tar 8 awaits onEntry before it reads the next entry, so the body is read here.
    async onEntry(entry) {
      if (entry.type === "Directory") return;
      const name = entry.path.replace(/^\.\//u, "");
      if (!name.startsWith("package/") || name.split("/").includes("..") || contents.has(name)) {
        invalid = `Invalid or duplicate package archive path: ${name}`;
        return;
      }
      const type = entry.type === "OldFile" ? "File" : entry.type;
      if (!["File", "SymbolicLink", "Link"].includes(type)) {
        invalid = `Unsupported package archive entry: ${name} (${type})`;
        return;
      }
      const hash = createHash("sha512");
      for await (const chunk of entry.body) hash.update(chunk);
      contents.set(name, { type, mode: entry.mode & 0o7777, link: entry.linkpath || "", hash: hash.digest("base64") });
    }
  });
  if (invalid) throw new Error(invalid);
  if (!contents.has("package/package.json")) throw new Error("Package archive has no package.json.");
  return contents;
}

async function archiveManifest(file) {
  let contents = "";
  await list({
    file, strict: true,
    async onEntry(entry) {
      if (entry.path.replace(/^\.\//u, "") === "package/package.json") contents = await entry.text();
    }
  });
  try { return JSON.parse(contents); } catch { throw new Error(`${file}: package archive has no readable package.json.`); }
}

// A package whose published artifact is not plain `npm pack` output declares
// `jskitRelease.pack`: a command run in the package directory that prints the
// tarball path (or JSON {"tarball": path}) as its last stdout line. Its other
// output is forwarded to stderr.
async function runPackCommand(record, env) {
  const command = String(record.packageJson.jskitRelease?.pack || "");
  const output = await new Promise((resolve, reject) => {
    const child = spawn(command, { cwd: record.dir, env, shell: true, stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += chunk; process.stderr.write(chunk); });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(stdout)
      : reject(new Error(`${record.name}: pack command \`${command}\` failed (code=${code}).`)));
  });
  const line = output.trim().split("\n").at(-1)?.trim() || "";
  let tarball = line;
  try {
    const value = JSON.parse(line);
    tarball = typeof value === "string" ? value : value?.tarball;
  } catch { /* A plain path. */ }
  if (!tarball) throw new Error(`${record.name}: pack command \`${command}\` printed no tarball path.`);
  return path.resolve(record.dir, tarball);
}

// Registry reads (lookups and downloads) and uploads run this many at a time; npm processes beyond it only queue at the
// registry.
const REGISTRY_CONCURRENCY = 8;

// Runs `work` on each item, at most `limit` at a time, and returns the results in the items' order. After a failure no
// further item starts; the in-flight ones finish and the failure of the earliest item is thrown.
async function inParallel(items, work, limit = REGISTRY_CONCURRENCY) {
  const results = new Array(items.length);
  const failures = [];
  let next = 0;
  async function worker() {
    while (next < items.length && !failures.length) {
      const index = next++;
      try { results[index] = await work(items[index], index); } catch (error) { failures.push({ index, error }); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failures.length) throw failures.sort((left, right) => left.index - right.index)[0].error;
  return results;
}

// A file's mode as Git records it, and as a release packs it: 755 when its owner may run it, else 644, whatever the
// checkout's umask made it (a Vibe64 session's 0007 leaves files 640).
function gitMode(mode) {
  return mode & 0o100 ? 0o755 : 0o644;
}

// A file's state as snapshots record it: a link's target, or a file's Git mode and SHA-512.
async function fileState(file) {
  const info = await lstat(file);
  return info.isSymbolicLink() ? `link:${await readlink(file)}`
    : `${gitMode(info.mode)}:${createHash("sha512").update(await readFile(file)).digest("base64")}`;
}

// Gives every file under `root` (its installed dependencies and Git's own files left out) its Git mode, so a pack of
// a staged copy holds the modes Git records.
async function withGitModes(root) {
  for (const name of await listFiles(root, "", [])) {
    const file = path.join(root, name);
    const info = await lstat(file);
    if (info.isFile() && (info.mode & 0o7777) !== gitMode(info.mode)) await chmod(file, gitMode(info.mode));
  }
}

/**
 * Refuses a tarball holding a file whose mode is not one Git records (644, or 755 for an executable): a package
 * packed from a checkout with another umask would publish files others cannot read.
 * @param {string} tarball
 * @param {string} spec The package and version, for the refusal.
 */
async function assertGitModes(tarball, spec) {
  for (const [name, entry] of await archiveContents(tarball)) {
    if (entry.type !== "SymbolicLink" && ![0o644, 0o755].includes(entry.mode)) {
      throw new Error(`${spec}: ${name} would be published with mode ${entry.mode.toString(8)}, not 644 or 755. Publish from ` +
        "the release preparation (jskit-release publish prepares and packs it), or give the checkout's files Git's modes.");
    }
  }
}

// Directory snapshots invalidate only invocation-local pack reuse. Equality with
// npm still comes from the actual package archive, never this source snapshot.
// The tree is listed first, then its files are read and hashed eight at a time: the same snapshot, in the same order,
// without waiting on one file's read before the next starts.
async function snapshotFiles(root) {
  const names = await listFiles(root, "", []);
  const states = await inParallel(names, name => fileState(path.join(root, name)), 8);
  return new Map(names.map((name, index) => [name, states[index]]));
}

async function listFiles(root, relative, names) {
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) await listFiles(root, name, names);
    else names.push(name);
  }
  return names;
}

function sameSnapshot(left, right) {
  return left.size === right.size && [...left].every(([name, value]) => right.get(name) === value);
}

// `gitModes`: the packages are in a staged copy, whose files are given their Git modes before each pack.
// The subpaths a package.json `exports` field declares: its keys when they are subpaths, "." for a single export.
function exportSubpaths(manifest) {
  const { exports } = manifest;
  if (exports === undefined || exports === null) return [];
  const keys = typeof exports === "object" && !Array.isArray(exports) ? Object.keys(exports) : [];
  return keys.some(key => key.startsWith(".")) ? keys : ["."];
}

// What a package's new contents take from the consumers of its published version, which only its next line may
// release (each package archive's `contents` and `manifest`): the `exports` subpaths the published package.json
// declares and the new one does not, and the files it adds under a migrations directory it declares (package.json
// `jskit.migrations.directories`, or `migrations`). A named export removed inside a module is not seen here.
function contractChanges(published, candidate) {
  const kept = new Set(exportSubpaths(candidate.manifest));
  const removedExports = exportSubpaths(published.manifest).filter(subpath => !kept.has(subpath));
  const directories = candidate.manifest.jskit?.migrations?.directories ?? ["migrations"];
  const prefixes = directories.map(directory => `package/${String(directory).replace(/^\.\//u, "").replace(/\/+$/u, "")}/`);
  const addedMigrations = [...candidate.contents.keys()]
    .filter(name => !published.contents.has(name) && prefixes.some(prefix => name.startsWith(prefix)))
    .map(name => name.slice("package/".length)).sort();
  return { removedExports, addedMigrations };
}

function createPublicationInspection({ directory, registry, configPath = "", env = process.env, gitModes = false }) {
  const registryArgs = ["--registry", registry, "--workspaces=false", "--cache", path.join(directory, "npm-cache"), "--offline=false"];
  if (configPath) registryArgs.push("--userconfig", configPath);
  const metadata = new Map();
  // The packages whose version history (versions()) npm answered with E404: it has no version of them, so version()
  // answers for each without asking again (npm reads an exact version from that same package document).
  const absent = new Set();
  const published = new Map();
  const candidates = new Map();
  const stats = { packed: 0, lookups: 0, downloaded: 0, packReused: 0, metadataReused: 0, downloadReused: 0, packMs: 0, lookupMs: 0, downloadMs: 0 };

  async function version(record, selectedVersion = record.packageJson.version) {
    const spec = `${record.name}@${selectedVersion}`;
    if (metadata.has(spec)) { stats.metadataReused++; return metadata.get(spec); }
    if (absent.has(record.name)) { stats.metadataReused++; return null; }
    stats.lookups++;
    const started = performance.now();
    let value = await npmJson(["view", spec, "--json", "--prefer-online", ...registryArgs], {
      cwd: record.dir, env, allowMissing: true
    });
    stats.lookupMs += performance.now() - started;
    if (Array.isArray(value) && value.length === 1) [value] = value;
    if (value !== null && (value?.name !== record.name || value?.version !== selectedVersion || !value?.dist?.integrity || !value?.dist?.tarball)) {
      throw new Error(`${spec}: registry returned invalid version metadata.`);
    }
    metadata.set(spec, value);
    return value;
  }

  async function versions(record) {
    stats.lookups++;
    const started = performance.now();
    const value = await npmJson(["view", record.name, "--json", "--prefer-online", ...registryArgs], {
      cwd: record.dir, env, allowMissing: true
    });
    stats.lookupMs += performance.now() - started;
    if (value === null) absent.add(record.name);
    const result = value === null ? [] : value.versions;
    if (!Array.isArray(result) || result.some(item => typeof item !== "string" || !/^\d+\.\d+\.\d+(?:[-+].+)?$/u.test(item))) {
      throw new Error(`${record.name}: registry returned invalid version history.`);
    }
    // The response carries a mutable tag's version, but reuse is keyed by its
    // exact immutable identity. Current versions not in that response are read
    // explicitly by version(); latest is never the comparison baseline.
    if (value !== null) {
      if (value.name !== record.name || !result.includes(value.version) || !value.dist?.integrity || !value.dist?.tarball) {
        throw new Error(`${record.name}: registry returned invalid package metadata.`);
      }
      metadata.set(`${record.name}@${value.version}`, value);
    }
    return result;
  }

  // The files npm reports it packed, by their paths in the package's directory; null when it reports none.
  function packedFiles(packed) {
    return Array.isArray(packed?.files) ? new Set(packed.files.map(entry => String(entry?.path || ""))) : null;
  }

  function packedRecord(packed, record, destination) {
    const candidate = packed?.[0];
    if (packed?.length !== 1 || candidate?.name !== record.name || candidate?.version !== record.packageJson.version ||
        !candidate.filename || path.basename(candidate.filename) !== candidate.filename) {
      throw new Error(`${record.name}@${record.packageJson.version}: npm pack returned an unexpected package.`);
    }
    return path.join(destination, candidate.filename);
  }

  async function pack(record) {
    if (gitModes) await withGitModes(record.dir);
    const snapshot = await snapshotFiles(record.dir);
    const previous = candidates.get(record.dir);
    if (previous && sameSnapshot(previous.snapshot, snapshot)) {
      // A tarball packAll() just made is this package's first use of it, not a reuse.
      if (previous.batched) previous.batched = false;
      else stats.packReused++;
      return previous.tarball;
    }
    const destination = await mkdtemp(path.join(directory, "candidate-"));
    const started = performance.now();
    let tarball;
    let files = null;
    if (record.packageJson.jskitRelease?.pack) {
      const built = await runPackCommand(record, env);
      const manifest = await archiveManifest(built);
      tarball = packedRecord([{ name: manifest.name, version: manifest.version, filename: path.basename(built) }], record, destination);
      await copyFile(built, tarball);
    } else {
      const packed = await npmJson(["pack", "--json", "--pack-destination", destination, ...registryArgs], { cwd: record.dir, env });
      tarball = packedRecord(packed, record, destination);
      files = packedFiles(packed[0]);
    }
    stats.packMs += performance.now() - started;
    stats.packed++;
    candidates.set(record.dir, { snapshot: await snapshotFiles(record.dir), tarball, files });
    return tarball;
  }

  // Packs, in one npm process, each of `records` whose files changed since its last pack, so a release starts npm
  // once per pass instead of once per package, and pack() then returns those tarballs. npm packs a named directory
  // as it packs its working directory. A package with its own pack command keeps it, in pack().
  async function packAll(records) {
    const pending = [];
    for (const record of records) {
      if (record.packageJson.jskitRelease?.pack) continue;
      if (gitModes) await withGitModes(record.dir);
      const previous = candidates.get(record.dir);
      if (!previous || !sameSnapshot(previous.snapshot, await snapshotFiles(record.dir))) pending.push(record);
    }
    if (pending.length < 2) return;
    const destination = await mkdtemp(path.join(directory, "candidate-"));
    const started = performance.now();
    const packed = await npmJson(["pack", "--json", "--pack-destination", destination, ...registryArgs,
      ...pending.map(record => record.dir)], { cwd: pending[0].dir, env });
    if (!Array.isArray(packed) || packed.length !== pending.length) {
      throw new Error(`npm pack returned ${Array.isArray(packed) ? packed.length : "no"} packages for ${pending.length}.`);
    }
    stats.packMs += performance.now() - started;
    for (const [index, record] of pending.entries()) {
      stats.packed++;
      candidates.set(record.dir, {
        snapshot: await snapshotFiles(record.dir), tarball: packedRecord([packed[index]], record, destination),
        files: packedFiles(packed[index]), batched: true
      });
    }
  }

  async function compare(record, tarball) {
    const spec = `${record.name}@${record.packageJson.version}`;
    const value = await version(record);
    if (value === null) return { state: "publish", difference: "" };
    if (matchesIntegrity(await readFile(tarball), value.dist.integrity)) return matched(record, tarball, spec);
    let baseline = published.get(spec);
    if (!baseline) {
      const destination = await mkdtemp(path.join(directory, "published-"));
      const started = performance.now();
      const downloaded = await npmJson([
        "pack", value.dist.tarball, "--json", "--ignore-scripts", "--prefer-online",
        "--pack-destination", destination, ...registryArgs
      ], { cwd: record.dir, env });
      const file = packedRecord(downloaded, record, destination);
      if (!matchesIntegrity(await readFile(file), value.dist.integrity)) {
        throw new Error(`${spec}: downloaded tarball does not match registry integrity.`);
      }
      baseline = { contents: await archiveContents(file), manifest: await archiveManifest(file) };
      published.set(spec, baseline);
      stats.downloadMs += performance.now() - started;
      stats.downloaded++;
    } else stats.downloadReused++;
    const candidate = { contents: await archiveContents(tarball) };
    const difference = [...new Set([...candidate.contents.keys(), ...baseline.contents.keys()])].sort()
      .find(name => JSON.stringify(candidate.contents.get(name)) !== JSON.stringify(baseline.contents.get(name))) || "";
    if (!difference) return matched(record, tarball, spec);
    candidate.manifest = await archiveManifest(tarball);
    return { state: "conflict", difference, ...contractChanges(baseline, candidate) };
  }

  // A comparison that found `tarball` holds what npm has for `spec`: its pack remembers that, for pinDifference().
  function matched(record, tarball, spec) {
    const candidate = candidates.get(record.dir);
    if (candidate?.tarball === tarball) candidate.matches = spec;
    return { state: "skip", difference: "" };
  }

  // What the package's next pack would differ in from what npm has for its current version, told without packing it
  // again, or "" when that needs a pack: its last pack held exactly what npm has (compare() found it so), and since then
  // only files of `rewritten` (the files a release rewrote, by path: the package.json files whose pins it moved and the
  // files its prepare command regenerated) changed, each of them still there and at least one of them a file that pack
  // held. That file's new contents or mode then differ from the published ones, so the package differs from npm, at
  // that file or at another of `rewritten`. A package with its own pack command reports no files, so it is packed.
  async function pinDifference(record, rewritten) {
    const candidate = candidates.get(record.dir);
    if (!candidate?.files || candidate.matches !== `${record.name}@${record.packageJson.version}`) return "";
    if (gitModes) await withGitModes(record.dir);
    const snapshot = await snapshotFiles(record.dir);
    const changed = [...new Set([...candidate.snapshot.keys(), ...snapshot.keys()])]
      .filter(name => candidate.snapshot.get(name) !== snapshot.get(name)).sort();
    if (!changed.length || changed.some(name => !candidate.snapshot.has(name) || !snapshot.has(name) ||
        !rewritten.has(path.join(record.dir, name)))) return "";
    const packed = changed.find(name => candidate.files.has(name.split(path.sep).join("/")));
    return packed ? `package/${packed.split(path.sep).join("/")}` : "";
  }

  // What the registry serves for a package now: its versions and the version its latest tag names, read through a new
  // cache each time, since a cached package list can predate a release.
  async function serving(name) {
    const fresh = registryArgs.map((arg, index) => registryArgs[index - 1] === "--cache" ? `${arg}-${++servingReads}` : arg);
    const value = await npmJson(["view", name, "--json", "--prefer-online", ...fresh], { cwd: directory, env, allowMissing: true });
    return { versions: Array.isArray(value?.versions) ? value.versions : [], latest: value?.["dist-tags"]?.latest ?? null };
  }
  let servingReads = 0;

  return { version, versions, pack, packAll, compare, pinDifference, serving, stats };
}

// Each record's tarball, checked against npm: `tarballs` (package name -> file) supplies ones already packed from
// exactly these files, and the others are packed here. Packing runs one package at a time (a pack command builds in
// the shared tree); the registry comparisons run several at a time. `packUnpublished: false` (a preparation, which
// uploads nothing) packs only the packages whose version npm has, the ones a tarball is compared for: a version npm
// lacks is published whatever its tarball holds, and its entry's tarball is null.
async function planPublication(records, options) {
  const inspection = options.inspection || createPublicationInspection(options);
  const tarballs = options.tarballs || new Map();
  const unpublished = new Set();
  if (options.packUnpublished === false) {
    const metadata = await inParallel(records, record => inspection.version(record));
    for (const [index, record] of records.entries()) if (metadata[index] === null) unpublished.add(record);
  }
  const packing = records.filter(record => !unpublished.has(record));
  await inspection.packAll(packing.filter(record => !tarballs.has(record.name)));
  const packed = [];
  for (const record of records) packed.push(unpublished.has(record) ? null : tarballs.get(record.name) ?? await inspection.pack(record));
  const compared = await inParallel(records, (record, index) => unpublished.has(record)
    ? { state: "publish", difference: "" } : inspection.compare(record, packed[index]));
  const plan = [];
  for (const [index, record] of records.entries()) {
    const { state, difference } = compared[index];
    const { name, version } = record.packageJson;
    if (state === "conflict") throw new Error(`${name}@${version}: published contents differ at ${difference}. Prepare a new version.`);
    plan.push({ name, version, tarball: packed[index], state });
    if (options.report !== false) process.stdout.write(`${state === "skip" ? "Skip matching release" : "Publish new release"}: ${name}@${version}\n`);
  }
  return plan;
}

export { REGISTRY_CONCURRENCY, assertGitModes, createPublicationInspection, fileState, inParallel, npmEnvironment, planPublication, snapshotFiles };
