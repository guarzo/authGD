import { sql } from "drizzle-orm";
import type { Dbx } from "@/db";
import { pgBossMigration } from "@/db/schema";
import { PGBOSS_OLD_SCHEMA } from "@/lib/pg-boss";

export type WorkerCutoverState = "pending" | "ready" | "rolled-back";

/** Database errors deliberately propagate; only an explicit missing/pending receipt is clean. */
export async function workerCutoverState(dbx: Dbx): Promise<WorkerCutoverState> {
  const rows = await dbx
    .select({ phase: pgBossMigration.phase })
    .from(pgBossMigration)
    .limit(1);
  if (rows[0]?.phase === "cutover_ready") return "ready";
  if (rows[0]?.phase === "rollback_committed") return "rolled-back";
  if (rows[0]) return "pending";

  const old = await dbx.execute<{ installed: boolean }>(
    sql`select to_regclass(${`${PGBOSS_OLD_SCHEMA}.version`}) is not null as installed`,
  );
  // A truly fresh database has no v10 source to preserve; start v12 normally.
  return old.rows[0]?.installed ? "pending" : "ready";
}
