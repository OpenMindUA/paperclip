import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HEARTBEAT_RUN_SCRATCH_MARKER,
  buildHeartbeatRunScratchEnv,
  cleanupHeartbeatRunScratch,
  findRunScratchProcesses,
  prepareHeartbeatRunScratch,
  sweepOrphanedRunScratch,
  type HeartbeatRunScratch,
  type RunScratchSweepRunState,
} from "./run-scratch.js";

const cleanupDirs = new Set<string>();

async function trackScratch(scratch: HeartbeatRunScratch) {
  cleanupDirs.add(scratch.dir);
  return scratch;
}

afterEach(async () => {
  await Promise.all(
    Array.from(cleanupDirs, (dir) =>
      fs.rm(dir, { recursive: true, force: true }).catch(() => undefined),
    ),
  );
  cleanupDirs.clear();
});

/** Gone, or a zombie awaiting reap (kill(pid, 0) still succeeds for one). */
async function expectStopped(pid: number): Promise<void> {
  const state = () => {
    try {
      return fsSync.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /, "")[0];
    } catch {
      return null;
    }
  };
  for (let i = 0; i < 50 && state() !== null && state() !== "Z"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect([null, "Z"]).toContain(state());
}

describe("heartbeat run scratch cleanup", () => {
  it("removes only a marked run-owned scratch directory", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
      issueId: "issue-1",
      issueIdentifier: "PAP-13071",
      now: new Date("2026-07-08T00:00:00.000Z"),
    }));
    await fs.writeFile(path.join(scratch.dir, "tool-cache.txt"), "cache");

    const result = await cleanupHeartbeatRunScratch({ scratch });

    expect(result).toEqual({ removed: true, dir: scratch.dir });
    await expect(fs.stat(scratch.dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves paperclip-named directories without the ownership marker", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-run-unmarked-"));
    cleanupDirs.add(dir);
    const scratch: HeartbeatRunScratch = {
      dir,
      markerPath: path.join(dir, HEARTBEAT_RUN_SCRATCH_MARKER),
      metadata: {
        version: 1,
        companyId: "company-1",
        agentId: "agent-1",
        runId: "run-1",
        issueId: null,
        issueIdentifier: null,
        createdAt: new Date("2026-07-08T00:00:00.000Z").toISOString(),
      },
    };

    const result = await cleanupHeartbeatRunScratch({ scratch });

    expect(result).toEqual({ removed: false, dir, reason: "unmarked" });
    await expect(fs.stat(dir)).resolves.toMatchObject({ isDirectory: expect.any(Function) });
  });

  it("preserves marked scratch when the marker owner does not match the run", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));
    const mismatched = {
      ...scratch,
      metadata: {
        ...scratch.metadata,
        runId: "run-2",
      },
    };

    const result = await cleanupHeartbeatRunScratch({ scratch: mismatched });

    expect(result).toEqual({ removed: false, dir: scratch.dir, reason: "owner_mismatch" });
    await expect(fs.stat(scratch.dir)).resolves.toMatchObject({ isDirectory: expect.any(Function) });
  });

  it("skips cleanup while the run process group is still alive", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));

    const result = await cleanupHeartbeatRunScratch({
      scratch,
      processGroupId: 123,
      isProcessGroupAlive: () => true,
    });

    expect(result).toEqual({ removed: false, dir: scratch.dir, reason: "process_group_alive" });
    await expect(fs.stat(scratch.dir)).resolves.toMatchObject({ isDirectory: expect.any(Function) });
  });

  it("builds explicit scratch env without clobbering configured temp dirs", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "run-1",
    }));

    const result = buildHeartbeatRunScratchEnv({ TMPDIR: "/custom/tmp" }, scratch);

    expect(result.env.PAPERCLIP_RUN_SCRATCH_DIR).toBe(scratch.dir);
    expect(result.env.PAPERCLIP_TASK_SCRATCH_DIR).toBe(scratch.dir);
    expect(result.env.PAPERCLIP_SCRATCH_DIR).toBe(scratch.dir);
    expect(result.env.PAPERCLIP_TMPDIR).toBe(scratch.dir);
    expect(result.env.TMPDIR).toBeUndefined();
    expect(result.env.TEMP).toBe(scratch.dir);
    expect(result.env.TMP).toBe(scratch.dir);
    expect(result.tempKeysApplied).toEqual(["TEMP", "TMP"]);
  });

  it("keeps a Chromium singleton socket under the scratch dir within sun_path for a 40-byte temp root", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({
      companyId: "company-1",
      agentId: "agent-1",
      runId: "935e7da6-046b-4c1d-9f00-0123456789ab",
      issueId: "issue-1",
      issueIdentifier: "EKU-3054",
    }));
    const tmpRoot = "/home/user/.cache/paperclip/default/tmp";
    const socketPath = path.posix.join(tmpRoot, path.basename(scratch.dir), "org.chromium.Chromium.8HVkOk", "SingletonSocket");

    expect(Buffer.byteLength(socketPath)).toBeLessThanOrEqual(107);
    expect(scratch.metadata.issueIdentifier).toBe("EKU-3054");
  });

  it("lets a per-run sweep find the run's scratch dir", async () => {
    const runId = randomUUID();
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({ companyId: "c", agentId: "a", runId }));

    const result = await sweepOrphanedRunScratch({
      runId,
      resolveRunStates: async (ids) => new Map(ids.map((id) => [id, "terminal" as const])),
    });

    expect(result.removed).toEqual([scratch.dir]);
  });

  it.skipIf(process.platform !== "linux")(
    "stops a detached grandchild that still writes into the scratch dir before removing it",
    async () => {
      const scratch = await trackScratch(await prepareHeartbeatRunScratch({
        companyId: "company-1",
        agentId: "agent-1",
        runId: "run-grandchild",
      }));
      const outFile = path.join(scratch.dir, "ticks.txt");
      // setsid + nohup: the job leaves the run's process group, as a Claude
      // Code Bash tool job does. The shell exits at once; the writer lives on.
      const launcher = spawn(
        "sh",
        ["-c", `setsid nohup sh -c 'while :; do echo t >> "${outFile}"; sleep 0.1; done' >/dev/null 2>&1 & echo $!`],
        { env: { ...process.env, PAPERCLIP_RUN_SCRATCH_DIR: scratch.dir }, stdio: ["ignore", "pipe", "ignore"] },
      );
      let launcherOut = "";
      launcher.stdout.on("data", (chunk) => { launcherOut += chunk; });
      await new Promise((resolve) => launcher.once("close", resolve));
      // $! is the writer: setsid and nohup exec in place, so the pid stays.
      const writer = Number(launcherOut.trim());
      try {
        expect(writer).toBeGreaterThan(1);
        // The writer is alive and writing before the run ends.
        for (let i = 0; i < 50 && !(await fs.readFile(outFile, "utf8").catch(() => "")).includes("t"); i++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(await fs.readFile(outFile, "utf8")).toContain("t");
        expect(findRunScratchProcesses(scratch.dir)).toContain(writer);

        const result = await cleanupHeartbeatRunScratch({ scratch });

        expect(result).toEqual({ removed: true, dir: scratch.dir });
        expect(findRunScratchProcesses(scratch.dir)).toEqual([]);
        await expectStopped(writer);
        await expect(fs.stat(scratch.dir)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        // By pid, not by a scan: the scan is what may be failing.
        if (writer > 1) try { process.kill(writer, "SIGKILL"); } catch { /* gone */ }
      }
    },
  );

  it.skipIf(process.platform !== "linux")("does not touch a process whose scratch dir only shares a prefix", async () => {
    const mine = await trackScratch(await prepareHeartbeatRunScratch({ companyId: "c", agentId: "a", runId: "run-mine" }));
    const otherDir = `${mine.dir}-other`;
    const bystander = spawn("sleep", ["30"], {
      env: { ...process.env, PAPERCLIP_RUN_SCRATCH_DIR: otherDir },
      stdio: "ignore",
    });
    const kill = vi.spyOn(process, "kill");
    try {
      for (let i = 0; i < 50 && !findRunScratchProcesses(otherDir).includes(bystander.pid!); i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(findRunScratchProcesses(otherDir)).toContain(bystander.pid);
      expect(await cleanupHeartbeatRunScratch({ scratch: mine })).toEqual({ removed: true, dir: mine.dir });
      expect(kill.mock.calls.filter(([pid]) => pid === bystander.pid)).toEqual([]);
    } finally {
      kill.mockRestore();
      bystander.kill("SIGKILL");
    }
  });

  it.skipIf(process.platform !== "linux")("matches a non-ASCII scratch path", async () => {
    const dir = "/tmp/paperclip-тести-scratch";
    const child = spawn("sleep", ["30"], { env: { ...process.env, PAPERCLIP_RUN_SCRATCH_DIR: dir }, stdio: "ignore" });
    try {
      for (let i = 0; i < 50 && !findRunScratchProcesses(dir).includes(child.pid!); i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(findRunScratchProcesses(dir)).toContain(child.pid);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it.skipIf(process.platform !== "linux")("keeps the scratch dir when /proc cannot be scanned", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({ companyId: "c", agentId: "a", runId: "run-noproc" }));
    const spy = vi.spyOn(fsSync, "readdirSync").mockImplementation(() => {
      throw new Error("EACCES");
    });
    try {
      const result = await cleanupHeartbeatRunScratch({ scratch });
      expect(result).toEqual({ removed: false, dir: scratch.dir, reason: "scratch_scan_failed" });
    } finally {
      spy.mockRestore();
    }
    await expect(fs.stat(scratch.dir)).resolves.toBeTruthy();
  });

  it.skipIf(process.platform !== "linux")("keeps the scratch dir when an environ read fails unexpectedly", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({ companyId: "c", agentId: "a", runId: "run-emfile" }));
    const spy = vi.spyOn(fsSync, "readFileSync").mockImplementation(() => {
      throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
    });
    try {
      const result = await cleanupHeartbeatRunScratch({ scratch });
      expect(result).toEqual({ removed: false, dir: scratch.dir, reason: "scratch_scan_failed" });
    } finally {
      spy.mockRestore();
    }
    await expect(fs.stat(scratch.dir)).resolves.toBeTruthy();
  });

  it.skipIf(process.platform !== "linux")("keeps the scratch dir when a process outlives SIGKILL", { timeout: 10_000 }, async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({ companyId: "c", agentId: "a", runId: "run-survivor" }));
    const survivor = spawn("sleep", ["30"], { env: { ...process.env, PAPERCLIP_RUN_SCRATCH_DIR: scratch.dir }, stdio: "ignore" });
    // Signals are swallowed, as for a process stuck in uninterruptible sleep.
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      for (let i = 0; i < 50 && !findRunScratchProcesses(scratch.dir).includes(survivor.pid!); i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const result = await cleanupHeartbeatRunScratch({ scratch });
      expect(result).toEqual({ removed: false, dir: scratch.dir, reason: "scratch_process_alive" });
    } finally {
      kill.mockRestore();
      survivor.kill("SIGKILL");
    }
    await expect(fs.stat(scratch.dir)).resolves.toBeTruthy();
  });

  it.skipIf(process.platform !== "linux")("stops a process the first scan missed", async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({ companyId: "c", agentId: "a", runId: "run-late" }));
    const late = spawn("sleep", ["30"], { env: { ...process.env, PAPERCLIP_RUN_SCRATCH_DIR: scratch.dir }, stdio: "ignore" });
    try {
      for (let i = 0; i < 50 && !findRunScratchProcesses(scratch.dir).includes(late.pid!); i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // The first /proc listing comes back empty, as when the process was forked after it.
      const spy = vi.spyOn(fsSync, "readdirSync").mockReturnValueOnce([] as never);
      try {
        expect(await cleanupHeartbeatRunScratch({ scratch })).toEqual({ removed: true, dir: scratch.dir });
      } finally {
        spy.mockRestore();
      }
      await expectStopped(late.pid!);
    } finally {
      late.kill("SIGKILL");
    }
  });

  it.skipIf(process.platform !== "linux")("sends SIGTERM before SIGKILL to a pid that appears during the grace", { timeout: 15_000 }, async () => {
    const scratch = await trackScratch(await prepareHeartbeatRunScratch({ companyId: "c", agentId: "a", runId: "run-late-grace" }));
    const env = { ...process.env, PAPERCLIP_RUN_SCRATCH_DIR: scratch.dir };
    // Ignores SIGTERM, so the grace runs out and it gets SIGKILL.
    const stubborn = spawn("sh", ["-c", "trap '' TERM; exec sleep 30"], { env, stdio: "ignore" });
    let late: ReturnType<typeof spawn> | undefined;
    const signals: Array<[number, string]> = [];
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      signals.push([pid, String(signal)]);
      // Forked while the grace for `stubborn` runs: first seen by the wait, not by the round's scan.
      if (pid === stubborn.pid && signal === "SIGTERM" && !late) late = spawn("sleep", ["30"], { env, stdio: "ignore" });
      return realKill(pid, signal);
    }) as typeof process.kill);
    try {
      for (let i = 0; i < 50 && !findRunScratchProcesses(scratch.dir).includes(stubborn.pid!); i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await cleanupHeartbeatRunScratch({ scratch })).toEqual({ removed: true, dir: scratch.dir });
      const lateSignals = signals.filter(([pid]) => pid === late?.pid).map(([, signal]) => signal);
      expect(lateSignals[0]).toBe("SIGTERM");
    } finally {
      kill.mockRestore();
      stubborn.kill("SIGKILL");
      late?.kill("SIGKILL");
    }
  });

  describe.skipIf(process.platform !== "linux")("environ unreadable (EACCES)", () => {
    /** `hiddenScans`: /proc listings that leave the pid out first, as for a process forked later. */
    async function cleanupWithUnreadable(uid: number, hiddenScans = 0) {
      const scratch = await trackScratch(await prepareHeartbeatRunScratch({ companyId: "c", agentId: "a", runId: `run-uid-${uid}` }));
      const other = spawn("sleep", ["30"], { stdio: "ignore" });
      const realRead = fsSync.readFileSync;
      const spy = vi.spyOn(fsSync, "readFileSync").mockImplementation(((file: fsSync.PathOrFileDescriptor, options?: unknown) => {
        if (file === `/proc/${other.pid}/environ`) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        if (file === `/proc/${other.pid}/status`) return `Name:\tsleep\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`;
        return realRead(file, options as never);
      }) as typeof fsSync.readFileSync);
      const realReaddir = fsSync.readdirSync;
      let listings = 0;
      const dirSpy = vi.spyOn(fsSync, "readdirSync").mockImplementation(((dir: fsSync.PathLike) => {
        const entries = realReaddir(dir) as string[];
        return listings++ < hiddenScans ? entries.filter((entry) => entry !== String(other.pid)) : entries;
      }) as typeof fsSync.readdirSync);
      try {
        return { scratch, result: await cleanupHeartbeatRunScratch({ scratch }) };
      } finally {
        dirSpy.mockRestore();
        spy.mockRestore();
        other.kill("SIGKILL");
      }
    }

    it("keeps the dir when the process is of our uid", async () => {
      const { scratch, result } = await cleanupWithUnreadable(process.getuid!());
      expect(result).toEqual({ removed: false, dir: scratch.dir, reason: "scratch_scan_failed" });
      await expect(fs.stat(scratch.dir)).resolves.toBeTruthy();
    });

    it("keeps the dir when such a process first shows up on a later scan", async () => {
      const { scratch, result } = await cleanupWithUnreadable(process.getuid!(), 1);
      expect(result).toEqual({ removed: false, dir: scratch.dir, reason: "scratch_scan_failed" });
      await expect(fs.stat(scratch.dir)).resolves.toBeTruthy();
    });

    it("skips a process of another uid", async () => {
      const { scratch, result } = await cleanupWithUnreadable(process.getuid!() + 1);
      expect(result).toEqual({ removed: true, dir: scratch.dir });
    });

    it("skips a zombie of our uid that nobody reaps", async () => {
      const scratch = await trackScratch(await prepareHeartbeatRunScratch({ companyId: "c", agentId: "a", runId: "run-zombie" }));
      // The child exits at once; its parent execs into sleep and never waits for it.
      const parent = spawn("sh", ["-c", "sh -c 'exit 0' & exec sleep 30"], { stdio: "ignore" });
      try {
        let zombie: number | undefined;
        for (let i = 0; i < 50 && zombie === undefined; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          zombie = fsSync.readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).map(Number).find((pid) => {
            try {
              const status = fsSync.readFileSync(`/proc/${pid}/status`, "utf8");
              return /^State:\s+Z/m.test(status) && new RegExp(`^PPid:\\s+${parent.pid}$`, "m").test(status);
            } catch {
              return false;
            }
          });
        }
        expect(zombie).toBeDefined();

        expect(await cleanupHeartbeatRunScratch({ scratch })).toEqual({ removed: true, dir: scratch.dir });
      } finally {
        parent.kill("SIGKILL");
      }
    });
  });
});

describe("orphaned run scratch sweep", () => {
  async function makeRoot() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-sweep-test-"));
    cleanupDirs.add(root);
    return root;
  }
  async function leave(root: string, runId: string, createdAt = new Date().toISOString()) {
    const dir = await fs.mkdtemp(path.join(root, `paperclip-run-x-${runId}-`));
    await fs.writeFile(
      path.join(dir, HEARTBEAT_RUN_SCRATCH_MARKER),
      JSON.stringify({ version: 1, companyId: "c", agentId: "a", runId, issueId: null, issueIdentifier: null, createdAt }),
    );
    return dir;
  }
  const exists = (p: string) => fs.stat(p).then(() => true, () => false);
  const states = (m: Record<string, RunScratchSweepRunState>) => async (ids: string[]) =>
    new Map(ids.map((id) => [id, m[id] ?? "missing"] as const));

  it("removes leftover attempt dirs of a terminal run, keeps active and unmarked dirs", async () => {
    const root = await makeRoot();
    const killedA = await leave(root, "run-done");
    const killedB = await leave(root, "run-done");
    const active = await leave(root, "run-live");
    const unmarked = await fs.mkdtemp(path.join(root, "paperclip-run-x-nomarker-"));
    const foreign = await fs.mkdtemp(path.join(root, "other-"));

    const result = await sweepOrphanedRunScratch({
      tmpRoot: root,
      resolveRunStates: states({ "run-done": "terminal", "run-live": "active" }),
    });

    expect(result.removed.sort()).toEqual([killedA, killedB].sort());
    expect(await exists(killedA)).toBe(false);
    expect(await exists(killedB)).toBe(false);
    expect(await exists(active)).toBe(true);
    expect(await exists(unmarked)).toBe(true);
    expect(await exists(foreign)).toBe(true);
  });

  it("limits a per-run sweep to that run", async () => {
    const root = await makeRoot();
    const a = await leave(root, "run-a");
    const b = await leave(root, "run-b");
    await sweepOrphanedRunScratch({
      tmpRoot: root,
      runId: "run-a",
      resolveRunStates: states({ "run-a": "terminal", "run-b": "terminal" }),
    });
    expect(await exists(a)).toBe(false);
    expect(await exists(b)).toBe(true);
  });

  it("keeps dirs whose run this instance cannot see, however old", async () => {
    const root = await makeRoot();
    const foreignRun = await leave(root, "run-other-instance", new Date(Date.now() - 48 * 3600_000).toISOString());
    await sweepOrphanedRunScratch({ tmpRoot: root, resolveRunStates: states({}) });
    expect(await exists(foreignRun)).toBe(true);
  });

  it("reaches orphans past the scan limit on repeated sweeps", async () => {
    const root = await makeRoot();
    const kept = [await leave(root, "run-keep1"), await leave(root, "run-keep2")];
    const orphan = await leave(root, "run-zzorphan");
    const resolveRunStates = states({ "run-keep1": "active", "run-keep2": "active", "run-zzorphan": "terminal" });
    for (let i = 0; i < 3 && (await exists(orphan)); i += 1) {
      await sweepOrphanedRunScratch({ tmpRoot: root, maxScan: 2, resolveRunStates });
    }
    expect(await exists(orphan)).toBe(false);
    expect(await exists(kept[0]!)).toBe(true);
    expect(await exists(kept[1]!)).toBe(true);
  });

  it("finds a run's dirs for a per-run sweep regardless of unrelated entries", async () => {
    const root = await makeRoot();
    for (let i = 0; i < 4; i += 1) await leave(root, `run-other${i}`);
    const target = await leave(root, "run-target");
    await sweepOrphanedRunScratch({
      tmpRoot: root,
      runId: "run-target",
      maxScan: 1,
      resolveRunStates: states({ "run-target": "terminal" }),
    });
    expect(await exists(target)).toBe(false);
  });

  it("does not follow symlinks and bounds removals per sweep", async () => {
    const root = await makeRoot();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-sweep-outside-"));
    cleanupDirs.add(outside);
    await fs.writeFile(
      path.join(outside, HEARTBEAT_RUN_SCRATCH_MARKER),
      JSON.stringify({ version: 1, companyId: "c", agentId: "a", runId: "run-t", createdAt: new Date().toISOString() }),
    );
    await fs.symlink(outside, path.join(root, "paperclip-run-x-link"));
    const dirs = [await leave(root, "run-t"), await leave(root, "run-t"), await leave(root, "run-t")];

    const result = await sweepOrphanedRunScratch({
      tmpRoot: root,
      maxRemove: 2,
      resolveRunStates: states({ "run-t": "terminal" }),
    });

    expect(await exists(outside)).toBe(true);
    expect(result.removed).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect((await Promise.all(dirs.map(exists))).filter(Boolean)).toHaveLength(1);
  });
});
