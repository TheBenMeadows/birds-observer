// Durable run state: the bundle in flight and what has been spent. Written atomically
// (temp file + rename) after every change, so a restart never forgets a sent bundle.
import fs from "node:fs";

// open: the nonce in use and every transaction signed for it, until one of them lands.
const EMPTY = { open: null, spentWei: "0", observed: 0, moves: 0, missed: 0, sent: 0 };

export function load(file) {
  try {
    return { ...EMPTY, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (e) {
    if (e.code === "ENOENT") return { ...EMPTY };
    throw new Error(`state file ${file} is unreadable: ${e.message}`);
  }
}

export function save(file, state) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// EPERM means the process exists but belongs to another user: alive.
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const readPid = (f) => { try { return Number(fs.readFileSync(f, "utf8")); } catch { return 0; } };

/** One process per state file: a second copy would reuse the nonce and double-send. */
export function lock(file) {
  const lockFile = `${file}.lock`;
  try {
    fs.writeFileSync(lockFile, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch {
    const pid = readPid(lockFile);
    if (alive(pid)) throw new Error(`another birds-observer (pid ${pid}) holds ${lockFile}; if that pid is not birds-observer, delete the lock file`);
    // Take over the stale lock under a second exclusive file, so of two starters only one wins.
    // A guard left by a starter that died mid-takeover is removed the same way.
    const guard = `${lockFile}.takeover`;
    if (fs.existsSync(guard) && !alive(readPid(guard))) fs.unlinkSync(guard);
    try {
      fs.writeFileSync(guard, String(process.pid), { flag: "wx", mode: 0o600 });
    } catch {
      throw new Error(`another birds-observer is taking over ${lockFile}`);
    }
    try {
      if (readPid(lockFile) !== pid) throw new Error(`${lockFile} changed while taking it over`);
      fs.writeFileSync(lockFile, String(process.pid), { mode: 0o600 });
    } finally {
      fs.unlinkSync(guard);
    }
  }
  const release = () => { try { fs.unlinkSync(lockFile); } catch { /* already gone */ } };
  process.on("exit", release);
  return release;
}
