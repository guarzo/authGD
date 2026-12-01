import { createHash, randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import { Pool, type PoolClient } from "pg";
import { PGBOSS_OLD_SCHEMA, PGBOSS_SCHEMA, pgBossOptions } from "@/lib/pg-boss";
import { createQueues, queueDefinitions } from "@/worker/queues";

const EXPECTED_SOURCE_VERSION = 24;
const EXPECTED_TARGET_VERSION = 48;
const CUTOVER_LOCK_KEY = 0x5047424d;

type Phase =
  | "copy_committed"
  | "supervision_started"
  | "supervision_committed"
  | "cutover_ready"
  | "rollback_committed";

type MigrationResult = {
  phase: Phase;
  copied: number;
  forwarded: number;
  timingsMs?: { copy: number; sendIt: number; supervision: number; total: number };
  noOp?: boolean;
};

export type CutoverFailurePoint =
  | "after-target"
  | "during-copy"
  | "after-send-it"
  | "after-copy-committed"
  | "after-supervision-started"
  | "during-supervision"
  | "before-cutover-ready";

type CutoverOptions = {
  databaseUrl: string;
  confirmWorkerZero: string;
  /** Test-only crash injection; the CLI never supplies this field. */
  failAt?: CutoverFailurePoint;
};

type SourceJob = {
  id: string;
  name: string;
  state: string;
  data: Record<string, unknown> | null;
};

type SourceSnapshot = {
  version: number;
  fingerprint: string;
  ordinary: SourceJob[];
  sendIt: SourceJob[];
  terminalCount: number;
  archiveCount: number;
};

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function assertConfirmation(value: string): void {
  if (value !== "worker=0") {
    throw new Error("cutover requires exact confirmation: worker=0");
  }
}

async function withCutoverLock<T>(
  databaseUrl: string,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5000,
  });
  const client = await pool.connect();
  try {
    const lock = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock($1) as locked",
      [CUTOVER_LOCK_KEY],
    );
    if (!lock.rows[0]?.locked) throw new Error("pg-boss cutover lock is already held");
    return await operation(client);
  } finally {
    await client
      .query("select pg_advisory_unlock($1)", [CUTOVER_LOCK_KEY])
      .catch(() => {});
    client.release();
    await pool.end();
  }
}

async function assertOldWorkerStopped(client: PoolClient): Promise<void> {
  const active = await client.query<{ count: string }>(`
    select count(*)::text as count
      from pg_stat_activity
     where pid <> pg_backend_pid()
       and datname = current_database()
       and application_name like 'pgboss%'
  `);
  if (Number(active.rows[0]?.count ?? 0) !== 0) {
    throw new Error("old pg-boss worker connection is still active");
  }
}

async function sourceSnapshot(client: PoolClient): Promise<SourceSnapshot> {
  const version = await client.query<{ version: number }>(
    `select version from ${PGBOSS_OLD_SCHEMA}.version limit 1`,
  );
  if (version.rows[0]?.version !== EXPECTED_SOURCE_VERSION) {
    throw new Error(
      `expected source pg-boss schema ${EXPECTED_SOURCE_VERSION}, found ${version.rows[0]?.version ?? "missing"}`,
    );
  }
  const jobs = await client.query<SourceJob & Record<string, unknown>>(`
    select id::text, name, state::text, data, priority, retry_limit, retry_count,
           retry_delay, retry_backoff, start_after, started_on, singleton_key,
           singleton_on, expire_in, created_on, completed_on, keep_until,
           output, dead_letter, policy
      from ${PGBOSS_OLD_SCHEMA}.job
     order by id, name
  `);
  const queues = await client.query(`
    select name, policy, retry_limit, retry_delay, retry_backoff, expire_seconds,
           retention_minutes, dead_letter, partition_name
      from ${PGBOSS_OLD_SCHEMA}.queue order by name
  `);
  const schedules = await client.query(`
    select name, cron, timezone, data, options
      from ${PGBOSS_OLD_SCHEMA}.schedule order by name
  `);
  const archive = await client.query(`
    select id::text, name, state::text from ${PGBOSS_OLD_SCHEMA}.archive order by id, name
  `);
  const ordinary = jobs.rows.filter(
    (row) =>
      row.name !== "__pgboss__send-it" &&
      ["created", "retry", "active"].includes(row.state),
  );
  const sendIt = jobs.rows.filter(
    (row) =>
      row.name === "__pgboss__send-it" &&
      ["created", "retry", "active"].includes(row.state),
  );
  const terminalCount = jobs.rows.length - ordinary.length - sendIt.length;
  return {
    version: EXPECTED_SOURCE_VERSION,
    fingerprint: digest({
      version: EXPECTED_SOURCE_VERSION,
      jobs: jobs.rows,
      queues: queues.rows,
      schedules: schedules.rows,
      archive: archive.rows,
    }),
    ordinary,
    sendIt,
    terminalCount,
    archiveCount: archive.rows.length,
  };
}

async function currentLedger(client: PoolClient) {
  const result = await client.query<{
    phase: Phase;
    source_fingerprint: string | null;
    receipt: Record<string, unknown>;
  }>(`
    select phase, source_fingerprint, receipt from pg_boss_migration where id = 1
  `);
  return result.rows[0] ?? null;
}

async function createMigrationBoss(databaseUrl: string): Promise<PgBoss> {
  const boss = new PgBoss(
    pgBossOptions(databaseUrl, {
      max: 3,
      schedule: false,
      supervise: false,
      registerInstance: false,
    }),
  );
  boss.on("error", (err) => console.error("pg-boss migration error", err));
  boss.on("warning", (warning) => console.warn("pg-boss migration warning", warning));
  await boss.start({ attempts: 1 });
  try {
    await createQueues(boss);
    return boss;
  } catch (error) {
    await boss.stop({ graceful: false }).catch(() => undefined);
    throw error;
  }
}

async function copyOrdinary(client: PoolClient): Promise<void> {
  await client.query(`
    insert into ${PGBOSS_SCHEMA}.job (
      id, name, data, state, priority, retry_limit, retry_count, retry_delay,
      retry_backoff, start_after, started_on, singleton_key, singleton_on,
      expire_seconds, deletion_seconds, created_on,
      completed_on, keep_until, output, dead_letter, policy
    )
    select j.id, j.name, j.data, j.state::text::${PGBOSS_SCHEMA}.job_state,
           j.priority, j.retry_limit, j.retry_count, j.retry_delay, j.retry_backoff,
           j.start_after, j.started_on, j.singleton_key, j.singleton_on,
           greatest(1, ceil(extract(epoch from j.expire_in))::int),
           604800, j.created_on, j.completed_on, j.keep_until, j.output,
           j.dead_letter, j.policy
      from ${PGBOSS_OLD_SCHEMA}.job j
     where j.name <> '__pgboss__send-it'
       and j.state in ('created', 'retry', 'active')
  `);
  await client.query(`
    insert into pg_boss_migration_job (
      source_id, origin_kind, source_name, source_state, target_id, target_name, classification
    )
    select id, 'ordinary', name, state::text, id, name, 'copied'
      from ${PGBOSS_OLD_SCHEMA}.job
     where name <> '__pgboss__send-it'
       and state in ('created', 'retry', 'active')
  `);
}

function targetDefaults(payload: Record<string, unknown>) {
  return {
    priority: typeof payload.priority === "number" ? payload.priority : 0,
    retryLimit: typeof payload.retryLimit === "number" ? payload.retryLimit : null,
    retryDelay: typeof payload.retryDelay === "number" ? payload.retryDelay : null,
    retryBackoff: typeof payload.retryBackoff === "boolean" ? payload.retryBackoff : null,
    expireInSeconds:
      typeof payload.expireInSeconds === "number" ? payload.expireInSeconds : null,
    retentionSeconds:
      typeof payload.retentionSeconds === "number" ? payload.retentionSeconds : null,
    deleteAfterSeconds:
      typeof payload.deleteAfterSeconds === "number" ? payload.deleteAfterSeconds : null,
    singletonKey: typeof payload.singletonKey === "string" ? payload.singletonKey : null,
    singletonSeconds:
      typeof payload.singletonSeconds === "number" ? payload.singletonSeconds : null,
    startAfter:
      typeof payload.startAfter === "string" && payload.startAfter.endsWith("Z")
        ? payload.startAfter
        : null,
    keepUntil:
      typeof payload.keepUntil === "string" && payload.keepUntil.endsWith("Z")
        ? payload.keepUntil
        : null,
  };
}

async function copySendIt(client: PoolClient, source: SourceJob): Promise<string> {
  const payload = source.data;
  if (!payload || typeof payload.name !== "string") {
    throw new Error(`send-it ${source.id} has an invalid target payload`);
  }
  if (payload.name.startsWith("__pgboss__")) {
    throw new Error(`send-it ${source.id} targets an internal queue`);
  }
  const expected = queueDefinitions().some((queue) => queue.name === payload.name);
  if (!expected)
    throw new Error(`send-it ${source.id} targets unknown queue ${payload.name}`);

  const queue = await client.query<{
    policy: string;
    retry_limit: number;
    retry_delay: number;
    retry_backoff: boolean;
    expire_seconds: number;
    retention_seconds: number;
    deletion_seconds: number;
    dead_letter: string | null;
  }>(
    `select policy, retry_limit, retry_delay, retry_backoff, expire_seconds,
            retention_seconds, deletion_seconds, dead_letter
       from ${PGBOSS_SCHEMA}.queue where name = $1`,
    [payload.name],
  );
  if (!queue.rows[0]) throw new Error(`target queue ${payload.name} is missing`);
  const q = queue.rows[0];
  const options = targetDefaults(payload);
  const data = payload.data && typeof payload.data === "object" ? payload.data : null;
  const inserted = await client.query<{ id: string; keep_until: string }>(
    `insert into ${PGBOSS_SCHEMA}.job (
       id, name, data, state, priority, retry_limit, retry_count, retry_delay,
       retry_backoff, start_after, singleton_key, singleton_on, expire_seconds,
       deletion_seconds, created_on, keep_until, dead_letter, policy
     ) values (
       $1, $2, $3, 'created', $4, $5, 0, $6, $7,
       coalesce($8::timestamptz, now()), $9,
       case when $10::int is null then null else
         to_timestamp(floor(extract(epoch from now()) / $10::int) * $10::int) at time zone 'UTC'
       end,
       $11, $13, now(), coalesce($16::timestamptz, now() + ($12 * interval '1 second')), $14, $15
     ) on conflict do nothing returning id::text, keep_until::text`,
    [
      randomUUID(),
      payload.name,
      JSON.stringify(data),
      options.priority,
      options.retryLimit ?? q.retry_limit,
      options.retryDelay ?? q.retry_delay,
      options.retryBackoff ?? q.retry_backoff,
      options.startAfter,
      options.singletonKey,
      options.singletonSeconds,
      options.expireInSeconds ?? q.expire_seconds,
      options.retentionSeconds ?? q.retention_seconds,
      options.deleteAfterSeconds ?? q.deletion_seconds,
      typeof payload.deadLetter === "string" ? payload.deadLetter : q.dead_letter,
      q.policy,
      options.keepUntil,
    ],
  );

  let targetId = inserted.rows[0]?.id;
  let targetKeepUntil = inserted.rows[0]?.keep_until;
  if (!targetId) {
    const existing = await client.query<{ id: string; keep_until: string }>(
      `select id::text, keep_until::text from ${PGBOSS_SCHEMA}.job
        where name = $1
          and coalesce(singleton_key, '') = coalesce($2::text, '')
          and state = 'created'
        order by created_on limit 1`,
      [payload.name, options.singletonKey],
    );
    targetId = existing.rows[0]?.id;
    targetKeepUntil = existing.rows[0]?.keep_until;
  }
  if (!targetId || !targetKeepUntil)
    throw new Error(`send-it ${source.id} could not be accounted for`);
  await client.query(
    `insert into pg_boss_migration_job (
       source_id, origin_kind, source_name, source_state, target_id, target_name,
       target_keep_until, classification
     ) values ($1, 'send-it', '__pgboss__send-it', $2, $3, $4, $5::timestamptz, $6)`,
    [
      source.id,
      source.state,
      targetId,
      payload.name,
      targetKeepUntil,
      inserted.rows[0] ? "forwarded" : "coalesced",
    ],
  );
  return targetId;
}

function failAt(options: CutoverOptions, point: CutoverFailurePoint): void {
  if (options.failAt === point) throw new Error(`injected migration failure: ${point}`);
}

async function validateForward(
  client: PoolClient,
  snapshot: SourceSnapshot,
): Promise<void> {
  const targetVersion = await client.query<{ version: number }>(
    `select version from ${PGBOSS_SCHEMA}.version limit 1`,
  );
  if (targetVersion.rows[0]?.version !== EXPECTED_TARGET_VERSION) {
    throw new Error(`target pg-boss schema is not ${EXPECTED_TARGET_VERSION}`);
  }
  const missing = await client.query<{ count: string }>(`
    select count(*)::text as count
      from pg_boss_migration_job m
     where not exists (
       select 1 from ${PGBOSS_SCHEMA}.job j where j.id = m.target_id and j.name = m.target_name
     )
  `);
  if (Number(missing.rows[0]?.count ?? 0) !== 0) {
    throw new Error("target copy is missing mapped jobs");
  }
  const active = await client.query<{ count: string }>(`
    select count(*)::text as count
      from ${PGBOSS_SCHEMA}.job j
      join pg_boss_migration_job m on m.target_id = j.id
     where j.state = 'active'
  `);
  if (Number(active.rows[0]?.count ?? 0) !== 0) {
    throw new Error("target still contains copied active attempts");
  }
  const internal = await client.query<{ count: string }>(
    `select count(*)::text as count from ${PGBOSS_SCHEMA}.queue where name = $1`,
    ["__pgboss__send-it"],
  );
  if (Number(internal.rows[0]?.count ?? 0) !== 0) {
    throw new Error("target unexpectedly contains the v10 send-it queue");
  }
  const orphan = await client.query<{ count: string }>(`
    select count(*)::text as count
      from ${PGBOSS_SCHEMA}.job j
     where not exists (select 1 from ${PGBOSS_SCHEMA}.queue q where q.name = j.name)
  `);
  if (Number(orphan.rows[0]?.count ?? 0) !== 0) {
    throw new Error("target contains jobs without queues");
  }
  const now = await sourceSnapshot(client);
  if (now.fingerprint !== snapshot.fingerprint) {
    throw new Error("source pg-boss schema changed during migration");
  }
}

function receiptFor(snapshot: SourceSnapshot, mappings: number) {
  const ids = [...snapshot.ordinary, ...snapshot.sendIt]
    .map((row) => `${row.name}:${row.id}`)
    .sort();
  return {
    sourceVersion: snapshot.version,
    targetVersion: EXPECTED_TARGET_VERSION,
    ordinary: snapshot.ordinary.length,
    forwarded: snapshot.sendIt.length,
    terminalExcluded: snapshot.terminalCount,
    archiveExcluded: snapshot.archiveCount,
    workerZeroConfirmed: true,
    mappings,
    sourceLiveIdsHash: digest(ids),
    sourceCountsHash: digest(snapshot.fingerprint),
  };
}

export async function runPgBossCutover(
  options: CutoverOptions,
): Promise<MigrationResult> {
  assertConfirmation(options.confirmWorkerZero);
  return withCutoverLock(options.databaseUrl, async (client) => {
    await assertOldWorkerStopped(client);
    const ledger = await currentLedger(client);
    const snapshot = await sourceSnapshot(client);

    if (ledger?.phase === "cutover_ready") {
      if (ledger.source_fingerprint !== snapshot.fingerprint) {
        throw new Error("source changed after cutover-ready receipt");
      }
      await validateForward(client, snapshot);
      return {
        phase: "cutover_ready",
        copied: snapshot.ordinary.length,
        forwarded: snapshot.sendIt.length,
        noOp: true,
      };
    }

    const freshCutover =
      !ledger ||
      ledger.phase === "rollback_committed" ||
      ledger.source_fingerprint !== snapshot.fingerprint;
    if (freshCutover) {
      // Only a cutover-ready receipt is immutable. Before readiness the target
      // is disposable: if v10 wrote after the original stop check, rebuild from
      // the newly confirmed quiesced source rather than strand the operator.
      await client.query(`drop schema if exists ${PGBOSS_SCHEMA} cascade`);
      await client.query("delete from pg_boss_migration_job");
      await client.query("delete from pg_boss_migration");
    }

    const totalStarted = performance.now();
    let copyMs = 0;
    let sendItMs = 0;
    let supervisionMs = 0;
    const boss = await createMigrationBoss(options.databaseUrl);
    try {
      failAt(options, "after-target");
      if (freshCutover) {
        await client.query("begin");
        try {
          const checked = await sourceSnapshot(client);
          if (checked.fingerprint !== snapshot.fingerprint) {
            throw new Error("source pg-boss schema changed before copy");
          }
          const copyStarted = performance.now();
          await copyOrdinary(client);
          copyMs = Math.round(performance.now() - copyStarted);
          failAt(options, "during-copy");
          const sendItStarted = performance.now();
          for (const sendIt of snapshot.sendIt) await copySendIt(client, sendIt);
          sendItMs = Math.round(performance.now() - sendItStarted);
          failAt(options, "after-send-it");
          const receipt = receiptFor(
            snapshot,
            snapshot.ordinary.length + snapshot.sendIt.length,
          );
          await client.query(
            `insert into pg_boss_migration (
               id, phase, source_version, target_version, source_fingerprint, receipt
             ) values (1, 'copy_committed', $1, $2, $3, $4::jsonb)`,
            [
              EXPECTED_SOURCE_VERSION,
              EXPECTED_TARGET_VERSION,
              snapshot.fingerprint,
              JSON.stringify(receipt),
            ],
          );
          await client.query("commit");
          failAt(options, "after-copy-committed");
        } catch (error) {
          await client.query("rollback").catch(() => {});
          throw error;
        }
      }

      await client.query(
        `update pg_boss_migration
            set phase = 'supervision_started', updated_at = now() where id = 1`,
      );
      failAt(options, "after-supervision-started");
      // supervise() also runs queue retention. Protect the complete copied live
      // set while active attempts are settled; restore ordinary jobs' exact old
      // deadlines immediately afterward, and only then validate cutover.
      await client.query(`
        update ${PGBOSS_SCHEMA}.job j
           set keep_until = greatest(j.keep_until, now() + interval '1 day')
          from pg_boss_migration_job m
         where m.target_id = j.id
           and j.state in ('created', 'retry', 'active')
      `);
      await client.query(`
        update ${PGBOSS_SCHEMA}.queue q
           set monitor_on = null
          where exists (
            select 1 from pg_boss_migration_job m
             where m.origin_kind = 'ordinary'
               and m.source_state = 'active'
               and m.target_name = q.name
          )
      `);
      await client.query(`
        update ${PGBOSS_SCHEMA}.job j
           set started_on = now() - (j.expire_seconds + 1) * interval '1 second'
          from pg_boss_migration_job m
         where m.target_id = j.id
           and m.origin_kind = 'ordinary'
           and m.source_state = 'active'
           and j.state = 'active'
      `);
      const supervisionStarted = performance.now();
      if (options.failAt === "during-supervision") {
        const active = await client.query<{ target_name: string }>(`
          select target_name from pg_boss_migration_job
           where source_state = 'active' and target_name is not null
           order by target_name limit 1
        `);
        if (!active.rows[0]?.target_name) {
          throw new Error("injected supervision failure requested without an active row");
        }
        await boss.supervise(active.rows[0].target_name, { reindex: false });
        failAt(options, "during-supervision");
      } else {
        await boss.supervise(undefined, { reindex: false });
      }
      supervisionMs = Math.round(performance.now() - supervisionStarted);
      await client.query(`
        update ${PGBOSS_SCHEMA}.job target
           set keep_until = case
             when target.state = 'retry' then
               target.start_after + (source.keep_until - source.start_after)
             else source.keep_until
           end
          from pg_boss_migration_job mapping
          join ${PGBOSS_OLD_SCHEMA}.job source on source.id = mapping.source_id
         where mapping.origin_kind = 'ordinary'
           and mapping.target_id = target.id
      `);
      await client.query(`
        update ${PGBOSS_SCHEMA}.job target
           set keep_until = mapping.target_keep_until
          from pg_boss_migration_job mapping
         where mapping.origin_kind = 'send-it'
           and mapping.target_keep_until is not null
           and mapping.target_id = target.id
      `);
      await client.query(
        `update pg_boss_migration
            set phase = 'supervision_committed', updated_at = now() where id = 1`,
      );
      await client.query(`
        update pg_boss_migration_job m
           set classification = 'supervised', resolved_at = now()
          from ${PGBOSS_SCHEMA}.job j
         where m.target_id = j.id and m.source_state = 'active'
      `);
      await validateForward(client, snapshot);
      const receipt = {
        ...receiptFor(snapshot, snapshot.ordinary.length + snapshot.sendIt.length),
        timingsMs: {
          copy: copyMs,
          sendIt: sendItMs,
          supervision: supervisionMs,
        },
      };
      failAt(options, "before-cutover-ready");
      await client.query(
        `update pg_boss_migration
            set phase = 'cutover_ready', receipt = $1::jsonb, updated_at = now()
          where id = 1`,
        [JSON.stringify(receipt)],
      );
      return {
        phase: "cutover_ready",
        copied: snapshot.ordinary.length,
        forwarded: snapshot.sendIt.length,
        timingsMs: {
          copy: copyMs,
          sendIt: sendItMs,
          supervision: supervisionMs,
          total: Math.round(performance.now() - totalStarted),
        },
      };
    } finally {
      await boss.stop({ graceful: false });
    }
  });
}

export async function runPgBossRollback(
  options: CutoverOptions,
): Promise<MigrationResult> {
  assertConfirmation(options.confirmWorkerZero);
  return withCutoverLock(options.databaseUrl, async (client) => {
    await assertOldWorkerStopped(client);
    const ledger = await currentLedger(client);
    if (ledger?.phase === "rollback_committed") {
      const count = Number(ledger.receipt.rollbackLive ?? 0);
      return {
        phase: "rollback_committed",
        copied: count,
        forwarded: 0,
        noOp: true,
      };
    }
    if (!ledger || ledger.phase !== "cutover_ready") {
      throw new Error("rollback requires a cutover_ready receipt");
    }
    const targetLive = await client.query<{ count: string }>(`
      select count(*)::text as count from ${PGBOSS_SCHEMA}.job
       where state in ('created', 'retry', 'active')
    `);
    await client.query("begin");
    try {
      await client.query(`
        delete from ${PGBOSS_OLD_SCHEMA}.job old
         where old.state in ('created', 'retry', 'active')
           and old.id in (
             select source_id from pg_boss_migration_job
           )
      `);
      await client.query(`
        insert into ${PGBOSS_OLD_SCHEMA}.job (
          id, name, priority, data, state, retry_limit, retry_count, retry_delay,
          retry_backoff, start_after, started_on, singleton_key, singleton_on,
          expire_in, created_on, completed_on, keep_until, output, dead_letter, policy
        )
        select id, name, priority, data, state::text::${PGBOSS_OLD_SCHEMA}.job_state,
               retry_limit, retry_count, retry_delay, retry_backoff, start_after,
               case when state = 'active'
                    then now() - (expire_seconds + 1) * interval '1 second'
                    else started_on end,
               singleton_key, singleton_on, expire_seconds * interval '1 second',
               created_on, null, keep_until, output, dead_letter, policy
          from ${PGBOSS_SCHEMA}.job
         where state in ('created', 'retry', 'active')
      `);
      await client.query(`
        update pg_boss_migration_job mapping
           set classification = 'rollback_skipped', resolved_at = now()
          from ${PGBOSS_SCHEMA}.job target
         where mapping.target_id = target.id
           and target.state in ('completed', 'cancelled', 'failed')
      `);
      const receipt = await client.query<{ receipt: Record<string, unknown> }>(
        "select receipt from pg_boss_migration where id = 1",
      );
      await client.query(
        `update pg_boss_migration
            set phase = 'rollback_committed', receipt = $1::jsonb, updated_at = now()
          where id = 1`,
        [
          JSON.stringify({
            ...receipt.rows[0].receipt,
            rollbackLive: Number(targetLive.rows[0]?.count ?? 0),
            rollbackLiveHash: digest(
              (
                await client.query<{ id: string }>(`
                  select id::text from ${PGBOSS_SCHEMA}.job
                   where state in ('created','retry','active') order by id
                `)
              ).rows.map((row) => row.id),
            ),
          }),
        ],
      );
      await client.query("commit");
      return {
        phase: "rollback_committed",
        copied: Number(targetLive.rows[0]?.count ?? 0),
        forwarded: 0,
      };
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    }
  });
}
