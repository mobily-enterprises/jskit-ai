// The local execution host starts every native process as the leader of its own process group, so that group does not
// end when the server does. The server starts this process with a pipe on its stdin and writes `+<pgid>` when it starts
// a group and `-<pgid>` once that group is gone. When the pipe closes, because the server ended in any way (a crash,
// SIGKILL, a closed terminal) or because it holds no group any more, every group still held gets SIGTERM, then SIGKILL
// after the grace an ordinary stop gives (the first argument, in milliseconds), and this process exits.
import { closeSync, readdirSync, readFileSync } from "node:fs";

const O_CLOEXEC = 0o2000000;
const grace = Number(process.argv[2]) || 3_000;
// readable-check: allow no-process-state - per-process: the process groups this reaper holds for the server that started it
const groups = new Set();
let pending = "";

// A descriptor the server left open across exec, such as a terminal or a socket, this process does not hold. Node opens
// its own close-on-exec, so only an inherited one lacks the flag.
if (process.platform === "linux") {
  for (const name of readdirSync("/proc/self/fd")) {
    if (Number(name) <= 2) continue;
    try {
      const flags = /^flags:\s*([0-7]+)$/mu.exec(readFileSync(`/proc/self/fdinfo/${name}`, "utf8"));
      if (flags && (Number.parseInt(flags[1], 8) & O_CLOEXEC) === 0) closeSync(Number(name));
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function alive(pgid) {
  try { process.kill(-pgid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

function signal(pgid, name) {
  try { process.kill(-pgid, name); }
  catch { /* A group that already ended needs nothing more. */ }
}

async function reap() {
  for (const pgid of groups) signal(pgid, "SIGTERM");
  const deadline = Date.now() + grace;
  while ([...groups].some(alive) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  for (const pgid of groups) if (alive(pgid)) signal(pgid, "SIGKILL");
  process.exit(0);
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (pending + chunk).split("\n");
  // A line the server's end cut short names no whole group.
  pending = lines.pop();
  for (const line of lines) {
    const match = /^([+-])([1-9]\d*)$/u.exec(line);
    if (match?.[1] === "+") groups.add(Number(match[2]));
    else if (match) groups.delete(Number(match[2]));
  }
});
process.stdin.once("end", reap);
process.stdin.once("error", reap);
