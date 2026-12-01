import { sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import PgBoss10 from "pg-boss-v10";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { outbox, pgBossMigration, pgBossMigrationJob } from "@/db/schema";
import { runPurgeJob } from "@/jobs/purge";
import { PGBOSS_OLD_SCHEMA, PGBOSS_SCHEMA, pgBossOptions } from "@/lib/pg-boss";
import { runPgBossCutover, runPgBossRollback } from "@/services/pg-boss-migration";
import { QUEUES, queueDefinitions, scheduleJobs } from "@/worker/queues";
import { setupTestDb, truncateAll, TEST_URL } from "./helpers/db";

let ctx: Awaited<ReturnType<typeof setupTestDb>>;

beforeAll(async () => {
  ctx = await setupTestDb();
});
afterAll(async () => {
  await ctx.cleanup();
});
beforeEach(async () => {
  await truncateAll(ctx.db);
  await ctx.db.execute(sql.raw(`DROP SCHEMA IF EXISTS ${PGBOSS_SCHEMA} CASCADE`));
  await ctx.db.execute(sql.raw(`DROP SCHEMA IF EXISTS ${PGBOSS_OLD_SCHEMA} CASCADE`));
});

async function seedV10(bulkJobs = 0) {
  const boss = new PgBoss10({ connectionString: TEST_URL });
  boss.on("error", () => {});
  await boss.start();
  try {
    for (const definition of queueDefinitions()) {
      const options = { ...definition.create } as Record<string, unknown>;
      if (typeof options.retentionSeconds === "number") {
        options.retentionMinutes = Math.max(1, options.retentionSeconds / 60);
        delete options.retentionSeconds;
      }
      await boss.createQueue(definition.name, options as never);
    }
    await boss.schedule(
      QUEUES.contacts,
      "5 * * * *",
      { jobType: QUEUES.contacts },
      {
        singletonKey: "contacts:all",
      },
    );

    const createdId = (await boss.send(
      QUEUES.contacts,
      { jobType: "created" },
      { singletonKey: "migration:created", retryLimit: 4, retryDelay: 7 },
    ))!;
    const coalescedId = (await boss.send(
      QUEUES.membership,
      { jobType: "already-queued-tick" },
      { singletonKey: "membership:all" },
    ))!;
    await ctx.db.execute(
      sql`update pgboss.job set keep_until = now() - interval '1 second' where id = ${createdId}`,
    );
    const retryId = (await boss.send(
      QUEUES.membership,
      { jobType: "retry" },
      { singletonKey: "migration:retry", retryLimit: 5, retryDelay: 11 },
    ))!;
    await ctx.db.execute(
      sql`update pgboss.job set state = 'retry', retry_count = 2, start_after = now() + interval '5 minutes' where id = ${retryId}`,
    );

    const activeId = (await boss.send(
      QUEUES.discordRoles,
      { jobType: "active" },
      { singletonKey: "roles:all", retryLimit: 5 },
    ))!;
    const active = await boss.fetch(QUEUES.discordRoles, { batchSize: 1 });
    expect(active[0]?.id).toBe(activeId);
    const activePeerId = (await boss.send(
      QUEUES.discordRoles,
      { jobType: "active-peer" },
      { singletonKey: "roles:all" },
    ))!;
    const activeDlqId = (await boss.send(
      QUEUES.location,
      { jobType: "active-dlq" },
      { singletonKey: "location:all", retryLimit: 0 },
    ))!;
    expect((await boss.fetch(QUEUES.location, { batchSize: 1 }))[0]?.id).toBe(
      activeDlqId,
    );
    const deadLetterId = (await boss.send(QUEUES.deadLetter, {
      jobType: "dead-letter-live",
    }))!;
    const sendItId = (await boss.send("__pgboss__send-it", {
      name: QUEUES.membership,
      data: { jobType: "pending-tick" },
      singletonKey: "membership:all",
    }))!;
    const unkeyedTargetId = (await boss.send(QUEUES.purge, {
      jobType: "unkeyed-target",
    }))!;
    const unkeyedSendItId = (await boss.send("__pgboss__send-it", {
      name: QUEUES.purge,
      data: { jobType: "unkeyed-tick" },
    }))!;

    for (let index = 0; index < bulkJobs; index += 1) {
      await boss.send(
        QUEUES.purge,
        { jobType: "rehearsal", index },
        { singletonKey: `rehearsal:${index}` },
      );
    }
    const terminalId = await boss.send(
      QUEUES.purge,
      { jobType: "terminal" },
      { singletonKey: "migration:terminal" },
    );
    expect(terminalId).toBeTruthy();
    await ctx.db.execute(
      sql`update pgboss.job set state = 'completed', completed_on = now() where id = ${terminalId}`,
    );
    await ctx.db.execute(sql`
    insert into pgboss.archive
    select j.*, now() from pgboss.job j where id = ${terminalId}
  `);
    await ctx.db.execute(sql`delete from pgboss.job where id = ${terminalId}`);

    return {
      createdId,
      coalescedId,
      retryId,
      activeId,
      activePeerId,
      activeDlqId,
      deadLetterId,
      sendItId,
      unkeyedTargetId,
      unkeyedSendItId,
      terminalId,
    };
  } finally {
    await boss.stop({ graceful: true, wait: true });
  }
}

async function liveIds(schema: string) {
  const result = await ctx.db.execute<{ id: string }>(
    sql.raw(
      `SELECT id::text AS id FROM ${schema}.job WHERE state IN ('created','retry','active') ORDER BY id`,
    ),
  );
  return result.rows.map((row) => row.id);
}

describe("pg-boss 10 to 12 cutover", () => {
  it("copies every live shape, forwards send-it once, supervises active work, and resumes as a no-op", async () => {
    const seeded = await seedV10(250);
    const sourceBefore = await liveIds(PGBOSS_OLD_SCHEMA);

    const cutoverStarted = performance.now();
    const first = await runPgBossCutover({
      databaseUrl: TEST_URL,
      confirmWorkerZero: "worker=0",
    });
    const cutoverMs = Math.round(performance.now() - cutoverStarted);
    expect(first.phase).toBe("cutover_ready");
    expect(first.timingsMs).toEqual({
      copy: expect.any(Number),
      sendIt: expect.any(Number),
      supervision: expect.any(Number),
      total: expect.any(Number),
    });
    expect(first.copied).toBe(sourceBefore.length - 2);
    expect(first.forwarded).toBe(2);

    const targetRows = await ctx.db.execute<{
      id: string;
      name: string;
      state: string;
      retry_count: number;
      singleton_key: string | null;
      data: unknown;
    }>(
      sql.raw(`SELECT id::text, name, state::text, retry_count, singleton_key, data
               FROM ${PGBOSS_SCHEMA}.job ORDER BY id`),
    );
    expect(targetRows.rows.map((row) => row.id)).toContain(seeded.createdId);
    expect(targetRows.rows.map((row) => row.id)).toContain(seeded.retryId);
    expect(targetRows.rows.map((row) => row.id)).toContain(seeded.deadLetterId);
    expect(targetRows.rows.map((row) => row.id)).not.toContain(seeded.terminalId);
    expect(targetRows.rows.map((row) => row.id)).not.toContain(seeded.sendItId);
    expect(targetRows.rows.find((row) => row.id === seeded.retryId)).toMatchObject({
      state: "retry",
      retry_count: 2,
    });
    expect(
      targetRows.rows.filter(
        (row) => row.name === QUEUES.discordRoles && row.singleton_key === "roles:all",
      ),
    ).toHaveLength(2);
    expect(targetRows.rows.filter((row) => row.name === QUEUES.discordRoles)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "active" })]),
    );
    // The already-queued singleton is the one forwarded result; no duplicate
    // target job containing the pending source payload is created.
    expect(
      targetRows.rows.filter(
        (row) => row.name === QUEUES.membership && row.singleton_key === "membership:all",
      ),
    ).toHaveLength(1);

    const receiptRows = await ctx.db.select().from(pgBossMigrationJob);
    expect(receiptRows).toHaveLength(sourceBefore.length);
    expect(receiptRows.filter((row) => row.originKind === "send-it")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceId: seeded.sendItId,
          targetId: seeded.coalescedId,
          targetName: QUEUES.membership,
          classification: "coalesced",
        }),
        expect.objectContaining({
          sourceId: seeded.unkeyedSendItId,
          targetId: seeded.unkeyedTargetId,
          targetName: QUEUES.purge,
          classification: "coalesced",
        }),
      ]),
    );
    const [ledger] = await ctx.db.select().from(pgBossMigration);
    expect(ledger.phase).toBe("cutover_ready");
    expect(JSON.stringify(ledger.receipt)).not.toContain("pending-tick");
    expect(JSON.stringify(ledger.receipt)).not.toContain(seeded.createdId);

    const second = await runPgBossCutover({
      databaseUrl: TEST_URL,
      confirmWorkerZero: "worker=0",
    });
    expect(second).toMatchObject({ phase: "cutover_ready", noOp: true });
    expect(await liveIds(PGBOSS_OLD_SCHEMA)).toEqual(sourceBefore);

    const target = new PgBoss(
      pgBossOptions(TEST_URL, { schedule: false, supervise: false }),
    );
    target.on("error", () => {});
    await target.start();
    let newId = "";
    try {
      await scheduleJobs(target);
      expect(await target.getSchedules()).toHaveLength(11);
      await ctx.db.insert(outbox).values({
        payload: { kind: "all" },
        createdAt: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000),
        dispatchedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
      });
      const firstReplay = await runPurgeJob({ db: ctx.db });
      const secondReplay = await runPurgeJob({ db: ctx.db });
      expect(firstReplay).toMatchObject({ status: "ok", counts: { outbox: 1 } });
      expect(secondReplay).toMatchObject({ status: "ok", counts: { outbox: 0 } });
      expect(await ctx.db.select().from(outbox)).toHaveLength(0);
      expect(
        await target.send(
          QUEUES.membership,
          { jobType: "duplicate" },
          {
            singletonKey: "membership:all",
          },
        ),
      ).toBeNull();
      const completed = await target.fetch(QUEUES.contacts, { batchSize: 10 });
      const copied = completed.find((job) => job.id === seeded.createdId);
      expect(copied).toBeDefined();
      await target.complete(QUEUES.contacts, copied!.id);
      newId = (await target.send(
        QUEUES.purge,
        { jobType: "new-v12" },
        { singletonKey: "new-v12" },
      ))!;
    } finally {
      await target.stop({ graceful: true, timeout: 30_000 });
    }

    const rollbackStarted = performance.now();
    const rollback = await runPgBossRollback({
      databaseUrl: TEST_URL,
      confirmWorkerZero: "worker=0",
    });
    const rollbackMs = Math.round(performance.now() - rollbackStarted);
    console.info(
      `[pg-boss migration rehearsal] sourceLive=${sourceBefore.length} cutoverMs=${cutoverMs} copyMs=${first.timingsMs?.copy} sendItMs=${first.timingsMs?.sendIt} supervisionMs=${first.timingsMs?.supervision} rollbackMs=${rollbackMs}`,
    );
    expect(rollback.phase).toBe("rollback_committed");
    await expect(
      runPgBossRollback({ databaseUrl: TEST_URL, confirmWorkerZero: "worker=0" }),
    ).resolves.toMatchObject({
      phase: "rollback_committed",
      noOp: true,
    });
    const labelled = await ctx.db.select().from(pgBossMigrationJob);
    expect(
      labelled.find((row) => row.sourceId === seeded.createdId)?.classification,
    ).toBe("rollback_skipped");
    expect(
      labelled.some(
        (row) => row.sourceState === "active" && row.classification === "supervised",
      ),
    ).toBe(true);
    const restored = await liveIds(PGBOSS_OLD_SCHEMA);
    expect(restored).not.toContain(seeded.createdId);
    expect(restored).toContain(seeded.retryId);
    expect(restored).toContain(newId);
    expect(restored).not.toContain(seeded.sendItId);

    const old = new PgBoss10({ connectionString: TEST_URL });
    old.on("error", () => {});
    await old.start();
    try {
      await expect(old.getQueue(QUEUES.membership)).resolves.toBeTruthy();
    } finally {
      await old.stop({ graceful: true, wait: true });
    }

    const recutover = await runPgBossCutover({
      databaseUrl: TEST_URL,
      confirmWorkerZero: "worker=0",
    });
    expect(recutover).toMatchObject({ phase: "cutover_ready" });
    expect(recutover.noOp).not.toBe(true);
  }, 60_000);

  it.each([
    "after-target",
    "during-copy",
    "after-send-it",
    "after-copy-committed",
    "after-supervision-started",
    "during-supervision",
    "before-cutover-ready",
  ] as const)(
    "resumes safely after a crash at %s",
    async (failAt) => {
      const seeded = await seedV10();
      await expect(
        runPgBossCutover({
          databaseUrl: TEST_URL,
          confirmWorkerZero: "worker=0",
          failAt,
        }),
      ).rejects.toThrow(new RegExp(failAt));

      if (failAt === "after-copy-committed") {
        const brieflyRestarted = new PgBoss10({
          connectionString: TEST_URL,
          schedule: false,
          supervise: false,
        });
        brieflyRestarted.on("error", () => {});
        await brieflyRestarted.start();
        try {
          await brieflyRestarted.send(QUEUES.purge, {
            jobType: "new-v10-after-crash",
          });
        } finally {
          await brieflyRestarted.stop({ graceful: true, wait: true });
        }
      }

      const resumed = await runPgBossCutover({
        databaseUrl: TEST_URL,
        confirmWorkerZero: "worker=0",
      });
      expect(resumed.phase).toBe("cutover_ready");
      const mappings = await ctx.db.select().from(pgBossMigrationJob);
      expect(new Set(mappings.map((row) => row.sourceId)).size).toBe(mappings.length);
      expect(mappings.some((row) => row.sourceId === seeded.sendItId)).toBe(true);
    },
    30_000,
  );

  it("refuses to copy while an old pg-boss connection remains", async () => {
    const old = new PgBoss10({ connectionString: TEST_URL });
    old.on("error", () => {});
    await old.start();
    try {
      await expect(
        runPgBossCutover({ databaseUrl: TEST_URL, confirmWorkerZero: "worker=0" }),
      ).rejects.toThrow(/old pg-boss worker connection/i);
    } finally {
      await old.stop({ graceful: true, wait: true });
    }
  });

  it("refuses copy without the operator's worker-zero confirmation", async () => {
    await expect(
      runPgBossCutover({ databaseUrl: TEST_URL, confirmWorkerZero: "worker=1" }),
    ).rejects.toThrow(/worker=0/i);
  });
});
