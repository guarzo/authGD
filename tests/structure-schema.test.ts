import { describe, expect, it, beforeAll, afterAll, beforeEach } from "vitest";
import { sql } from "drizzle-orm";
import { setupTestDb, truncateAll } from "./helpers/db";
import { testConfig } from "./helpers/config";
import { seedAccount, seedCharacter } from "./helpers/seed";
import { MANAGED_TABLE_NAMES } from "@/db/tables";

let ctx: Awaited<ReturnType<typeof setupTestDb>>;
beforeAll(async () => {
  ctx = await setupTestDb();
});
afterAll(async () => {
  await ctx.cleanup();
});
beforeEach(async () => {
  await truncateAll(ctx.db);
});

describe("structure monitor schema", () => {
  it("registers all four tables in MANAGED_TABLES", () => {
    for (const t of [
      "structure_holder",
      "structure_read_state",
      "structure",
      "structure_event",
    ]) {
      expect(MANAGED_TABLE_NAMES).toContain(t);
    }
  });

  it("pins structure_holder to a single row", async () => {
    const account = await seedAccount(ctx.db);
    await seedCharacter(ctx.db, testConfig(), { id: 90000001, accountId: account.id });
    await ctx.db.execute(
      sql`insert into structure_holder (id, character_id, corporation_id, designated_by) values (1, 90000001, 5, 'system')`,
    );
    await expect(
      ctx.db.execute(
        sql`insert into structure_holder (id, character_id, corporation_id, designated_by) values (2, 90000001, 5, 'system')`,
      ),
    ).rejects.toThrow();
  });

  it("rejects a second row at id = 1", async () => {
    const account = await seedAccount(ctx.db);
    await seedCharacter(ctx.db, testConfig(), { id: 90000001, accountId: account.id });
    await ctx.db.execute(
      sql`insert into structure_holder (id, character_id, corporation_id, designated_by) values (1, 90000001, 5, 'system')`,
    );
    await expect(
      ctx.db.execute(
        sql`insert into structure_holder (id, character_id, corporation_id, designated_by) values (1, 90000001, 5, 'system')`,
      ),
    ).rejects.toThrow();
  });

  it("keys structure_read_state by (kind, corporation_id)", async () => {
    await ctx.db.execute(
      sql`insert into structure_read_state (kind, corporation_id, last_attempt_at, read_status) values ('roster', 98000001, now(), 'ok')`,
    );
    await ctx.db.execute(
      sql`insert into structure_read_state (kind, corporation_id, last_attempt_at, read_status) values ('roster', 98000002, now(), 'ok')`,
    );
    await expect(
      ctx.db.execute(
        sql`insert into structure_read_state (kind, corporation_id, last_attempt_at, read_status) values ('roster', 98000001, now(), 'ok')`,
      ),
    ).rejects.toThrow();
  });

  it("carries all four alert statuses", async () => {
    const res = await ctx.db.execute(
      sql`select unnest(enum_range(null::structure_alert_status))::text as v`,
    );
    const values = res.rows.map((r) => (r as { v: string }).v);
    expect(values.sort()).toEqual(["abandoned", "pending", "seeded", "sent"]);
  });

  it("stores and rejects fuel-alert episode levels at the database boundary", async () => {
    const sentAt = new Date("2026-11-30T12:00:00.000Z");
    await ctx.db.execute(sql`
      insert into structure (
        structure_id, corporation_id, type_id, system_id, name, state,
        fuel_expires, observed_at, fuel_alert_sent_level,
        fuel_alert_pending_level, fuel_alert_sent_at
      ) values (
        1000001, 98000001, 35832, 30000142, 'Synthetic', 'online_deprecated',
        now() + interval '2 days', now(), 'low', 'critical', ${sentAt}
      )
    `);
    const stored = await ctx.db.execute(
      sql`select fuel_alert_sent_level, fuel_alert_pending_level, fuel_alert_sent_at from structure where structure_id = 1000001`,
    );
    expect(stored.rows[0]).toMatchObject({
      fuel_alert_sent_level: "low",
      fuel_alert_pending_level: "critical",
    });
    expect(new Date(String(stored.rows[0].fuel_alert_sent_at))).toEqual(sentAt);

    await expect(
      ctx.db.execute(sql`
        insert into structure (
          structure_id, corporation_id, type_id, system_id, state,
          observed_at, fuel_alert_pending_level
        ) values (1000002, 98000001, 35832, 30000142, 'online_deprecated', now(), 'urgent')
      `),
    ).rejects.toThrow();
  });
});
