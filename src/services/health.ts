import { desc, sql } from "drizzle-orm";
import type { Dbx } from "@/db";
import { syncRun } from "@/db/schema";
import { PGBOSS_SCHEMA } from "@/lib/pg-boss";

/** Cheapest possible proof that a backend is reachable and answering. */
export async function checkLiveness(dbx: Dbx): Promise<boolean> {
  try {
    await dbx.execute(sql`select 1`);
    return true;
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Newest run by serial primary key, NOT by max(started_at): the only index is
 * (job_type, id desc), so max(started_at) would seq-scan a table growing ~122
 * rows/day. started_at defaults to insert time, so id order and insertion order
 * can only disagree by the width of a race — far below a 90-minute threshold.
 */
export async function newestSyncRun(
  dbx: Dbx,
): Promise<{ jobType: string; startedAt: Date } | null> {
  const rows = await dbx
    .select({ jobType: syncRun.jobType, startedAt: syncRun.startedAt })
    .from(syncRun)
    .orderBy(desc(syncRun.id))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * `at`'s null carries two genuinely different meanings, which is why this is
 * a tagged union rather than plain `Date | null`:
 *   - `status: "never"` — no evidence a worker has ever run here (no pgboss
 *     schema yet, or the table exists but is empty). This is a real state,
 *     not a fault.
 *   - `status: "error"` — the read itself failed (permissions, connectivity,
 *     a value that came back but didn't parse as a timestamp, ...). This
 *     says nothing about whether the worker is alive; collapsing it into
 *     "never" told an admin "no heartbeat recorded" about a worker that
 *     could be perfectly healthy, purely because *this* query couldn't
 *     answer.
 *
 * `"error"`'s `message` is a raw driver/Postgres string (e.g. "permission
 * denied for schema pgboss") — useful in `console.error` and in a log
 * aggregator, which is its only reader today. Not vetted for a browser: if a
 * future caller renders it on `/admin/sync` to answer "why did the check
 * fail", that caller is the one responsible for deciding whether an
 * unfiltered DB error string is safe to show, not this function.
 */
export type WorkerHeartbeat =
  { status: "ok"; at: Date } | { status: "never" } | { status: "error"; message: string };

/**
 * The newest pg-boss 12 registered-instance heartbeat, excluding instances
 * that stopped cleanly. This is deliberately not derived from `sync_run`: an
 * idle worker can be healthy without completing a job, and the instance table
 * exists specifically to prove process liveness on that boundary.
 *
 * `pgboss_v48` is created only after the cutover gate opens and the worker
 * starts. Missing schema/table therefore remains `"never"`; connectivity,
 * permission, and parsing failures remain `"error"` so `/admin/sync` cannot
 * call an unreadable worker healthy (or absent).
 */
export async function workerHeartbeat(dbx: Dbx): Promise<WorkerHeartbeat> {
  try {
    // Drizzle's node-postgres driver deliberately leaves timestamptz columns
    // as pg's own raw text output (`val => val` in its getTypeParser
    // override) on a raw `.execute()` — its schema-typed `.select()` is the
    // only path that maps them to `Date` — so this reads back a string like
    // `2026-08-05 21:54:25.784+00`, not a `Date`, and has to parse it itself.
    const result = await dbx.execute<{ heartbeat_on: string | null }>(
      sql`select max(heartbeat_on) as heartbeat_on
          from ${sql.identifier(PGBOSS_SCHEMA)}.instance
          where stopped_on is null`,
    );
    const raw = result.rows[0]?.heartbeat_on;
    if (!raw) return { status: "never" };
    const at = new Date(raw);
    // `"ok"` is a promise this carries a real instant — `evaluateFreshness`
    // and every caller trust `at` to feed `Date` arithmetic without checking
    // it first. An unparseable `raw` (pg-boss's own format changing, a
    // driver regression in the raw-text path this function's own comment
    // above depends on) would otherwise tag an Invalid Date "ok" and leave
    // `ageSec: NaN` to surface wherever `elapsedShort` renders it — a
    // malformed value read as "never happened" (WCAG territory, not just
    // pg-boss's), not "up to date". `"error"`, not `"never"`: `raw` being
    // NON-null means pg-boss's own maintenance loop wrote SOMETHING, so this
    // is the same "the check itself failed to produce an answer" case as the
    // catch below, not "no evidence a worker has ever run" — the evidence is
    // sitting right there, just not parseable.
    if (Number.isNaN(at.getTime())) {
      const message = `${PGBOSS_SCHEMA}.instance.heartbeat_on was not a parseable timestamp: ${raw}`;
      console.error(message);
      return { status: "error", message };
    }
    return { status: "ok", at };
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "42P01") {
      return { status: "never" };
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(message);
    return { status: "error", message };
  }
}
