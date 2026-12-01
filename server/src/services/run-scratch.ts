import type { Dirent } from "node:fs";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const HEARTBEAT_RUN_SCRATCH_MARKER = ".paperclip-run-scratch.json";

export interface HeartbeatRunScratchMetadata {
  version: 1;
  companyId: string;
  agentId: string;
  runId: string;
  issueId: string | null;
  issueIdentifier: string | null;
  createdAt: string;
}

export interface HeartbeatRunScratch {
  dir: string;
  markerPath: string;
  metadata: HeartbeatRunScratchMetadata;
}

export interface HeartbeatRunScratchEnvResult {
  env: Record<string, string>;
  tempKeysApplied: string[];
}

export type HeartbeatRunScratchCleanupResult =
  | { removed: true; dir: string }
  | { removed: false; dir: string; reason: "missing" | "unmarked" | "owner_mismatch" | "process_group_alive" | "scratch_process_alive" | "scratch_scan_failed" };

const TEMP_ENV_KEYS = ["TMPDIR", "TEMP", "TMP"] as const;
const RUN_SCRATCH_DIR_PREFIX = "pc-";
const LEGACY_RUN_SCRATCH_DIR_PREFIX = "paperclip-run-";
const RUN_SEGMENT_CHARS = 8;

function sanitizePathSegment(value: string | null | undefined, fallback: string): string {
  const normalized = (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/[.-]+$/g, "");
  return normalized || fallback;
}

function runPathSegment(runId: string): string {
  return sanitizePathSegment(runId.slice(0, RUN_SEGMENT_CHARS), "run");
}

export function isRunScratchDirName(name: string): boolean {
  return name.startsWith(RUN_SCRATCH_DIR_PREFIX) || name.startsWith(LEGACY_RUN_SCRATCH_DIR_PREFIX);
}

function isPathInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function readMarker(markerPath: string): Promise<HeartbeatRunScratchMetadata | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(markerPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      rec.version !== 1 ||
      typeof rec.companyId !== "string" ||
      typeof rec.agentId !== "string" ||
      typeof rec.runId !== "string" ||
      typeof rec.createdAt !== "string"
    ) {
      return null;
    }
    return {
      version: 1,
      companyId: rec.companyId,
      agentId: rec.agentId,
      runId: rec.runId,
      issueId: typeof rec.issueId === "string" ? rec.issueId : null,
      issueIdentifier: typeof rec.issueIdentifier === "string" ? rec.issueIdentifier : null,
      createdAt: rec.createdAt,
    };
  } catch {
    return null;
  }
}

export async function prepareHeartbeatRunScratch(input: {
  companyId: string;
  agentId: string;
  runId: string;
  issueId?: string | null;
  issueIdentifier?: string | null;
  now?: Date;
}): Promise<HeartbeatRunScratch> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `${RUN_SCRATCH_DIR_PREFIX}${runPathSegment(input.runId)}-`));
  const markerPath = path.join(dir, HEARTBEAT_RUN_SCRATCH_MARKER);
  const metadata: HeartbeatRunScratchMetadata = {
    version: 1,
    companyId: input.companyId,
    agentId: input.agentId,
    runId: input.runId,
    issueId: input.issueId ?? null,
    issueIdentifier: input.issueIdentifier ?? null,
    createdAt: (input.now ?? new Date()).toISOString(),
  };
  await fs.writeFile(markerPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  return { dir, markerPath, metadata };
}

export function buildHeartbeatRunScratchEnv(
  existingEnv: Record<string, unknown>,
  scratch: HeartbeatRunScratch,
): HeartbeatRunScratchEnvResult {
  const env: Record<string, string> = {
    PAPERCLIP_RUN_SCRATCH_DIR: scratch.dir,
    PAPERCLIP_TASK_SCRATCH_DIR: scratch.dir,
    PAPERCLIP_SCRATCH_DIR: scratch.dir,
    PAPERCLIP_TMPDIR: scratch.dir,
  };
  const tempKeysApplied: string[] = [];
  for (const key of TEMP_ENV_KEYS) {
    const existing = existingEnv[key];
    if (typeof existing === "string" && existing.trim().length > 0) continue;
    env[key] = scratch.dir;
    tempKeysApplied.push(key);
  }
  return { env, tempKeysApplied };
}

const SCRATCH_ENV_KEY = "PAPERCLIP_RUN_SCRATCH_DIR";
const DESCENDANT_TERM_GRACE_MS = 2_000;
const DESCENDANT_POLL_MS = 100;
/** Consecutive empty scans before the dir counts as free. */
const QUIET_SCANS = 3;
/** TERM/KILL rounds before a process that keeps spawning counts as alive. */
const TERMINATE_ROUNDS = 3;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether `pid` carries this run's scratch dir. "unreadable": a process of our
 * uid whose environ the kernel refused (dumpable off, or mid-exec), so it may
 * be ours. Other uids are out of scope, and so is a zombie: the kernel refuses
 * its environ too, but it has exited and writes nothing. Throws on an
 * unexpected read error.
 */
function classifyPid(pid: number, needle: string): "match" | "unreadable" | null {
  try {
    return fsSync.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(needle) ? "match" : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return null; // exited
    if (code !== "EACCES" && code !== "EPERM") throw error;
    const status = readStatus(pid);
    return status && !status.exited && status.uid === process.getuid?.() ? "unreadable" : null;
  }
}

/** One /proc pass. Throws if /proc cannot be listed or a read fails unexpectedly. */
function scanRunScratch(scratchDir: string): { pids: number[]; unreadable: number[] } {
  const needle = `${SCRATCH_ENV_KEY}=${scratchDir}`;
  const pids: number[] = [];
  const unreadable: number[] = [];
  for (const entry of fsSync.readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    const kind = classifyPid(pid, needle);
    if (kind === "match") pids.push(pid);
    else if (kind === "unreadable") unreadable.push(pid);
  }
  return { pids, unreadable };
}

/** Real uid and zombie/dead state from /proc/<pid>/status; null if the process is gone. */
function readStatus(pid: number): { uid: number; exited: boolean } | null {
  try {
    const status = fsSync.readFileSync(`/proc/${pid}/status`, "utf8");
    const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
    if (uid === undefined) throw new Error(`no Uid line in /proc/${pid}/status`);
    return { uid: Number(uid), exited: /^State:\s+[ZX]/m.test(status) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return null;
    throw error;
  }
}

/**
 * Pids (other than ours) whose environment carries this run's scratch dir.
 * The env is inherited through fork/exec and survives `setsid`, `nohup` and a
 * reparent to init, so it finds jobs that left the run's process group. Linux
 * only; processes that cleared their env are not seen.
 * Throws if /proc cannot be listed: an unreadable /proc is not an empty one.
 */
export function findRunScratchProcesses(scratchDir: string): number[] {
  if (process.platform !== "linux") return [];
  return scanRunScratch(scratchDir).pids;
}

/**
 * Matches, or [] only after QUIET_SCANS scans in a row with no match: one scan
 * misses a process inside execve and a child forked after /proc was listed.
 * A pid of our uid with an unreadable environ, seen on any scan, is rechecked
 * by pid until it is readable or gone; still unreadable QUIET_SCANS checks in a
 * row, it throws. Rechecking by pid keeps other processes' exec churn from
 * holding the scan open.
 */
async function quietScan(scratchDir: string): Promise<number[]> {
  if (process.platform !== "linux") return [];
  const needle = `${SCRATCH_ENV_KEY}=${scratchDir}`;
  const pending = new Map<number, number>(); // pid -> consecutive unreadable checks
  const note = (pid: number) => {
    const n = (pending.get(pid) ?? 0) + 1;
    if (n >= QUIET_SCANS) throw new Error(`environ of pid ${pid} (our uid) stays unreadable`);
    pending.set(pid, n);
  };
  for (let i = 0; i < QUIET_SCANS || pending.size > 0; i++) {
    if (i > 0) await sleep(DESCENDANT_POLL_MS);
    if (i < QUIET_SCANS) {
      const scan = scanRunScratch(scratchDir);
      if (scan.pids.length > 0) return scan.pids;
      for (const pid of pending.keys()) if (!scan.unreadable.includes(pid)) pending.delete(pid);
      scan.unreadable.forEach(note);
    } else {
      for (const pid of [...pending.keys()]) {
        const kind = classifyPid(pid, needle);
        if (kind === "match") return [pid];
        if (kind === "unreadable") note(pid);
        else pending.delete(pid);
      }
    }
  }
  return [];
}

async function waitUntilGone(scratchDir: string, timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = findRunScratchProcesses(scratchDir);
  while (alive.length > 0 && Date.now() < deadline) {
    await sleep(DESCENDANT_POLL_MS);
    alive = findRunScratchProcesses(scratchDir);
  }
  return alive;
}

/**
 * SIGTERM, a pause, then SIGKILL, for every process tied to the scratch dir,
 * repeated while new ones turn up. Returns the pids still there: after
 * SIGKILL, or after TERMINATE_ROUNDS rounds of a job that keeps spawning.
 */
export async function terminateRunScratchProcesses(
  scratchDir: string,
  graceMs: number = DESCENDANT_TERM_GRACE_MS,
): Promise<number[]> {
  for (let round = 0; ; round++) {
    const found = await quietScan(scratchDir);
    if (found.length === 0 || round === TERMINATE_ROUNDS) return found;
    for (const pid of found) {
      try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
    }
    // SIGKILL only what got SIGTERM this round; a pid that turned up during the
    // grace gets its own SIGTERM and grace in the next round.
    const survivors = (await waitUntilGone(scratchDir, graceMs)).filter((pid) => found.includes(pid));
    for (const pid of survivors) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    const remaining = survivors.length > 0
      ? (await waitUntilGone(scratchDir, DESCENDANT_TERM_GRACE_MS)).filter((pid) => survivors.includes(pid))
      : [];
    if (remaining.length > 0) return remaining;
  }
}

export async function cleanupHeartbeatRunScratch(input: {
  scratch: HeartbeatRunScratch;
  processGroupId?: number | null;
  isProcessGroupAlive?: (processGroupId: number | null | undefined) => boolean;
  /** Persist recovery evidence after ownership/liveness checks, before removal. */
  beforeRemove?: () => Promise<void>;
}): Promise<HeartbeatRunScratchCleanupResult> {
  const tmpRoot = path.resolve(os.tmpdir());
  const dir = path.resolve(input.scratch.dir);
  if (!isPathInside(tmpRoot, dir) || !isRunScratchDirName(path.basename(dir))) {
    return { removed: false, dir, reason: "unmarked" };
  }
  try {
    const stats = await fs.stat(dir);
    if (!stats.isDirectory()) return { removed: false, dir, reason: "missing" };
  } catch {
    return { removed: false, dir, reason: "missing" };
  }

  const marker = await readMarker(path.join(dir, HEARTBEAT_RUN_SCRATCH_MARKER));
  if (!marker) return { removed: false, dir, reason: "unmarked" };
  if (
    marker.companyId !== input.scratch.metadata.companyId ||
    marker.agentId !== input.scratch.metadata.agentId ||
    marker.runId !== input.scratch.metadata.runId
  ) {
    return { removed: false, dir, reason: "owner_mismatch" };
  }
  if (input.isProcessGroupAlive?.(input.processGroupId) === true) {
    return { removed: false, dir, reason: "process_group_alive" };
  }

  // Nothing owns a descendant that left the run's process group (a tool job
  // under `setsid`/`nohup`), and it may still write into the directory.
  // A process that survives SIGKILL (uninterruptible sleep), or a job that keeps
  // spawning, keeps the directory.
  // A failed /proc scan is not "no processes": keep the directory as well.
  try {
    // The env carries `scratch.dir` verbatim (buildHeartbeatRunScratchEnv), not the resolved `dir`.
    if ((await terminateRunScratchProcesses(input.scratch.dir)).length > 0) {
      return { removed: false, dir, reason: "scratch_process_alive" };
    }
  } catch {
    return { removed: false, dir, reason: "scratch_scan_failed" };
  }

  await input.beforeRemove?.();
  await fs.rm(dir, { recursive: true, force: true });
  return { removed: true, dir };
}

/** "unknown" means this instance cannot establish ownership; it is never removed. */
export type RunScratchSweepRunState = "terminal" | "active" | "unknown";

export interface SweepRunScratchResult {
  scanned: number;
  removed: string[];
  kept: number;
  truncated: boolean;
}

export const RUN_SCRATCH_SWEEP_MAX_SCAN = 500;
export const RUN_SCRATCH_SWEEP_MAX_REMOVE = 100;

// Instances with separate databases share the temp root, so a run absent from
// this instance's database may belong to another live instance. Keep those.
let sweepCursor = 0;

/**
 * Remove leftover run scratch directories whose owning run is terminal (or
 * whose run row is long gone). Earlier process attempts of a run that crossed
 * a restart leave directories that the live attempt's cleanup never sees.
 *
 * Safety: only real (non-symlink) `pc-*` or legacy `paperclip-run-*` directories directly under
 * the temp root, with a valid regular-file marker, are considered. Active runs
 * and unmarked directories are always kept. Work per sweep is bounded.
 */
export async function sweepOrphanedRunScratch(input: {
  resolveRunStates: (runIds: string[]) => Promise<Map<string, RunScratchSweepRunState>>;
  /** Restrict the sweep to one run's directories (used when that run ends). */
  runId?: string;
  tmpRoot?: string;
  maxScan?: number;
  maxRemove?: number;
}): Promise<SweepRunScratchResult> {
  const tmpRoot = path.resolve(input.tmpRoot ?? os.tmpdir());
  const maxScan = input.maxScan ?? RUN_SCRATCH_SWEEP_MAX_SCAN;
  const maxRemove = input.maxRemove ?? RUN_SCRATCH_SWEEP_MAX_REMOVE;
  const result: SweepRunScratchResult = { scanned: 0, removed: [], kept: 0, truncated: false };

  let entries: Dirent[];
  try {
    entries = await fs.readdir(tmpRoot, { withFileTypes: true });
  } catch {
    return result;
  }

  // A per-run sweep pre-filters by the run segment of the directory name, so it
  // is not limited by unrelated entries. A global sweep rotates its start so
  // entries that are always kept cannot starve later ones.
  const runNeedle = input.runId !== undefined ? `-${runPathSegment(input.runId)}` : null;
  const named = entries
    .filter((entry) =>
      isRunScratchDirName(entry.name) && entry.isDirectory() && !entry.isSymbolicLink() &&
      (runNeedle === null || entry.name.includes(runNeedle)))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const start = runNeedle === null && named.length > 0 ? sweepCursor % named.length : 0;
  const candidates: Array<{ dir: string; marker: HeartbeatRunScratchMetadata }> = [];
  for (let i = 0; i < named.length; i += 1) {
    const entry = named[(start + i) % named.length]!;
    if (runNeedle === null && result.scanned >= maxScan) {
      result.truncated = true;
      sweepCursor = start + i;
      break;
    }
    result.scanned += 1;
    const dir = path.join(tmpRoot, entry.name);
    try {
      const markerPath = path.join(dir, HEARTBEAT_RUN_SCRATCH_MARKER);
      const markerStat = await fs.lstat(markerPath);
      if (!markerStat.isFile()) {
        result.kept += 1;
        continue;
      }
      const marker = await readMarker(markerPath);
      if (!marker || (input.runId !== undefined && marker.runId !== input.runId)) {
        result.kept += 1;
        continue;
      }
      candidates.push({ dir, marker });
    } catch {
      result.kept += 1;
    }
  }
  if (runNeedle === null && !result.truncated) sweepCursor = 0;
  if (candidates.length === 0) return result;

  const states = await input.resolveRunStates([...new Set(candidates.map((c) => c.marker.runId))]);
  for (const { dir, marker } of candidates) {
    const state = states.get(marker.runId) ?? "active";
    const removable = state === "terminal";
    if (!removable || result.removed.length >= maxRemove) {
      if (removable) result.truncated = true;
      result.kept += 1;
      continue;
    }
    try {
      // Re-check just before removal: never remove through a swapped symlink.
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        result.kept += 1;
        continue;
      }
      await fs.rm(dir, { recursive: true, force: true });
      result.removed.push(dir);
    } catch {
      result.kept += 1;
    }
  }
  return result;
}
