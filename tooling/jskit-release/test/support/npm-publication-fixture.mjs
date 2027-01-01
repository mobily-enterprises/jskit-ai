import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { create } from "tar";
import { runGenerators } from "../../../../scripts/check-generated-files.mjs";
import { testEnvironment } from "./environment.mjs";

// The fixture is a checkout made under umask 0022, as on CI, whatever the umask the tests start under: every file the
// tests, npm and the release CLI write is 644 (755 for an executable), and the tarballs the fixture publishes as the
// registry's baseline hold the modes a release publishes. Under a Vibe64 session's 0007 they held 640, so every
// unchanged package differed from its baseline in mode alone. The tests of a checkout made under 0007 make one
// themselves (release-pack-modes.test.mjs).
process.umask(0o022);

const realNpm = execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim();
// Every real npm the tests start (here, and the fake npm's handoff below) runs without its update notifier: a pack with
// a new --cache has no record of an earlier check, so npm would reach for its registry, a service outside the machine.
const UPDATE_NOTIFIER_OFF = { npm_config_update_notifier: "false" };
// The real npm the fixture packs with gets a test-only environment (support/environment.mjs) whose HOME is a folder of
// this process's own, so no maintainer's ~/.npmrc, token or registry setting reaches it.
const npmHome = mkdtempSync(path.join(tmpdir(), "npm-publication-home-"));
process.once("exit", () => rmSync(npmHome, { recursive: true, force: true }));
const npmEnv = testEnvironment(npmHome, UPDATE_NOTIFIER_OFF);

// The JSKIT repository root supplies the generators its prepare command runs.
const sourceRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const releaseBin = fileURLToPath(new URL("../../bin/jskit-release.mjs", import.meta.url));

// The fixture's two packages: their names, directories and manifests.
function fixturePackages(publisher, repo) {
  const packages = publisher === "file-linked"
    ? [{ name: "tool-compiler", dir: repo }, { name: "tool-stack", dir: path.join(repo, "packages/tool-stack") }]
    : [{ name: "@jskit-ai/a", dir: path.join(repo, "packages/a") }, { name: "@jskit-ai/b", dir: path.join(repo, "packages/b") }];
  for (const [index, record] of packages.entries()) {
    record.packageJson = { name: record.name, version: "1.0.0", files: ["index.js"],
      ...(publisher === "jskit" && index === 1 ? { dependencies: { "@jskit-ai/a": "1.0.0" } } : {}),
      // File-linked shape: the root package reaches the second one only through `file:`.
      ...(publisher === "file-linked" && index === 0 ? { devDependencies: { "tool-stack": "file:packages/tool-stack" } } : {}) };
  }
  return packages;
}

// The lockfile npm would write for the repository's manifests, written without npm.
async function syncLockfileOf(repo, packages) {
  const lock = { name: "release-fixture", lockfileVersion: 3, packages: {} };
  for (const file of [path.join(repo, "package.json"), ...packages.map(record => path.join(record.dir, "package.json"))]) {
    const manifest = JSON.parse(await readFile(file, "utf8"));
    lock.packages[path.relative(repo, path.dirname(file)).split(path.sep).join("/")] = Object.fromEntries(
      ["version", "dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
        .filter(key => manifest[key] !== undefined).map(key => [key, manifest[key]])
    );
  }
  await writeFile(path.join(repo, "package-lock.json"), JSON.stringify(lock) + "\n");
}

// A fixture made once per test process, by `make` in its own directory with the real generators and Git, that each
// test copies (copyFixtureTemplate): no test writes into it. It is removed when the process exits.
const templates = new Map();

function fixtureTemplate(key, make) {
  if (!templates.has(key)) {
    templates.set(key, (async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "npm-publication-template-"));
      process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
      await make(directory);
      return directory;
    })());
  }
  return templates.get(key);
}

// Copies a template into `directory`, each of its Git repositories (`origins`: repository -> its origin, both relative
// to the template) pushing to its own copy of its origin. The origin's path is the only path of the template a
// repository's Git directory holds: the template's repositories are made with git init, never cloned or linked. One cp
// process copies it (links as links, modes kept) in a few milliseconds, where fs.cp took as long as making the fixture.
// The first copy of each template is checked: its repositories are clean, and none of its files names the template.
const checkedTemplates = new Set();

async function copyFixtureTemplate(template, directory, origins) {
  execFileSync("cp", ["-RPp", `${template}/.`, directory], { stdio: "pipe" });
  for (const [repo, origin] of Object.entries(origins)) {
    const gitConfig = path.join(directory, repo, ".git", "config");
    const config = await readFile(gitConfig, "utf8");
    const url = `\turl = ${path.join(template, origin)}\n`;
    if (config.split(url).length !== 2) throw new Error(`${gitConfig} does not name its template origin once.`);
    await writeFile(gitConfig, config.replace(url, `\turl = ${path.join(directory, origin)}\n`));
  }
  if (checkedTemplates.has(template)) return;
  checkedTemplates.add(template);
  for (const repo of Object.keys(origins)) {
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: path.join(directory, repo), encoding: "utf8" });
    if (status) throw new Error(`The copy of ${template} at ${directory} is not clean:\n${status}`);
  }
  const naming = await filesHolding(directory, template);
  if (naming.length) throw new Error(`The copy of ${template} at ${directory} names it in ${naming.join(", ")}.`);
}

// The files under `directory` (links not followed) that hold `text`.
async function filesHolding(directory, text) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await filesHolding(file, text));
    else if (entry.isFile() && (await readFile(file)).includes(text)) found.push(file);
  }
  return found;
}

// Copies a file of the JSKIT checkout into the fixture with the mode Git records for it (755 when its owner may run it,
// else 644), as a clone made on CI has it: copyFile keeps the source file's own mode, and a file this checkout wrote
// under a Vibe64 session's umask 0007 is 660, which npm packs as 640 into the fixture's baseline.
async function copySourceFile(from, to) {
  await copyFile(from, to);
  await chmod(to, statSync(from).mode & 0o100 ? 0o755 : 0o644);
}

async function makePublicationTemplate(publisher, directory) {
  const repo = path.join(directory, "repo");
  const tools = path.join(directory, "tools");
  await mkdir(path.join(repo, "scripts"), { recursive: true });
  await mkdir(path.join(repo, "tooling"));
  await mkdir(tools);
  for (const file of ["agent-docs-outputs.mjs", "agent-docs-source-symbols.mjs", "check-generated-files.mjs", "check-generated-reference-paths.mjs", "build-agent-docs.mjs"]) {
    await copySourceFile(path.join(sourceRoot, "scripts", file), path.join(repo, "scripts", file));
  }
  if (publisher === "jskit") {
    // Its prepare command's generators import JSKIT's own dependencies.
    await symlink(path.join(sourceRoot, "node_modules"), path.join(repo, "node_modules"), "dir");
  } else {
    // The file-linked root has the tree npm installs for it: its file: dependency's link. (npm pack reads a root
    // package's installed tree, so JSKIT's whole one made each pack of it take seconds.)
    await mkdir(path.join(repo, "node_modules"));
    await symlink("../packages/tool-stack", path.join(repo, "node_modules", "tool-stack"), "dir");
  }
  await writeFile(path.join(repo, ".gitignore"), "node_modules\n");
  const packages = fixturePackages(publisher, repo);
  if (publisher === "jskit") {
    await writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "release-fixture", private: true, workspaces: ["packages/*", "tooling/*"],
      jskitRelease: { prepare: "node ./scripts/check-generated-files.mjs --regenerate", nestedManifests: ["patterns", "examples"] } }) + "\n");
  }
  for (const record of packages) {
    await mkdir(record.dir, { recursive: true });
    await writeFile(path.join(record.dir, "package.json"), JSON.stringify(record.packageJson) + "\n");
    await writeFile(path.join(record.dir, "index.js"), "export const value = 1;\n");
  }
  const catalogScripts = path.join(repo, "tooling/jskit-catalog/scripts");
  await mkdir(catalogScripts, { recursive: true });
  // The catalog's generator and its writer of an app's JSKIT versions (project-packages.mjs, with the Capacitor
  // refusal it applies, capacitor.mjs), which a pin runs.
  for (const file of ["build-catalog.mjs", "capacitor.mjs", "files.mjs", "framework-packages.mjs", "pattern-assets.mjs",
    "project-install.mjs", "project-manifests.mjs", "project-migrations.mjs", "project-packages.mjs"]) {
    await copySourceFile(path.join(sourceRoot, "tooling/jskit-catalog/scripts", file), path.join(catalogScripts, file));
  }
  await mkdir(path.join(repo, "packages/kernel/shared"), { recursive: true });
  await mkdir(path.join(repo, "packages/agent-docs/site/guide"), { recursive: true });
  await mkdir(path.join(repo, "packages/agent-docs/heuristics"), { recursive: true });
  if (publisher === "jskit") runGenerators(repo, { quiet: true });
  await syncLockfileOf(repo, packages);
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "--initial-branch=main");
  git("config", "user.email", "release-test@example.invalid");
  git("config", "user.name", "Release test");
  git("config", "commit.gpgsign", "false");
  // The checkout runs the hooks a test writes into .git/hooks, whatever core.hooksPath a machine's git configuration
  // sets. The path is relative (Git runs a repository's hooks from its top level), so each copy's names its own hooks.
  git("config", "core.hooksPath", ".git/hooks");
  git("add", ".");
  git("commit", "-m", "Release fixture");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", path.join(directory, "origin.git")], { stdio: "pipe" });
  git("remote", "add", "origin", path.join(directory, "origin.git"));
  git("push", "origin", "main");
  await writeFile(path.join(tools, "npm"), `#!${process.execPath}
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const args=process.argv.slice(2);
// The npm version a trusted publish checks (RELEASE_TEST_NPM_VERSION), answered before any log: it is no registry call.
if(args[0]==='--version'){console.log(process.env.RELEASE_TEST_NPM_VERSION||'11.20.0');process.exit(0);}
const config=args.includes('--userconfig')?args[args.indexOf('--userconfig')+1]:null;
const entry={args,cwd:process.cwd(),config,pid:process.pid,start:Date.now(),updateNotifier:process.env.npm_config_update_notifier??null,
  authEnv:Boolean(process.env.NPM_TOKEN||process.env.NODE_AUTH_TOKEN)};
if(config){entry.mode=fs.statSync(config).mode&0o777;entry.tokenPresent=Boolean(process.env.NPM_TOKEN);}
if(args[0]==='install'&&fs.existsSync('package-lock.json'))entry.lockKeys=Object.keys(JSON.parse(fs.readFileSync('package-lock.json','utf8')).packages||{});
if(args[0]==='publish')entry.integrity='sha512-'+crypto.createHash('sha512').update(fs.readFileSync(args[1])).digest('base64');
fs.appendFileSync(process.env.RELEASE_TEST_LOG,JSON.stringify(entry)+'\\n');
if(args[0]==='install'&&Number(process.env.RELEASE_TEST_INSTALL_FAILURES||0)>=fs.readFileSync(process.env.RELEASE_TEST_LOG,'utf8').trim().split('\\n').filter(line=>JSON.parse(line).args[0]==='install').length){
  console.error('npm error code ETARGET');process.exit(1);
}
// RELEASE_TEST_REFUSE_TOKEN: npm refuses the NPM_TOKEN the release wrote into its --userconfig for whoami and an
// upload, as for a package whose publishing access disallows tokens; public reads still answer, and so does the
// maintainer's own login.
if(process.env.RELEASE_TEST_REFUSE_TOKEN&&args.includes('--userconfig')&&['whoami','publish'].includes(args[0])){
  console.error('npm error code E401');console.error('npm error 401 Unauthorized - GET https://registry.npmjs.org/-/whoami');process.exit(1);
}
if(process.env.RELEASE_TEST_FAIL===args[0]){
  console.log(JSON.stringify({error:{code:process.env.RELEASE_TEST_CODE||'E503'}}));process.exit(1);
}
const registry=JSON.parse(fs.readFileSync(process.env.RELEASE_TEST_REGISTRY,'utf8'));
// Every call reads the registry above without the upload lock, while uploads run at once: a write replaces the file
// whole (a rename), so a reader never meets the empty file writeFileSync leaves while it writes.
function saveRegistry(){
  const next=process.env.RELEASE_TEST_REGISTRY+'.'+process.pid;
  fs.writeFileSync(next,JSON.stringify(registry));fs.renameSync(next,process.env.RELEASE_TEST_REGISTRY);
}
// A registry call of a kind the test measures (RELEASE_TEST_DELAYED_CALLS: view for a lookup, download, publish for an
// upload) takes this long, and its end is logged beside its start, so a test can see how many ran at once.
const kind=args[0]==='pack'?(args[1].startsWith('--')?'pack':'download'):args[0];
if(process.env.RELEASE_TEST_REGISTRY_DELAY_MS&&String(process.env.RELEASE_TEST_DELAYED_CALLS).split(',').includes(kind)){
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Number(process.env.RELEASE_TEST_REGISTRY_DELAY_MS));
  fs.appendFileSync(process.env.RELEASE_TEST_LOG+'.ends',JSON.stringify({pid:process.pid,start:entry.start,end:Date.now()})+'\\n');
}
// Dist-tags per package; a package without any has the last version registered as latest. A hidden version is one a
// stale registry does not serve yet: it is in neither the version list nor a tag.
const hidden=process.env.RELEASE_TEST_HIDE_VERSION;
const tagsOf=name=>((registry['#tags']||{})[name]);
function setTag(name,tag,version){(registry['#tags']??={})[name]??={};registry['#tags'][name][tag]=version;}
if(args[0]==='view'){
  if(process.env.RELEASE_TEST_NULL_METADATA){console.log('null');process.exit(0);}
  if(!args[1].slice(1).includes('@')){
    const entries=Object.values(registry).filter(record=>record.name===args[1]&&record.version!==hidden);
    const versions=entries.map(record=>record.version);
    if(!versions.length){console.log(JSON.stringify({error:{code:'E404'}}));process.exit(1);}
    const tags=Object.fromEntries(Object.entries(tagsOf(args[1])||{}).filter(([,version])=>versions.includes(version)));
    tags.latest??=entries.at(-1).version;
    const record=entries.find(candidate=>candidate.version===tags.latest);
    console.log(JSON.stringify({name:record.name,version:record.version,versions,'dist-tags':tags,dist:{integrity:record.integrity,tarball:record.tarball}}));
  }else{
    const record=registry[args[1]];
    if(!record){console.log(JSON.stringify({error:{code:'E404'}}));process.exit(1);}
    console.log(JSON.stringify({name:record.name,version:record.version,dist:{integrity:record.integrity,tarball:record.tarball}}));
  }
}else if(args[0]==='pack'){
  const destination=args[args.indexOf('--pack-destination')+1];
  const remote=args[1].startsWith('--')?null:Object.values(registry).find(record=>record.tarball===args[1]);
  if(remote){
    const filename=remote.name.replace('@','').replace('/','-')+'-'+remote.version+'.tgz';
    fs.copyFileSync(remote.file,path.join(destination,filename));
    console.log(JSON.stringify([{name:remote.name,version:remote.version,filename}]));
  }else{
    const result=spawnSync(${JSON.stringify(realNpm)},args,{encoding:'utf8',env:{...process.env,...${JSON.stringify(UPDATE_NOTIFIER_OFF)}}});
    process.stdout.write(result.stdout);process.stderr.write(result.stderr);process.exitCode=result.status;
  }
}else if(args[0]==='publish'){
  // Uploads can run at once: each one numbers itself and writes the registry under a lock.
  const lock=process.env.RELEASE_TEST_REGISTRY+'.lock';
  for(;;){try{fs.mkdirSync(lock);break;}catch{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);}}
  let failed=false;
  try{
  const counter=process.env.RELEASE_TEST_REGISTRY+'.uploads';
  const number=(fs.existsSync(counter)?Number(fs.readFileSync(counter,'utf8')):0)+1;
  fs.writeFileSync(counter,String(number));
  failed=process.env.RELEASE_TEST_FAIL_UPLOAD===String(number);
  if(!failed){
  Object.assign(registry,JSON.parse(fs.readFileSync(process.env.RELEASE_TEST_REGISTRY,'utf8')));
  const metadata=JSON.parse(spawnSync('tar',['-xOf',args[1],'package/package.json'],{encoding:'utf8'}).stdout);
  const file=path.join(path.dirname(process.env.RELEASE_TEST_REGISTRY),metadata.name.replace('/','-')+'-'+metadata.version+'.tgz');
  fs.copyFileSync(args[1],file);
  registry[metadata.name+'@'+metadata.version]={name:metadata.name,version:metadata.version,file,integrity:entry.integrity,tarball:'https://registry.fixture.invalid/'+encodeURIComponent(metadata.name+'@'+metadata.version)+'.tgz'};
  setTag(metadata.name,args.includes('--tag')?args[args.indexOf('--tag')+1]:'latest',metadata.version);
  saveRegistry();
  }
  }finally{fs.rmdirSync(lock);}
  if(failed)process.exit(1);
  console.log('published fixture');
}else if(args[0]==='dist-tag'&&args[1]==='add'){
  const at=args[2].lastIndexOf('@');
  if(!registry[args[2]]){console.log(JSON.stringify({error:{code:'E404'}}));process.exit(1);}
  setTag(args[2].slice(0,at),args[3],args[2].slice(at+1));
  saveRegistry();
  console.log('+'+args[3]+': '+args[2]);
}else if(args[0]==='install'){
  const lock={name:'release-fixture',lockfileVersion:3,packages:{}};
  const files=['package.json'];
  for(const root of ['packages','tooling'].filter(root=>fs.existsSync(root)))for(const name of fs.readdirSync(root)){
    const manifest=path.join(root,name,'package.json');if(fs.existsSync(manifest))files.push(manifest);
  }
  for(const file of files){
    const manifest=JSON.parse(fs.readFileSync(file,'utf8'));
    const name=path.dirname(file)==='.'?'':path.dirname(file);
    lock.packages[name]=Object.fromEntries(['version','dependencies','devDependencies','peerDependencies','optionalDependencies'].filter(key=>manifest[key]!==undefined).map(key=>[key,manifest[key]]));
  }
  fs.writeFileSync('package-lock.json',JSON.stringify(lock)+'\\n');
}else console.log(args[0]==='whoami'?'release-fixture':'published fixture');
`, { mode: 0o755 });
}

// What npm packs for a package depends only on its directory's files (names, modes, contents, link targets) and the
// repository root's ignore files: a digest of them names a pack.
async function packKey(record, repo) {
  const hash = createHash("sha256");
  async function walk(directory, relative) {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name < right.name ? -1 : 1)) {
      const file = path.join(directory, entry.name);
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const info = await lstat(file);
      hash.update(`${name}\0${info.mode}\0`);
      if (entry.isDirectory()) await walk(file, name);
      else if (entry.isSymbolicLink()) hash.update(await readlink(file));
      else hash.update(await readFile(file));
      hash.update("\0");
    }
  }
  await walk(record.dir, "");
  for (const name of [".gitignore", ".npmignore"]) {
    if (existsSync(path.join(repo, name))) hash.update(`${name}\0`).update(await readFile(path.join(repo, name)));
  }
  return hash.digest("hex");
}

// The tarballs npm packed for the fixtures' packages in this process, by packKey, each with the files npm packed into
// it: a test's baseline is mostly the template's packages as they are, so npm packs each state once per file, not once
// per test. npm gives the same bytes for the same files (it fixes every entry's time), so the copy a test gets is the
// tarball a new pack would make. They are removed when the process exits.
const packs = new Map();
let packsDirectory;

// Packs `records`, those not packed before in this process by one npm process, and returns each one's cached
// { file, files }; a caller copies the file, never changes it.
async function packRecords(records, repo) {
  const keys = await Promise.all(records.map(record => packKey(record, repo)));
  const pending = records.filter((record, index) => !packs.has(keys[index]));
  if (pending.length) {
    if (!packsDirectory) {
      packsDirectory = await mkdtemp(path.join(tmpdir(), "npm-publication-packs-"));
      process.once("exit", () => rmSync(packsDirectory, { recursive: true, force: true }));
    }
    const destination = await mkdtemp(path.join(packsDirectory, "pack-"));
    const packed = JSON.parse(execFileSync(realNpm, ["pack", "--json", "--pack-destination", destination, "--workspaces=false",
      ...pending.map(record => record.dir)], { cwd: pending[0].dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: npmEnv }));
    for (const [index, record] of pending.entries()) {
      packs.set(keys[records.indexOf(record)], { file: path.join(destination, packed[index].filename), files: packed[index].files.map(entry => entry.path) });
    }
  }
  return keys.map(key => packs.get(key));
}

// The template a publisher's fixtures copy, made once per test process. A file awaits it as it loads, so making it
// (seconds: JSKIT's generators run on it) falls outside every test's time limit.
function publicationTemplate(publisher = "file-linked") {
  return fixtureTemplate(`publication:${publisher}`, directory => makePublicationTemplate(publisher, directory));
}

async function publicationFixture(t, publisher = "file-linked") {
  const template = await publicationTemplate(publisher);
  const directory = await mkdtemp(path.join(tmpdir(), "npm-publication-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await copyFixtureTemplate(template, directory, { repo: "origin.git" });
  const repo = path.join(directory, "repo");
  const tools = path.join(directory, "tools");
  const packages = fixturePackages(publisher, repo);
  function regenerate() {
    runGenerators(repo, { quiet: true });
  }
  const syncLockfile = () => syncLockfileOf(repo, packages);
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  const log = path.join(directory, "calls.jsonl");
  const registryFile = path.join(directory, "registry.json");
  const registry = {};
  await writeFile(registryFile, "{}");
  // The release CLI gets a test-only environment (support/environment.mjs), HOME the fixture's directory: no token,
  // registry or npm configuration of the shell reaches it or the real npm it hands off to, and no update-notifier
  // setting (npm passes its config to the scripts it runs), so the setting its npm calls log is the one the release
  // tool gave them.
  const fixtureEnv = testEnvironment(directory, { PATH: tools + path.delimiter + process.env.PATH, NPM_TOKEN: "fixture-token",
    RELEASE_TEST_LOG: log, RELEASE_TEST_REGISTRY: registryFile });
  async function register(record, version, file, integrity) {
    const spec = `${record.name}@${version}`;
    // What the release tool's npm wrote since, then this version, as latest like an ordinary publish.
    Object.assign(registry, JSON.parse(await readFile(registryFile, "utf8")));
    ((registry["#tags"] ??= {})[record.name] ??= {}).latest = version;
    registry[spec] = { name: record.name, version, file, tarball: `https://registry.fixture.invalid/${encodeURIComponent(spec)}.tgz`,
      integrity: integrity || `sha512-${createHash("sha512").update(await readFile(file)).digest("base64")}` };
    await writeFile(registryFile, JSON.stringify(registry));
    return registry[spec].integrity;
  }
  return {
    repo, directory, git, packages, regenerate, syncLockfile, env: fixtureEnv,
    run(args, env = {}, cwd = repo) {
      return spawnSync(process.execPath, [releaseBin, ...args], {
        cwd, encoding: "utf8", env: { ...fixtureEnv, ...env }
      });
    },
    async addPackage(name, options = {}) {
      const shortName = name.split("/").at(-1);
      const dir = path.join(repo, shortName === "jskit-catalog" ? "tooling" : "packages", shortName);
      await mkdir(dir, { recursive: true });
      const record = { name, dir, packageJson: { name, version: "1.0.0", files: ["index.js"], ...options } };
      await writeFile(path.join(dir, "package.json"), JSON.stringify(record.packageJson) + "\n");
      await writeFile(path.join(dir, "index.js"), "export const value = 1;\n");
      packages.push(record);
      return packages.length - 1;
    },
    async published(index, { mtime, content, integrity, version } = {}) {
      const record = packages[index];
      const file = path.join(directory, `published-${index}-${version || record.packageJson.version}.tgz`);
      const source = path.join(record.dir, "index.js");
      const manifestPath = path.join(record.dir, "package.json");
      const original = await readFile(source);
      const originalManifest = await readFile(manifestPath);
      let manifest;
      try {
        if (content !== undefined) await writeFile(source, content);
        manifest = JSON.parse(originalManifest);
        if (version) { manifest.version = version; await writeFile(manifestPath, JSON.stringify(manifest) + "\n"); }
        const [packed] = await packRecords([record], repo);
        if (mtime !== undefined) await create({ cwd: record.dir, file, prefix: "package", gzip: { level: 9 }, portable: true, mtime: new Date(mtime) }, packed.files);
        else await copyFile(packed.file, file);
      } finally { await writeFile(source, original); await writeFile(manifestPath, originalManifest); }
      return register(record, manifest.version, file, integrity);
    },
    // Publishes every package's current files as its current version, those not packed before in this process packed
    // by one npm process. With `mtime`, each archive holds the files npm packed for it with that modification time, as
    // published(index, { mtime }) makes one.
    async publishedAll({ mtime } = {}) {
      const packed = await packRecords(packages, repo);
      for (const [index, record] of packages.entries()) {
        const { version } = JSON.parse(await readFile(path.join(record.dir, "package.json"), "utf8"));
        const file = path.join(directory, `published-${index}-${version}.tgz`);
        if (mtime !== undefined) {
          await create({ cwd: record.dir, file, prefix: "package", gzip: { level: 9 }, portable: true, mtime: new Date(mtime) },
            packed[index].files);
        } else await copyFile(packed[index].file, file);
        await register(record, version, file);
      }
    },
    // Moves origin to a folder whose path has GitHub's URL shape (<directory>/github.com/<repository>.git), so a
    // maintainer's publish reads the commit's CI, and puts a stand-in `gh` first on PATH. It answers the repository's
    // workflows with `{ total_count: workflows }` and its runs with `runs` (the API's response), and logs each call's
    // arguments: ghCalls().
    async githubOrigin(repository, { workflows = 2, runs = { total_count: 0, workflow_runs: [] } } = {}) {
      const origin = path.join(directory, "github.com", `${repository}.git`);
      await mkdir(path.dirname(origin), { recursive: true });
      await rename(path.join(directory, "origin.git"), origin);
      git("remote", "set-url", "origin", origin);
      await writeFile(path.join(tools, "gh"), `#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(directory, "gh.jsonl"))},JSON.stringify(args)+'\\n');
if(args[0]!=='api'){console.error('unknown gh call');process.exit(1);}
if(args[1]===${JSON.stringify(`repos/${repository}/actions/workflows`)})console.log(JSON.stringify({total_count:${Number(workflows)}}));
else if(args[1].startsWith(${JSON.stringify(`repos/${repository}/actions/runs?`)}))console.log(${JSON.stringify(JSON.stringify(runs))});
else{console.error('gh: Not Found (HTTP 404)');process.exit(1);}
`, { mode: 0o755 });
      return origin;
    },
    async ghCalls() {
      const file = path.join(directory, "gh.jsonl");
      if (!existsSync(file)) return [];
      return (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    },
    async calls() {
      if (!existsSync(log)) return [];
      return (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    },
    // The calls `matches` selects, each with its start and the end a delayed registry call logs.
    async spans(matches) {
      const ends = new Map((await readFile(`${log}.ends`, "utf8")).trim().split("\n").map(line => JSON.parse(line))
        .map(({ pid, start, end }) => [`${pid}:${start}`, end]));
      return (await this.calls()).filter(matches).map(call => ({ call, start: call.start, end: ends.get(`${call.pid}:${call.start}`) }));
    },
    // The most of the calls `matches` selects that ran at once.
    async mostAtOnce(matches) {
      const spans = await this.spans(matches);
      return Math.max(0, ...spans.map(({ start }) => spans.filter(span => span.start <= start && start < span.end).length));
    }
  };
}

const EXCHANGE_SERVER = fileURLToPath(new URL("./oidc-exchange-server.mjs", import.meta.url));

// Starts the stand-in for GitHub's ID-token endpoint and npm's OIDC exchange (oidc-exchange-server.mjs), whose
// exchange refuses the packages `refused` names, as npm refuses one whose trusted publisher expired.
async function startExchangeServer(t, directory, refused) {
  const log = path.join(directory, "oidc.jsonl");
  await writeFile(log, "");
  const server = spawn(process.execPath, [EXCHANGE_SERVER, log, refused.join(",")], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(server, "exit");
  t.after(async () => {
    server.kill();
    await exited;
  });
  const port = await new Promise((resolve, reject) => {
    server.once("error", reject);
    exited.then(([code]) => reject(new Error(`The OIDC stand-in exited (${code}) before listening.`)));
    server.stdout.once("data", data => resolve(String(data).trim()));
  });
  server.stdout.destroy();
  const origin = `http://127.0.0.1:${port}`;
  const requests = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  // How the stand-in answers from now on: "" as GitHub and npm do, or a failure (oidc-exchange-server.mjs).
  const answerAs = mode => writeFile(`${log}.mode`, mode);
  return { origin, requests, answerAs };
}

// Publishes the fixture's regenerated packages as their current versions, the state a preparation starts from.
async function publishFixtureBaseline(f) {
  f.regenerate();
  await f.syncLockfile();
  await f.publishedAll();
}

// Each fixture package's version in its package.json.
async function fixtureVersions(f) {
  return Object.fromEntries(await Promise.all(f.packages.map(async record => {
    const manifest = JSON.parse(await readFile(path.join(record.dir, "package.json"), "utf8"));
    return [record.name, manifest.version];
  })));
}

// How many calls of each kind the fixture's npm logged (`f.calls()`): a pack of a directory ("pack"), a download of a
// published tarball ("download"), and every other call by its command ("view" for a lookup, "install" for a lockfile
// refresh), as its npm names them for RELEASE_TEST_DELAYED_CALLS.
function callKinds(calls) {
  const kinds = {};
  for (const { args } of calls) {
    const kind = args[0] === "pack" ? (args[1].startsWith("--") ? "pack" : "download") : args[0];
    kinds[kind] = (kinds[kind] || 0) + 1;
  }
  return kinds;
}

export {
  callKinds, copyFixtureTemplate, fixtureTemplate, fixtureVersions, publicationFixture, publicationTemplate, publishFixtureBaseline,
  startExchangeServer
};
