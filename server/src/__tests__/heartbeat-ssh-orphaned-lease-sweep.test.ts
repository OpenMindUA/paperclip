import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, environmentLeases, environments, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { heartbeatService } from "../services/heartbeat.ts";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
const SHARED_HOST = "ssh://agent@build-host:22/srv/work";

describeEmbeddedPostgres("orphaned ssh lease sweep", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ssh-orphaned-lease-sweep-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(environmentLeases);
    await db.delete(heartbeatRuns);
    await db.delete(environments);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const environmentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Coder", role: "engineer", status: "idle",
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(environments).values({ id: environmentId, name: "Build Host", driver: "ssh", status: "active", config: {} });
    return { companyId, agentId, environmentId };
  }

  async function insertLease(ids: Awaited<ReturnType<typeof seed>>, runStatus: string | null) {
    const at = new Date(Date.now() - 60 * 60 * 1000);
    let heartbeatRunId: string | null = null;
    if (runStatus) {
      heartbeatRunId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: heartbeatRunId, companyId: ids.companyId, agentId: ids.agentId,
        invocationSource: "on_demand", status: runStatus, nextEventSeq: 1 });
    }
    const id = randomUUID();
    await db.insert(environmentLeases).values({ id, companyId: ids.companyId, environmentId: ids.environmentId,
      heartbeatRunId, status: "active", leasePolicy: "ephemeral", provider: "ssh", providerLeaseId: SHARED_HOST,
      metadata: { driver: "ssh" }, acquiredAt: at, lastUsedAt: at, createdAt: at, updatedAt: at });
    return id;
  }

  const leaseRow = async (id: string) =>
    (await db.select().from(environmentLeases).where(eq(environmentLeases.id, id)))[0];

  it("releases a cancelled run's lease and a runless lease while a live run shares the host", async () => {
    const ids = await seed();
    const cancelled = await insertLease(ids, "cancelled");
    const runless = await insertLease(ids, null);
    const live = await insertLease(ids, "running");
    const heartbeat = heartbeatService(db);

    expect(await heartbeat.sweepOrphanedActiveLeases({ backoffMs: 5 * 60 * 1000 })).toEqual({ recovered: 2 });
    await heartbeat.sweepPendingCleanupLeases({ backoffMs: 0 });

    for (const id of [cancelled, runless]) {
      const row = await leaseRow(id);
      expect(row).toMatchObject({ status: "expired", cleanupStatus: "success" });
      expect(row?.releasedAt).toBeInstanceOf(Date);
    }
    expect((await leaseRow(live))?.status).toBe("active");
  });

  it("refuses to clean up a lease of another provider that is labelled ssh", async () => {
    const ids = await seed();
    const id = await insertLease(ids, null);
    const [lease] = await db.update(environmentLeases).set({ provider: "e2b" }).where(eq(environmentLeases.id, id)).returning();

    await expect(environmentRuntimeService(db).retryPendingSandboxTeardown({ environment: null, lease: lease! }))
      .rejects.toThrow(/another provider/);
  });
});
