import { sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "@/db";
import { PGBOSS_SCHEMA, pgBossOptions } from "@/lib/pg-boss";
import { QUEUES, createQueues, globalSingletonKey, scheduleJobs } from "@/worker/queues";
import { TEST_URL } from "./helpers/db";

let boss: PgBoss;
beforeAll(async () => {
  boss = new PgBoss(pgBossOptions(TEST_URL));
  boss.on("error", () => {});
  await boss.start();
  await createQueues(boss);
});
afterAll(async () => {
  await boss.stop({ graceful: false });
});

describe("worker queues", () => {
  it("constructs pg-boss for the cutover schema explicitly", () => {
    expect(PGBOSS_SCHEMA).toBe("pgboss_v48");
    expect(pgBossOptions("postgres://example.test/authgd")).toMatchObject({
      connectionString: "postgres://example.test/authgd",
      schema: "pgboss_v48",
    });
  });

  it("never sends immutable fields to updateQueue and refuses a wrong installed policy", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const fake = {
      createQueue: vi.fn(async () => {}),
      updateQueue: vi.fn(async (_name: string, options: Record<string, unknown>) => {
        updates.push(options);
        if ("policy" in options || "partition" in options || "name" in options) {
          throw new Error("queue policy cannot be changed after creation");
        }
      }),
      getQueue: vi.fn(async (name: string) => {
        if (name === QUEUES.deadLetter)
          return { name, policy: "standard", partition: false, deadLetter: null };
        return {
          name,
          policy: name === QUEUES.contacts ? "standard" : "short",
          partition: false,
        };
      }),
    } as unknown as PgBoss;

    await expect(createQueues(fake)).rejects.toThrow(
      /contacts.*policy.*cannot be changed/i,
    );
    expect(updates.every((options) => !("policy" in options))).toBe(true);
    expect(updates.every((options) => !("partition" in options))).toBe(true);
    expect(updates.every((options) => !("name" in options))).toBe(true);
  });

  it.each([QUEUES.fleetSource, QUEUES.fleetAutomatic])(
    "%s cadence is neither cron nor generic 60-second retry, including after startup repair",
    async (queue) => {
      await boss.updateQueue(queue, {
        retryLimit: 5,
        retryDelay: 60,
        retryBackoff: true,
      });
      await createQueues(boss);
      expect(await boss.getQueue(queue)).toMatchObject({
        retryLimit: 0,
        retryDelay: 0,
        retryBackoff: false,
        expireInSeconds: 30,
        retentionSeconds: 60,
      });
      await scheduleJobs(boss);
      expect((await boss.getSchedules()).some((s) => s.name === queue)).toBe(false);
    },
  );
  it("coalesces duplicate sends via singletonKey", async () => {
    const key = `test-${Date.now()}`; // unique per run: pg-boss state persists
    const first = await boss.send(
      QUEUES.contacts,
      { jobType: "contacts" },
      { singletonKey: key },
    );
    const second = await boss.send(
      QUEUES.contacts,
      { jobType: "contacts" },
      { singletonKey: key },
    );
    expect(first).not.toBeNull();
    expect(second).toBeNull(); // coalesced
  });

  it("applies one schedule per queue, each carrying its global singleton key", async () => {
    await scheduleJobs(boss);
    const schedules = await boss.getSchedules();
    const byName = new Map(schedules.map((s) => [s.name, s]));
    expect(byName.get(QUEUES.membership)?.cron).toBe("*/30 * * * *");
    expect(byName.get(QUEUES.membershipRecheck)?.cron).toBe("0 4 * * 0");
    expect(byName.get(QUEUES.contacts)?.cron).toBe("5 * * * *");
    expect(byName.get(QUEUES.wanderer)?.cron).toBe("10 * * * *");
    expect(byName.get(QUEUES.discordRoles)?.cron).toBe("15 * * * *");
    expect(byName.get(QUEUES.tokenHealth)?.cron).toBe("0 3 * * *");
    expect(byName.get(QUEUES.purge)?.cron).toBe("30 3 * * *");
    expect(byName.get(QUEUES.location)?.cron).toBe("2,17,32,47 * * * *");
    // Scheduled ticks coalesce with dispatcher-emitted global sends only if
    // both name the same key. This asserts the registered schedule against
    // `globalSingletonKey` for EVERY queue rather than spot-checking two:
    // that function is the one definition the dispatcher also calls, so a
    // rename there now has to survive both sides or this fails. It used to be
    // four hand-copied literals across two files with nothing cross-checking
    // them, and discord-roles is the one that does not follow the pattern.
    for (const [name, s] of byName) {
      expect(s.options, name).toMatchObject({ singletonKey: globalSingletonKey(name) });
    }
    expect(byName.get(QUEUES.discordRoles)?.options).toMatchObject({
      singletonKey: "roles:all",
    });
  });

  it("repairs mutable retry and dead-letter settings without touching immutable fields", async () => {
    await boss.updateQueue(QUEUES.contacts, {
      retryLimit: 1,
      retryDelay: 1,
      retryBackoff: false,
      deadLetter: null,
    });
    await boss.updateQueue(QUEUES.fleetSource, {
      retryLimit: 3,
      retryDelay: 15,
      retryBackoff: true,
      deadLetter: QUEUES.contacts,
    });

    await createQueues(boss);

    expect(await boss.getQueue(QUEUES.contacts)).toMatchObject({
      retryLimit: 5,
      retryDelay: 60,
      retryBackoff: true,
      deadLetter: QUEUES.deadLetter,
    });
    expect(await boss.getQueue(QUEUES.fleetSource)).toMatchObject({
      retryLimit: 0,
      retryDelay: 0,
      retryBackoff: false,
      deadLetter: null,
    });
  });

  it("refuses to start when an installed queue has the wrong immutable policy", async () => {
    const { db, pool } = createDb(TEST_URL);
    try {
      await db.execute(
        sql`UPDATE ${sql.identifier(PGBOSS_SCHEMA)}.queue SET policy = 'standard' WHERE name = ${QUEUES.contacts}`,
      );
      await expect(createQueues(boss)).rejects.toThrow(
        /contacts.*policy.*cannot be changed/i,
      );
    } finally {
      await db.execute(
        sql`UPDATE ${sql.identifier(PGBOSS_SCHEMA)}.queue SET policy = 'short' WHERE name = ${QUEUES.contacts}`,
      );
      await pool.end();
    }
  });

  it("refuses to start when the DLQ itself has a dead-letter target (uncleanable)", async () => {
    // Set the one misconfiguration updateQueue cannot repair…
    await boss.updateQueue(QUEUES.deadLetter, {
      deadLetter: QUEUES.contacts,
    });
    try {
      await expect(createQueues(boss)).rejects.toThrow(/dead-letter target/);
    } finally {
      // …and clear it with the documented manual fix so later tests (and
      // reruns against the persistent test DB) start clean.
      const { db, pool } = createDb(TEST_URL);
      await db.execute(
        sql`UPDATE ${sql.identifier(PGBOSS_SCHEMA)}.queue SET dead_letter = NULL WHERE name = ${QUEUES.deadLetter}`,
      );
      await pool.end();
    }
  });
});
