import { access, constants as fsConstants, readFile } from "node:fs/promises";

async function fileExists(filePath) {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

// A file that is not there (ENOENT, or ENOTDIR for a parent that is a file) gives the fallback. One that is there but
// cannot be read or parsed (a syntax error an interrupted install or a hand edit left, EACCES, EMFILE) is refused,
// naming it: read as missing, an installed package would leave the application without a word.
async function readJsonFile(filePath, fallback = {}) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return fallback;
    }
    throw new Error(`Cannot read ${filePath}: ${error?.message || error}`, { cause: error });
  }
}

export { fileExists, readJsonFile };
