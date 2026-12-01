import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PgBoss } from "pg-boss";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { sql } from "drizzle-orm";
import * as schema from "@/db/schema";
import { syncRun } from "@/db/schema";
import type { Dbx } from "@/db";
import { PGBOSS_SCHEMA, pgBossOptions } from "@/lib/pg-boss";
import { checkLiveness, newestSyncRun, workerHeartbeat } from "@/services/health";
import { setupTestDb, truncateAll, TEST_URL } from "./helpers/db";

let ctx: Awaited<ReturnType<typeof setupTestDb>>;
let boss: PgBoss;

beforeAll(async () => {
  ctx = await setupTestDb();
  boss = new PgBoss(
    pgBossOptions(TEST_URL, {
      schedule: false,
      supervise: false,
      max: 2,
      instanceHeartbeatSeconds: 3600,
    }),
  );
  boss.on("error", () => {});
  await boss.start();
});
afterAll(async () => {
  await boss.stop({ graceful: false });
  await ctx.cleanup();
});
beforeEach(async () => {
  await truncateAll(ctx.db);
});

describe("checkLiveness", () => {
  it("is true against a reachable database", async () => {
    expect(await checkLiveness(ctx.db)).toBe(true);
  });

  it("is false when Postgres is unreachable", async () => {
    const badPool = new Pool({
      connectionString: "postgres://nobody:nobody@127.0.0.1:1/none",
      connectionTimeoutMillis: 1000,
      max: 1,
    });
    const bad = { db: drizzle(badPool, { schema }), pool: badPool };
    try {
      expect(await checkLiveness(bad.db)).toBe(false);
    } finally {
      await bad.pool.end();
    }
  }, 10000);
});

describe("newestSyncRun", () => {
  it("returns null when no runs are recorded", async () => {
    expect(await newestSyncRun(ctx.db)).toBeNull();
  });

  it("returns the most recently inserted run regardless of job type", async () => {
    await ctx.db.insert(syncRun).values({ jobType: "purge" });
    await ctx.db.insert(syncRun).values({ jobType: "membership" });
    const row = await newestSyncRun(ctx.db);
    expect(row?.jobType).toBe("membership");
    expect(row?.startedAt).toBeInstanceOf(Date);
  });
});

describe("workerHeartbeat", () => {
  it("reads the registered v12 instance heartbeat", async () => {
    const stamp = new Date(Date.now() + 60 * 60 * 1000);
    const instances = await boss.getInstances();
    const instance = instances.find((row) => row.pid === process.pid && row.live);
    expect(instance).toBeDefined();
    await ctx.db.execute(
      sql`update ${sql.identifier(PGBOSS_SCHEMA)}.instance
          set heartbeat_on = ${stamp}, stopped_on = null
          where id = ${instance!.id}`,
    );
    const result = await workerHeartbeat(ctx.db);
    expect(result.status).toBe("ok");
    expect(result.status === "ok" && result.at.getTime()).toBe(stamp.getTime());
  });

  it("ignores stopped instances", async () => {
    await ctx.db.execute(
      sql`update ${sql.identifier(PGBOSS_SCHEMA)}.instance set stopped_on = now() where pid <> ${process.pid}`,
    );
    const instances = await boss.getInstances();
    const instance = instances.find((row) => row.pid === process.pid && row.live);
    expect(instance).toBeDefined();
    await ctx.db.execute(
      sql`update ${sql.identifier(PGBOSS_SCHEMA)}.instance
          set stopped_on = now()
          where id = ${instance!.id}`,
    );
    expect(await workerHeartbeat(ctx.db)).toEqual({ status: "never" });
    await ctx.db.execute(
      sql`update ${sql.identifier(PGBOSS_SCHEMA)}.instance
          set stopped_on = null
          where id = ${instance!.id}`,
    );
  });

  it("falls open to never when the instance table does not exist", async () => {
    const undefinedTable: Dbx = {
      execute: async () => {
        const err = new Error(
          'relation "pgboss_v48.instance" does not exist',
        ) as Error & {
          code?: string;
        };
        err.code = "42P01";
        throw err;
      },
    } as unknown as Dbx;
    expect(await workerHeartbeat(undefinedTable)).toEqual({ status: "never" });
  });

  it("reports error when the read fails for another reason", async () => {
    const brokenConnection: Dbx = {
      execute: async () => {
        const err = new Error("permission denied for schema pgboss_v48") as Error & {
          code?: string;
        };
        err.code = "42501";
        throw err;
      },
    } as unknown as Dbx;
    expect(await workerHeartbeat(brokenConnection)).toEqual({
      status: "error",
      message: "permission denied for schema pgboss_v48",
    });
  });

  it("reports error when heartbeat_on is not parseable", async () => {
    const malformedTimestamp: Dbx = {
      execute: async () => ({ rows: [{ heartbeat_on: "not-a-timestamp" }] }),
    } as unknown as Dbx;
    const result = await workerHeartbeat(malformedTimestamp);
    expect(result.status).toBe("error");
    expect(result.status === "error" && result.message).toMatch(/not-a-timestamp/);
  });
});
