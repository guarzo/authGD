import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pgBossMigration } from "@/db/schema";
import { PGBOSS_OLD_SCHEMA, PGBOSS_SCHEMA } from "@/lib/pg-boss";
import { workerCutoverState } from "@/worker/cutover-gate";
import { setupTestDb, TEST_URL, truncateAll } from "./helpers/db";
import { BASE_ENV } from "./helpers/env";

const exec = promisify(execFile);

let ctx: Awaited<ReturnType<typeof setupTestDb>>;

beforeAll(async () => {
  ctx = await setupTestDb();
});
afterAll(async () => {
  await ctx.cleanup();
});
beforeEach(async () => {
  await truncateAll(ctx.db);
  await ctx.db.execute(sql.raw(`create schema if not exists ${PGBOSS_OLD_SCHEMA}`));
  await ctx.db.execute(
    sql.raw(`create table if not exists ${PGBOSS_OLD_SCHEMA}.version (version int)`),
  );
  await ctx.db.execute(sql.raw(`delete from ${PGBOSS_OLD_SCHEMA}.version`));
  await ctx.db.execute(sql.raw(`insert into ${PGBOSS_OLD_SCHEMA}.version values (24)`));
});
afterEach(async () => {
  await ctx.db.execute(sql.raw(`drop schema if exists ${PGBOSS_OLD_SCHEMA} cascade`));
});

describe("worker cutover gate", () => {
  it("is pending before the migration ledger reaches cutover_ready", async () => {
    expect(await workerCutoverState(ctx.db)).toBe("pending");
    await ctx.db.insert(pgBossMigration).values({ phase: "copy_committed" });
    expect(await workerCutoverState(ctx.db)).toBe("pending");
  });

  it("admits a fresh installation with no legacy schema", async () => {
    await ctx.db.execute(sql.raw(`drop schema ${PGBOSS_OLD_SCHEMA} cascade`));
    expect(await workerCutoverState(ctx.db)).toBe("ready");
  });

  it("admits the worker only at cutover_ready", async () => {
    await ctx.db.insert(pgBossMigration).values({ phase: "cutover_ready" });
    expect(await workerCutoverState(ctx.db)).toBe("ready");
  });

  it("fails loudly if a v12 image starts after rollback_committed", async () => {
    await ctx.db.insert(pgBossMigration).values({ phase: "rollback_committed" });
    expect(await workerCutoverState(ctx.db)).toBe("rolled-back");
  });

  it("exits cleanly before constructing pg-boss when cutover is pending", async () => {
    await ctx.db.execute(sql.raw(`drop schema if exists ${PGBOSS_SCHEMA} cascade`));
    const result = await exec(
      process.execPath,
      ["--import", "tsx", "src/worker/index.ts"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ...BASE_ENV,
          DATABASE_URL: TEST_URL,
          SYNC_MODE: "dry-run",
        },
        timeout: 10_000,
      },
    );
    expect(result.stdout).toContain("pg-boss cutover pending");
    expect(result.stderr).toBe("");
    const schema = await ctx.db.execute(
      sql`select 1 from information_schema.schemata where schema_name = ${PGBOSS_SCHEMA}`,
    );
    expect(schema.rows).toHaveLength(0);
  });

  it("makes a rolled-back v12 worker exit non-zero", async () => {
    await ctx.db.insert(pgBossMigration).values({ phase: "rollback_committed" });
    await expect(
      exec(process.execPath, ["--import", "tsx", "src/worker/index.ts"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ...BASE_ENV,
          DATABASE_URL: TEST_URL,
          SYNC_MODE: "dry-run",
        },
        timeout: 10_000,
      }),
    ).rejects.toMatchObject({ code: 1 });
  });

  it("does not collapse a ledger read failure into pending", async () => {
    const broken = {
      select: () => {
        throw new Error("database unavailable");
      },
    } as never;
    await expect(workerCutoverState(broken)).rejects.toThrow("database unavailable");
  });
});
