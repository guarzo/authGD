import { spawn } from "node:child_process";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pgBossMigration, pgBossMigrationJob } from "@/db/schema";
import { PGBOSS_OLD_SCHEMA, PGBOSS_SCHEMA, pgBossOptions } from "@/lib/pg-boss";
import { runPgBossDrop } from "@/services/pg-boss-drop";
import { BASE_ENV } from "./helpers/env";
import { setupTestDb, TEST_URL, truncateAll } from "./helpers/db";

let ctx: Awaited<ReturnType<typeof setupTestDb>>;

beforeAll(async () => {
  ctx = await setupTestDb();
});

afterAll(async () => {
  await ctx.cleanup();
});

beforeEach(async () => {
  await truncateAll(ctx.db);
  await ctx.db.execute(sql.raw(`drop schema if exists ${PGBOSS_SCHEMA} cascade`));
  await ctx.db.execute(sql.raw(`drop schema if exists ${PGBOSS_OLD_SCHEMA} cascade`));
  await ctx.db.execute(sql.raw(`create schema ${PGBOSS_OLD_SCHEMA}`));
  await ctx.db.execute(
    sql.raw(`create table ${PGBOSS_OLD_SCHEMA}.job (
      id uuid primary key,
      name text not null,
      state text not null
    )`),
  );
});

async function seedReadyLedger(sourceVersion = 24, targetVersion = 48) {
  await ctx.db.insert(pgBossMigration).values({
    phase: "cutover_ready",
    sourceVersion,
    targetVersion,
  });
}

async function seedOldJob(state: string, id = randomUUID()) {
  await ctx.db.execute(
    sql`insert into ${sql.identifier(PGBOSS_OLD_SCHEMA)}.job (id, name, state)
        values (${id}::uuid, 'test', ${state})`,
  );
  return id;
}

async function seedSupervisedActive(id: string) {
  await ctx.db.insert(pgBossMigrationJob).values({
    sourceId: id,
    originKind: "ordinary",
    sourceName: "test",
    sourceState: "active",
    targetId: randomUUID(),
    targetName: "test",
    classification: "supervised",
    resolvedAt: new Date(),
  });
}

async function startCurrentSchema() {
  const boss = new PgBoss(pgBossOptions(TEST_URL, { schedule: false, supervise: false }));
  boss.on("error", () => {});
  await boss.start();
  await ctx.db.execute(
    sql.raw(`create table ${PGBOSS_SCHEMA}.sentinel (id int primary key)`),
  );
  await ctx.db.execute(sql.raw(`insert into ${PGBOSS_SCHEMA}.sentinel values (1)`));
  await boss.stop({ graceful: false });
}

async function expectRealDropRefused(expected: string | RegExp): Promise<void> {
  await expect(runPgBossDrop({ databaseUrl: TEST_URL, dryRun: false })).rejects.toThrow(
    expected,
  );
  const schema = await ctx.db.execute(
    sql`select 1 from information_schema.schemata where schema_name = ${PGBOSS_OLD_SCHEMA}`,
  );
  expect(schema.rows).toHaveLength(1);
}

async function expectWorkerToStart(): Promise<void> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/worker/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...BASE_ENV,
      DATABASE_URL: TEST_URL,
      DISCORD_OPS_WEBHOOK_URL: "",
      SYNC_MODE: "dry-run",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output: string[] = [];
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  child.stderr.on("data", (chunk) => output.push(String(chunk)));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`worker did not start: ${output.join("")}`)),
        15_000,
      );
      child.stdout.on("data", (chunk) => {
        if (String(chunk).includes("authGD worker started")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", (code) => {
        if (!output.join("").includes("authGD worker started")) {
          clearTimeout(timer);
          reject(new Error(`worker exited ${code}: ${output.join("")}`));
        }
      });
    });
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await exited;
  }
}

describe("pg-boss legacy schema drop", () => {
  it("refuses without a cutover_ready receipt", async () => {
    await expectRealDropRefused(/cutover_ready/i);
  });

  it.each([
    [23, 48, "source version 24"],
    [24, 47, "target version 48"],
  ])("refuses receipt versions %i -> %i", async (source, target, message) => {
    await seedReadyLedger(source, target);
    await expectRealDropRefused(message);
  });

  it("refuses while a pgboss connection is active", async () => {
    await seedReadyLedger();
    const pool = new Pool({
      connectionString: TEST_URL,
      application_name: "pgboss",
      max: 1,
    });
    try {
      await pool.query("select 1");
      await expectRealDropRefused(/1 pgboss connection/i);
    } finally {
      await pool.end();
    }
  });

  it.each(["created", "retry"])("refuses a legacy %s job", async (state) => {
    await seedReadyLedger();
    await seedOldJob(state);
    await expectRealDropRefused(new RegExp(`1 ${state} job`, "i"));
  });

  it("refuses an active job without a supervised, resolved mapping", async () => {
    await seedReadyLedger();
    await seedOldJob("active");
    await expectRealDropRefused(/1 unsafe active job/i);
  });

  it("allows supervised active jobs but leaves the schema intact during dry-run", async () => {
    await seedReadyLedger();
    const activeId = await seedOldJob("active");
    await seedSupervisedActive(activeId);

    await expect(runPgBossDrop({ databaseUrl: TEST_URL, dryRun: true })).resolves.toEqual(
      {
        pgbossConnections: 0,
        createdJobs: 0,
        retryJobs: 0,
        unsafeActiveJobs: 0,
        supervisedActiveJobs: 1,
        droppedSchemas: 0,
      },
    );
    const schema = await ctx.db.execute(
      sql`select 1 from information_schema.schemata where schema_name = ${PGBOSS_OLD_SCHEMA}`,
    );
    expect(schema.rows).toHaveLength(1);
  });

  it("drops only pgboss and leaves the v48 schema and app tables usable", async () => {
    await seedReadyLedger();
    const activeId = await seedOldJob("active");
    await seedSupervisedActive(activeId);
    await startCurrentSchema();

    await expect(
      runPgBossDrop({ databaseUrl: TEST_URL, dryRun: false }),
    ).resolves.toEqual({
      pgbossConnections: 0,
      createdJobs: 0,
      retryJobs: 0,
      unsafeActiveJobs: 0,
      supervisedActiveJobs: 1,
      droppedSchemas: 1,
    });

    const schemas = await ctx.db.execute<{ schema_name: string }>(
      sql`select schema_name from information_schema.schemata
           where schema_name in (${PGBOSS_OLD_SCHEMA}, ${PGBOSS_SCHEMA})
           order by schema_name`,
    );
    expect(schemas.rows).toEqual([{ schema_name: PGBOSS_SCHEMA }]);
    await expect(
      ctx.db.execute(sql.raw(`select id from ${PGBOSS_SCHEMA}.sentinel`)),
    ).resolves.toMatchObject({ rows: [{ id: 1 }] });
    await expect(ctx.db.select().from(pgBossMigration)).resolves.toHaveLength(1);
    await expectWorkerToStart();
  }, 30_000);
});
