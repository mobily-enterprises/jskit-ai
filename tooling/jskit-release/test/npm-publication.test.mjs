import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertGitModes, createPublicationInspection } from "../src/npm-publication.mjs";
import { testEnvironment } from "./support/environment.mjs";

// One entry of a tar archive written by hand, so an archive can hold what npm never packs (a path outside package/,
// the same path twice, a FIFO).
function tarEntry(name, { type = "0", body = Buffer.alloc(0), mode = 0o644 } = {}) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8);
  header.write("0000000\0", 108, 8);
  header.write("0000000\0", 116, 8);
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12);
  header.write("00000000000\0", 136, 12);
  header.write("        ", 148, 8);
  header.write(type, 156, 1);
  header.write("ustar\0", 257, 6);
  header.write("00", 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  body.copy(padded);
  return Buffer.concat([header, padded]);
}

const manifest = tarEntry("package/package.json", { body: Buffer.from('{"name":"@scope/pkg","version":"1.0.0"}\n') });
const index = tarEntry("package/index.js", { body: Buffer.from("export const value = 1;\n") });

test("a package archive holding a path outside package/, a path twice, an entry that is no file or link, or no package.json is refused", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-release-archives-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cases = [
    [[manifest, index], null],
    [[manifest, tarEntry("other/index.js")], "Invalid or duplicate package archive path: other/index.js"],
    [[manifest, tarEntry("package/../escape.js")], "Invalid or duplicate package archive path: package/../escape.js"],
    [[manifest, index, index], "Invalid or duplicate package archive path: package/index.js"],
    [[manifest, tarEntry("package/pipe", { type: "6" })], "Unsupported package archive entry: package/pipe (FIFO)"],
    [[index], "Package archive has no package.json."]
  ];
  for (const [number, [entries, refusal]] of cases.entries()) {
    const file = path.join(directory, `archive-${number}.tar`);
    await writeFile(file, Buffer.concat([...entries, Buffer.alloc(1024)]));
    if (refusal === null) await assertGitModes(file, "@scope/pkg@1.0.0");
    else await assert.rejects(assertGitModes(file, "@scope/pkg@1.0.0"), { message: refusal }, refusal);
  }
});

// An inspection whose npm is a stand-in answering every call with `answer` (as JSON), so each malformed registry answer
// can be given without a registry.
async function inspectionAnswering(t, answer) {
  const directory = await mkdtemp(path.join(tmpdir(), "jskit-release-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "npm"), `#!${process.execPath}\nprocess.stdout.write(process.env.STUB_NPM_ANSWER);\n`, { mode: 0o755 });
  const dir = path.join(directory, "package");
  await mkdir(dir);
  const env = testEnvironment(directory, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, STUB_NPM_ANSWER: JSON.stringify(answer) });
  const inspection = createPublicationInspection({ directory, registry: "https://registry.fixture.invalid", env });
  return { inspection, directory, record: { name: "@scope/pkg", dir, packageJson: { name: "@scope/pkg", version: "1.0.0" } } };
}

const dist = { integrity: "sha512-AAAA", tarball: "https://registry.fixture.invalid/pkg.tgz" };

test("registry metadata that names another package or version, or carries a malformed version history, is refused", async t => {
  for (const answer of [
    { name: "@scope/other", version: "1.0.0", dist },
    { name: "@scope/pkg", version: "1.0.1", dist },
    { name: "@scope/pkg", version: "1.0.0", dist: { tarball: dist.tarball } }
  ]) {
    const { inspection, record } = await inspectionAnswering(t, answer);
    await assert.rejects(inspection.version(record), { message: "@scope/pkg@1.0.0: registry returned invalid version metadata." },
      JSON.stringify(answer));
  }
  for (const versions of ["1.0.0", ["1.0"], [1]]) {
    const { inspection, record } = await inspectionAnswering(t, { name: "@scope/pkg", version: "1.0.0", versions, dist });
    await assert.rejects(inspection.versions(record), { message: "@scope/pkg: registry returned invalid version history." },
      JSON.stringify(versions));
  }
  for (const answer of [
    { name: "@scope/other", version: "1.0.0", versions: ["1.0.0"], dist },
    { name: "@scope/pkg", version: "2.0.0", versions: ["1.0.0"], dist },
    { name: "@scope/pkg", version: "1.0.0", versions: ["1.0.0"], dist: { integrity: dist.integrity } }
  ]) {
    const { inspection, record } = await inspectionAnswering(t, answer);
    await assert.rejects(inspection.versions(record), { message: "@scope/pkg: registry returned invalid package metadata." },
      JSON.stringify(answer));
  }
  const { inspection, record } = await inspectionAnswering(t, { name: "@scope/pkg", version: "1.0.0", versions: ["0.9.0", "1.0.0"], dist });
  assert.deepEqual(await inspection.versions(record), ["0.9.0", "1.0.0"]);
});

test("registry metadata with no integrity hash the release can check is refused before any comparison", async t => {
  const { inspection, record, directory } = await inspectionAnswering(t, { name: "@scope/pkg", version: "1.0.0",
    dist: { integrity: "md5-1B2M2Y8AsgTpgAmY7PhCfg==", tarball: dist.tarball } });
  const tarball = path.join(directory, "candidate.tgz");
  await writeFile(tarball, Buffer.concat([manifest, Buffer.alloc(1024)]));
  await assert.rejects(inspection.compare(record, tarball), { message: "Registry metadata has no supported tarball integrity hash." });
});

test("a package's pack command that prints no tarball path is refused, naming the package and the command", async t => {
  for (const command of ["echo", "echo '{}'", "printf ''"]) {
    const { inspection, record } = await inspectionAnswering(t, null);
    record.packageJson.jskitRelease = { pack: command };
    await assert.rejects(inspection.pack(record), { message: `@scope/pkg: pack command \`${command}\` printed no tarball path.` }, command);
  }
});
