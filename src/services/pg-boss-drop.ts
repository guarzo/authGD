import { Pool } from "pg";
import { PGBOSS_OLD_SCHEMA } from "@/lib/pg-boss";

const EXPECTED_SOURCE_VERSION = 24;
const EXPECTED_TARGET_VERSION = 48;

export type PgBossDropResult = {
  pgbossConnections: number;
  createdJobs: number;
  retryJobs: number;
  unsafeActiveJobs: number;
  supervisedActiveJobs: number;
  droppedSchemas: number;
};

export type PgBossDropOptions = {
  databaseUrl: string;
  dryRun: boolean;
};

/**
 * Drop the retired v10 schema only after the completed cutover receipt and
 * quiescence checks all hold. Every check and the drop share one transaction.
 */
export async function runPgBossDrop(
  options: PgBossDropOptions,
): Promise<PgBossDropResult> {
  const pool = new Pool({
    connectionString: options.databaseUrl,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const ledger = await client.query<{
      phase: string;
      source_version: number | null;
      target_version: number | null;
    }>(
      `select phase, source_version, target_version
         from pg_boss_migration
        where id = 1`,
    );
    const receipt = ledger.rows[0];
    if (!receipt || receipt.phase !== "cutover_ready") {
      throw new Error("drop requires a cutover_ready receipt");
    }
    if (receipt.source_version !== EXPECTED_SOURCE_VERSION) {
      throw new Error(
        `drop requires source version ${EXPECTED_SOURCE_VERSION}, found ${receipt.source_version ?? "missing"}`,
      );
    }
    if (receipt.target_version !== EXPECTED_TARGET_VERSION) {
      throw new Error(
        `drop requires target version ${EXPECTED_TARGET_VERSION}, found ${receipt.target_version ?? "missing"}`,
      );
    }

    const connections = await client.query<{ count: string }>(`
      select count(*)::text as count
        from pg_stat_activity
       where pid <> pg_backend_pid()
         and datname = current_database()
         and application_name = 'pgboss'
    `);
    const counts = await client.query<{
      created_jobs: string;
      retry_jobs: string;
      unsafe_active_jobs: string;
      supervised_active_jobs: string;
    }>(`
      select
        count(*) filter (where j.state = 'created')::text as created_jobs,
        count(*) filter (where j.state = 'retry')::text as retry_jobs,
        count(*) filter (
          where j.state = 'active'
            and not exists (
              select 1
                from pg_boss_migration_job m
               where m.source_id = j.id
                 and m.source_state = 'active'
                 and m.classification = 'supervised'
                 and m.resolved_at is not null
            )
        )::text as unsafe_active_jobs,
        count(*) filter (
          where j.state = 'active'
            and exists (
              select 1
                from pg_boss_migration_job m
               where m.source_id = j.id
                 and m.source_state = 'active'
                 and m.classification = 'supervised'
                 and m.resolved_at is not null
            )
        )::text as supervised_active_jobs
        from ${PGBOSS_OLD_SCHEMA}.job j
    `);
    const result: PgBossDropResult = {
      pgbossConnections: Number(connections.rows[0]?.count ?? 0),
      createdJobs: Number(counts.rows[0]?.created_jobs ?? 0),
      retryJobs: Number(counts.rows[0]?.retry_jobs ?? 0),
      unsafeActiveJobs: Number(counts.rows[0]?.unsafe_active_jobs ?? 0),
      supervisedActiveJobs: Number(counts.rows[0]?.supervised_active_jobs ?? 0),
      droppedSchemas: 0,
    };

    if (result.pgbossConnections !== 0) {
      throw new Error(
        `refusing drop: ${result.pgbossConnections} pgboss connection(s) remain`,
      );
    }
    if (result.createdJobs !== 0) {
      throw new Error(`refusing drop: ${result.createdJobs} created job(s) remain`);
    }
    if (result.retryJobs !== 0) {
      throw new Error(`refusing drop: ${result.retryJobs} retry job(s) remain`);
    }
    if (result.unsafeActiveJobs !== 0) {
      throw new Error(
        `refusing drop: ${result.unsafeActiveJobs} unsafe active job(s) remain`,
      );
    }

    if (!options.dryRun) {
      await client.query(`drop schema ${PGBOSS_OLD_SCHEMA} cascade`);
      result.droppedSchemas = 1;
    }
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}
