import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * A folder whose `curl` fails at once, for the front of a preparation's PATH: the network guard holds back Node
 * processes only, so a preparation that would download fails fast instead of fetching real model archives.
 * @returns {Promise<{ bin: string, remove: () => Promise<void> }>}
 */
async function refusedDownloads() {
  const bin = await mkdtemp(path.join(os.tmpdir(), "jskit-voice-no-curl-"));
  await writeFile(path.join(bin, "curl"), "#!/bin/sh\necho \"curl is refused in tests: $*\" >&2\nexit 7\n", { mode: 0o755 });
  return { bin, remove: () => rm(bin, { recursive: true, force: true }) };
}

export { refusedDownloads };
