# authGD operations

## Deploy (Fly.io)

One image, two process groups (`web`, `worker`) plus a release command that
runs migrations before each deploy (`fly.toml`).

First deploy:

```bash
fly launch --no-deploy          # reuses fly.toml; create the app, don't deploy
fly postgres create             # or attach an existing cluster
fly postgres attach <pg-app>    # sets DATABASE_URL
fly secrets set \
  SESSION_COOKIE_NAME=authgd_session \
  TOKEN_ENCRYPTION_KEY=<base64 of 32 random bytes> \
  APP_BASE_URL=https://<public-hostname> \
  ALLIANCE_ID=... \
  BOOTSTRAP_ADMIN_CHARACTER_IDS=... \
  EVE_SSO_CLIENT_ID=... EVE_SSO_CLIENT_SECRET=... \
  EVE_SSO_SCOPES="esi-characters.read_contacts.v1 esi-characters.write_contacts.v1 esi-ui.open_window.v1 esi-location.read_location.v1 esi-universe.read_structures.v1 esi-location.read_online.v1" \
  DISCORD_CLIENT_ID=... DISCORD_CLIENT_SECRET=... DISCORD_BOT_TOKEN=... \
  DISCORD_GUILD_ID=... DISCORD_ROLE_ID_MEMBER=... DISCORD_ROLE_ID_ASSOCIATE=... \
  DISCORD_ROLE_ID_ALUMNI=... DISCORD_OPS_WEBHOOK_URL=... \
  WANDERER_BASE_URL=... WANDERER_API_KEY=... WANDERER_ACL_ID=... \
  STANDINGS_LABEL=authgd STANDINGS_VALUE=5 \
  ESI_CONTACT="you@example.com" \
  SYNC_MODE=live
fly deploy
```

Set `APP_BASE_URL` to the hostname you intend to keep. If a custom domain is
coming, use it from the start rather than the `<app>.fly.dev` default: OAuth
redirect URIs derive from this value, so changing it later means re-registering
the callback URLs with both EVE SSO and Discord.

Deploy at `web=1`. Scaling to `web=2` comes after the connection-headroom
check below — two web machines double the pool count against one small
Postgres, so the check is the gate, not a formality.

`TOKEN_ENCRYPTION_KEY`: `openssl rand -base64 32`. Rotating it invalidates
every stored EVE refresh token (members re-auth); treat it as unrotatable.

## pg-boss 10 → 12 cutover

This is a planned, operator-run cutover from the retained schema-24 `pgboss`
installation to schema-48 `pgboss_v48`. The release is safe to auto-deploy while
the worker is stopped: the new worker reads the Drizzle cutover ledger before it
constructs pg-boss. A missing or pending receipt makes that worker exit 0 without
creating `pgboss_v48`, registering schedules or dispatching outbox rows.

Do not run this command during an ordinary deploy. A database snapshot is still a
last-resort recovery point, not the normal rollback path.

### Forward cutover

1. Confirm the rehearsal receipt for the exact candidate image. Run the migration
   rehearsal from this PR and retain its test output: copied and send-it hashes/counts
   reconcile, all copied active rows were supervised, rollback skipped completed
   work, and typecheck/lint/format/build/tests are green for that image. Also record
   the currently running release/image identifier from `fly releases -a authgd`
   and `fly machines list -a authgd`; rollback requires that exact pre-cutover
   image.
2. Scale the single worker to zero and wait until its machine has stopped. The web
   process stays available; it can continue app writes and add outbox rows, but it
   does not call pg-boss. Confirm on `fly machines list -a authgd` that no worker
   machine is started. Take a fresh normal managed-database snapshot immediately
   before merge/copy; do not accept a recovery point whose age is unknown.
3. Merge the implementation PR. `main` auto-deploys; no separate `fly deploy` is
   part of this runbook. The release command creates the cutover-ledger tables. On
   a first cutover with no ledger, confirm the fixed
   `pg-boss cutover pending; worker remains stopped` exit. After a previous
   `rollback_committed`, a v12 worker instead fails loudly and uses the normal
   boot-failure alert/restart path; keep the process group at zero until step 4
   completes. If scale-to-zero removed every worker machine, neither line will
   appear. A clean pending-gate exit is not a restart request.
4. From an authenticated Fly SSH session on a newly deployed web machine, run:

   ```bash
   npm run pgboss:cutover -- worker=0
   ```

   The literal argument is the operator's confirmation. The command separately
   acquires its advisory cutover lock, rejects any remaining pg-boss connection in
   the current database, verifies source schema 24, installs target schema 48, and
   prints one count-only JSON result. A mismatch, refusal or non-zero exit leaves
   the gate closed; do not start the worker. Before `cutover_ready`, the command is
   resumable: it verifies the current worker-zero state and rebuilds a disposable
   target copy from schema 24 if that source changed since an earlier interrupted
   attempt. Correct the named precondition and run the identical command again.
5. Inspect the result. In `fly postgres connect -a <pg-app> -d <database>`, run:

   ```sql
   select phase, source_version, target_version, receipt, updated_at
     from pg_boss_migration where id = 1;
   select origin_kind, source_state, target_name, classification, count(*)
     from pg_boss_migration_job
    group by origin_kind, source_state, target_name, classification
    order by 1, 2, 3, 4;
   ```

   Continue only at `cutover_ready` with source 24, target 48, one mapping for each
   ordinary/send-it source receipt, and expected classification totals. The receipt
   contains counts, timings and hashes only; do not proceed if payloads or raw job
   IDs appear.
6. Start exactly one v12 worker. If worker count zero left no machine, use
   `fly scale count worker=1`. If the auto-deployed worker clean-exited and the
   machine is stopped, run `fly machine start <worker-machine-id>` for that exact
   machine. Never start the old image alongside v12.
7. Verify on `fly logs -a authgd` that exactly one worker prints
   `authGD worker started`. Check the heartbeat and queue depth in the same
   authenticated Postgres session:

   ```sql
   select max(heartbeat_on) as heartbeat_on,
          count(*) filter (
            where stopped_on is null
              and heartbeat_on > now() - heartbeat_seconds * 3 * interval '1 second'
          ) as live
     from pgboss_v48.instance;
   select name, state, count(*) from pgboss_v48.job
    group by name, state order by name, state;
   ```

   Require `live = 1`, a heartbeat no older than 90 seconds, copied jobs draining,
   and the public outbox backlog falling. To prove singleton coalescing, use the
   existing admin Re-run for one scheduled queue twice immediately; the second
   press must not create a second `created` row for the same global key (an in-flight
   row may already be `retry`/`active`, depending on timing). Watch
   logs and the admin sync page for one full occurrence of every hourly/daily/
   weekly cadence involved, plus one retry or DLQ cycle; this is also the beginning
   of the eight-day soak.
8. Retain `pgboss` for at least eight full days after cutover. That covers the
   existing 30-minute retry/backoff window and every currently defined cron
   cadence, including the weekly membership recheck. Deleting either schema is a
   separate, future change. The command never deletes `pgboss`; before
   `cutover_ready` it may drop and recreate the disposable `pgboss_v48` target when
   repairing an interrupted copy.

### Receipt-driven rollback

For every rollback after `cutover_ready`, stop v12 first and keep every worker at
zero, then run the receipt-driven reverse-copy command from the deployed candidate
image. This is required even if no v12 handler visibly completed: skipping it
leaves a valid readiness receipt and a replayable target copy. Never point v10 at
`pgboss_v48`.

```bash
npm run pgboss:rollback -- worker=0
```

Run this on an authenticated web machine over the same Fly SSH path as the forward
command. The reverse transaction deletes the old live rows represented by the forward
receipt and replaces them with every live v12 `created`, `retry` or `active` row,
including jobs created after cutover. A v12 job already `completed`, `cancelled`
or terminal `failed` is deliberately absent from the reverse live set, so v10
does not replay it. Active rows are restored as expired attempts so v10 applies
its normal at-least-once retry/DLQ behavior before handlers run. The command prints
counts and a hash, never payloads or raw IDs. Scheduled work remains at-least-once:
if an old send-it row was active at a crash, forwarding it can intentionally repeat
that tick; app handlers and their singleton keys must absorb that duplicate.

Continue only on `rollback_committed`, verified with the receipt query above. A
failure before `cutover_ready` is recoverable by rerunning the forward command;
there is no target worker to roll back yet. Keep `main` from auto-deploying the v12
image again: revert the implementation merge commit on `main` and let the normal
auto-deploy restore the exact pre-cutover code before restarting; record the old
release/image from step 1 as confirmation, not as a substitute for the revert.
Do not rely on an image-only Fly rollback because a later merge would redeploy v12
while this ledger remained rolled back. Explicitly run
`fly scale count worker=1 -a authgd` (unless another approved operator procedure
recreated that worker), then verify that the old entrypoint starts on schema 24.
Verify the remaining receipt jobs drain, completed v12 IDs are absent rather than
replayed, and no `pgboss_v48` connection/query appears in Fly/Postgres logs. A
code rollback that merely swaps the image is always forbidden; the reverse-copy
step must complete first.

## Monitoring

Two public endpoints, deliberately separate:

| Endpoint | 200 means | 503 means |
|---|---|---|
| `/api/health` | this web machine serves and Postgres answers | the process is up but the database is unreachable |
| `/api/health/sync` | a sync job ran within the last 90 minutes | the worker is dead, wedged, or has never run — or, with `"db":"error"`, the database is unreachable |

Both responses carry a `db` field (`"ok"` or `"error"`), so a 503 from
`/api/health/sync` distinguishes a stalled worker from a dead database without a
second request.

Only `/api/health` is wired into `fly.toml`. A failing Fly check removes the
machine from the load balancer and gates deploys, so pointing it at worker
freshness would take the site down over a fault that has nothing to do with
serving pages.

Something outside Fly has to poll these; Fly cannot tell you it is down, which
is the entire reason the external check exists. `.github/workflows/uptime.yml`
does it today as a stopgap — see [The external poll is a
stopgap](#the-external-poll-is-a-stopgap) for what it covers and what it does
not.

`/api/health` depends on Postgres, and the Fly check above has no
consecutive-failure threshold, so a single blip — including a planned
Postgres patching window (see Sizing and redundancy) — takes every web machine
out of rotation at once; they all share one database. This is accepted: without
Postgres the app cannot serve anything useful, so removing machines that can't
reach it costs little. The consequence is that once Fly's proxy stops routing,
Fly itself has nothing left to tell you — the external monitor is the only
party still watching the app from outside.

A database that is up but slow is handled by two cooperating timeouts. The
connection pool gives up after 5 seconds (`src/db/index.ts`), so the endpoint
answers 503 with `"db":"error"` rather than queueing forever; the Fly check
waits 10 seconds, so that answer arrives before the proxy gives up and reports
an opaque timeout with no body. If you change either, keep the pool's timeout
below the check's.

Notes:

- A `failed` run still counts as fresh. The endpoint measures whether the worker
  is alive, not whether jobs succeed. Job outcomes belong to `/admin/sync`; the
  ops webhook is narrower still, firing only on exhausted retries
  (`src/worker/index.ts`), permanent Wanderer read failures
  (`src/jobs/wanderer.ts`), and Discord role configuration errors
  (`src/jobs/discord-roles.ts`) — every other failure appears only in
  `/admin/sync`. Folding job outcomes into this endpoint would let one permanent
  config error hold the check red forever and train you to ignore it.
- A brand-new deploy reads 503 on `/api/health/sync` until the first job tick of
  any kind. The shortest gap is `location` at every 15 minutes, so up to 15
  minutes. This is intended: "never ran" is a real failure.
- Detection is not instant. A dead worker surfaces up to 90 minutes after its
  last run, plus your monitor's poll interval.

### Healthchecks: worker progress alerts

Set the optional secret `HEALTHCHECK_PROGRESS_URL` to a
[Healthchecks ping URL](https://healthchecks.io/docs/). Healthchecks receives
pings; it does not poll the public health endpoint. The worker sends a bodyless
GET after an ordinary sync run's terminal result is saved. Partial and failed
results count as progress, including recorded failures that will be retried.
A failed start or terminal database write sends no ping. Fleet-source processing
is not part of this signal.

Configure one check with a **15-minute period and 75-minute grace**: it goes Down
after 90 minutes without a received completion ping. Connect Discord and/or email
notifications, and test that they reach an operator. This detects a crashed,
boot-failing, database-disconnected or completely stalled worker; a job that
never finishes cannot keep the check green by merely starting. It does **not**
prove every queue is healthy or jobs succeeded: another completing queue can
mask a stuck queue. Use admin sync outcomes and the existing ops alerts for that.

The URL is optional; missing/empty disables delivery. Dry-run never sends pings.
Only the worker enables notification, not web requests or release commands.
Delivery uses a five-second timeout, refuses redirects, sends no diagnostic
payload and logs only a fixed failure message. It does not delay jobs, retry
delivery, flush on shutdown, or restart Fly machines. One lost ping during a
restart is covered by grace. Keep the public health endpoints and GitHub probe
as separate evidence; this check does not exercise public DNS or TLS.

**Activate separately from code review/deployment authorization:**

1. Create a disposable check with a short period/grace. Send it one ping, let it
   go Down and confirm notification delivery, then ping again and confirm Up.
   Do not stop production to perform this test. Protect even disposable URLs.
2. Create the production check with the period/grace above and attach the tested
   notification integration. Treat its complete ping URL as a secret: do not
   paste it into source, chat, logs, command arguments or shell history.
3. In a trusted Bash terminal with tracing disabled, stage the secret through
   stdin (the prompt input is hidden; the command does not print the value):

   ```bash
   set +x
   read -rs -p 'Healthchecks ping URL: ' healthcheck_url; printf '\n'
   printf 'HEALTHCHECK_PROGRESS_URL=%s\n' "$healthcheck_url" | fly secrets import --stage
   unset healthcheck_url
   ```

   Run from the intended app's checkout, or supply its explicit `--app`.
   Staging does not restart machines; activate it with a separately authorized
   deployment. Prefer the hosted service's HTTPS URL; a self-hosted HTTP URL
   exposes the check credential to its transport.
4. After activation, verify a real worker completion reaches the production
   check, then confirm subsequent check-ins. A New check with no first ping
   is not evidence that monitoring works. Startup alone never sends a ping.

### Contacts refresh diagnostics

Each contacts run records two counters in its existing `sync_run.counts`:

- `concurrentRotation`: a refresh attempt detected that the stored credential
  changed before its conditional update. Another refresh, reauthorization, or
  transfer can cause this; it is not proof of a particular race or caller.
- `refreshFailed`: other transient token-refresh failures. It does not by itself
  prove an SSO outage or rule out concurrency.

The counters retain evidence per run and appear through the admin sync page's
existing generic count columns/raw counts. Zero-only columns stay hidden.
They cover transient **token refresh** failures, not subsequent transient ESI
failures, so their sum need not equal all transient trouble in the run. Some
credential races can instead surface as invalid tokens and escape these counts.
Historical causes cannot be reconstructed: evidence starts with runs after
this code is deployed.

No raw refresh-error messages, tokens, or character identifiers are added to
these diagnostics or sent to Healthchecks. Existing member warnings, token
statuses, retry behavior, and contact-sync state are unchanged.

### Job schedules

All UTC; pg-boss is given no timezone. The one definition is `JOB_CRON` in
`src/core/schedules.ts`, which `src/worker/queues.ts` registers and `/admin/sync`
renders — this table is a copy for readers, not a source.

| Job | Cron | Group |
|---|---|---|
| `membership` | `*/30 * * * *` | sweep |
| `contacts` | `5 * * * *` | sweep |
| `wanderer` | `10 * * * *` | sweep |
| `discord-roles` | `15 * * * *` | sweep |
| `location` | `2,17,32,47 * * * *` | housekeeping |
| `membership-recheck` | `0 4 * * 0` | on-demand |
| `access-lists` | `25 * * * *` | on-demand |
| `structures` | `35 * * * *` | on-demand |
| `structure-events` | `3,13,23,33,43,53 * * * *` | on-demand |
| `token-health` | `0 3 * * *` | housekeeping |
| `purge` | `30 3 * * *` | housekeeping |

`location` is offset off the :00/:05/:10/:15 minutes on purpose: there is no
access-token cache, so it quadruples per-character SSO refreshes and would
otherwise race the contacts job for the same rows. `structures` (:35) and
`structure-events` (:3/:13/:23/.../:53) land on minutes none of the above
already claim, for the same reason: two jobs sharing a minute race for the
same holder's token.

The 90-minute freshness threshold used by `/api/health/sync` is a constant in
`src/core/health.ts`, compared with `<=`. If the most frequent job here ever
goes slower than 90 minutes, change it there too.

## Sizing and redundancy — decisions, not defaults

- **512MB for both web and worker**, declared as `[[vm]]` blocks in `fly.toml`.
  The worker runs `tsx` and transpiles at runtime, so it carried the real OOM
  risk; both were raised to keep the groups uniform.
- **`web=2`** closes the deploy gap that `web=1` creates. The web tier is
  stateless — sessions and OAuth PKCE state are both in Postgres — so extra
  instances are safe. Machine count is not a `fly.toml` field; set it with
  `fly scale count`, after the headroom check below.
- **`worker=1`, deliberately.** Two independent reasons now, either sufficient:
  the Wanderer reconcile is destructive, and the Discord client's rate-limit
  pacing is per-process. `createDiscordClient` holds its bucket state, its
  per-route mutex, and its global-backoff deadline in one closure
  (`src/lib/discord/rest.ts`), constructed once per worker process. A second
  worker gets its own view of every bucket, so the two would burst into the
  same per-guild limit without coordinating — reintroducing the 429s that
  pacing was added to fix, silently and with no error to point at. There is no
  cross-process coordination (Redis, Postgres advisory locks) for this today.
  A second worker is not a change to make casually.
- **Single-node Postgres, deliberately.** HA adds real operational weight to an
  unmanaged `postgres-flex` cluster you already patch yourself.

**Before scaling to `web=2`, check connection headroom.** `fly postgres connect`
opens an interactive psql session; there is no flag for passing SQL (`-c` is the
config-file path):

```bash
fly postgres connect -a <pg-app>
```

Then at the prompt:

```sql
SHOW max_connections;
```

| Source | Connections |
|---|---|
| web pools (2 machines × `max` 5) | 10 |
| worker `createDb` pool | 5 |
| worker pg-boss pool | 5 |
| **steady state** | **20** |
| release command (capped at 1) | +1 |
| rolling replacement overlap, worst case | +15 |
| **deploy peak, worst case** | **~36** |

Confirm headroom above ~36 including superuser-reserved connections. If it is
short, lower the per-pool `max` in `src/db/index.ts` rather than skipping the
check. Once it clears:

```bash
fly scale count web=2 worker=1
```

## Migrations run in one transaction — deliberately

`fly.toml` runs `npm run db:migrate` as the release command, so migrations gate
every deploy. `src/db/migrate.ts` is drizzle's `migrate()` on a single
connection, and that helper wraps **every pending migration in one
transaction** — not one transaction per file. Each file's bookkeeping row is
written inside that same transaction, immediately after its statements:

```
BEGIN
  <0009's statements>  INSERT INTO drizzle.__drizzle_migrations ...
  <0010's statements>  INSERT INTO drizzle.__drizzle_migrations ...
COMMIT
```

That coupling is the property worth protecting. A failed deploy leaves the
database exactly as it was — schema and bookkeeping both — so the retry is
always safe. Note also that `__drizzle_migrations` is read as a **high-water
mark** (`order by created_at desc limit 1`), not as a set of applied hashes, so
anything that advances it out of order is not self-correcting.

### The cost: an index build blocks writes

A plain `CREATE INDEX` takes a `SHARE` lock — **writes block for the duration
of the build, reads do not**. During a release command the old `worker` machine
is still up and still writing audit rows, and so is the web process:
`src/app/admin/*/actions.ts` call `logAudit` directly and the login and
character-link paths reach it through `src/services/`. Both keep serving while
the release command runs, so both wait out the build.

`CREATE INDEX CONCURRENTLY` avoids this, and cannot be used here: it cannot run
inside a transaction block (SQLSTATE 25001), and every migration is in one.

**This is accepted, not overlooked.** At this deployment's size the lock is
sub-second. Measured on Postgres 16.11 against a production-shaped `audit_log`,
building the `action` index this project actually added:

| `audit_log` rows | plain `CREATE INDEX` on `action` | index size |
|---|---|---|
| 40k (current scale) | **33 ms** | 304 kB |
| 500k | 367 ms | 3.4 MB |
| 1M | **816 ms** | 6.8 MB |
| 2M | 1.58 s | 14 MB |

Extrapolating, the ~5M row and >5 s triggers below are consistent with each
other, and current scale is two orders of magnitude short of either. Why it
stays cheap here:

| Why it's cheap here | |
|---|---|
| `audit_log` size | low tens of thousands of rows, six narrow columns |
| Write rate | audit rows are written on *state changes*, not per sweep tick |
| Deployment | single corporation, a few dozen members |

The five earlier `CREATE INDEX` statements cost nothing, for reasons that do not
generalise. `0000`'s two run at table creation, against genuinely empty tables.
`0002`'s (`session`, `outbox`) and `0003`'s (`sync_run`) build against tables
created back in `0000` — so *not* necessarily empty, merely small at the time.
`session` and `outbox` are both purged nightly, which caps them.

`sync_run` is **not** purged: `src/jobs/purge.ts` covers expired sessions, spent
OAuth transactions, and dispatched outbox rows only. It gains a row per job tick
forever, so it is unbounded too — roughly an order of magnitude slower than
`audit_log`, and worth its own retention policy eventually. Noted here, not
fixed; it does not change this decision.

`structure_event` is unbounded for the same reason `audit_log` is: it is an
append-only record of fact — every structure notification this app has ever
seen, one row per `notification_id` — and `purge.ts` deliberately leaves it
alone. Same shelf life, same trigger to revisit it.

### Revisit when — not before

`audit_log` is the fastest-growing table with no retention policy — the `purge`
job deliberately does not touch it, because the log is the record. So this
decision has a shelf life. Rework it when any of these is true:

1. `SELECT count(*) FROM audit_log` exceeds ~5 million. Run it at the psql
   prompt from `fly postgres connect -a <pg-app> -d <database>` — that command
   opens an interactive session and has no flag for passing SQL (`-c` is the
   config-file path).
2. A timed build of the proposed index against a production-sized copy exceeds
   ~5 seconds. This is the real measurement; the row count above is only a cheap
   proxy for when it becomes worth measuring.
3. The deployment stops being single-corporation. Multi-tenant invalidates the
   write-rate assumption the whole argument rests on.
4. You reach for the manual procedure below a third time. Once, it is cheaper
   than machinery; three times, it is not — build the runner properly then, with
   per-statement bookkeeping that survives a mid-batch failure.

**The discipline this replaces machinery with:** before adding any index to
`audit_log`, time the build against production-sized data. That is cheaper than
any runner and answers the actual question.

### If it does fire: apply it out-of-band

Do **not** build a custom runner that applies statements individually, and do
**not** use the `COMMIT;`-in-the-migration-file hack. Both are worse than the
lock they avoid:

- **The `COMMIT;` hack** requires hand-editing a generated migration, which this
  project forbids. Worse, because the transaction spans the whole *batch*, a
  `COMMIT;` inside one file also commits every pending migration applied before
  it and runs every one after it with no transaction at all — a non-local effect
  that only shows up on a deploy carrying more than one pending migration. It
  also depends on an unpinned implementation detail of drizzle's migrator.
- **A custom runner** decouples the DDL from the bookkeeping insert. A mid-batch
  failure then commits some statements while the high-water mark still points
  behind them, so the retry re-executes them and dies on "already exists" — a
  wedged deploy needing manual surgery, in a release command nobody watches. The
  failed `CONCURRENTLY` build is precisely the case that triggers this *and*
  leaves an INVALID index needing `DROP`/`REINDEX`. The one feature the runner
  exists for is the one that detonates it.

Apply the index by hand instead, watched, outside the release command:

1. Add the index to `src/db/schema.ts` and run `npm run db:generate`. Never
   hand-write the migration.
2. Read the generated `CREATE INDEX "<name>" ...` and note the exact index name.
3. Against production, in a session you are watching, run the same statement
   with `CONCURRENTLY` and that exact name.
4. Confirm it is valid — a failed concurrent build leaves an INVALID index:
   ```sql
   SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE NOT indisvalid;
   ```
   If it lists yours, recover with `DROP INDEX CONCURRENTLY` and retry the
   `CREATE INDEX CONCURRENTLY`, or rebuild it in place with
   `REINDEX INDEX CONCURRENTLY`. Each of those must run outside a transaction
   block, and none takes the `ACCESS EXCLUSIVE` lock a plain `DROP INDEX`
   would — which is the lock this whole procedure exists to avoid. Do not
   deploy until this returns no rows.
5. Mark the generated migration applied without re-running its DDL, so the
   release command skips it. The `hash` is the sha256 of the whole `.sql` file
   and `created_at` is that entry's `when` from `drizzle/meta/_journal.json` —
   generate the statement rather than assembling it by hand:
   ```bash
   node -e 'const c=require("crypto"),f=require("fs"),t=process.argv[1],q=String.fromCharCode(39);
   const e=JSON.parse(f.readFileSync("drizzle/meta/_journal.json")).entries.find(e=>e.tag===t);
   if(!e) throw new Error("no journal entry for "+t);
   const h=c.createHash("sha256").update(f.readFileSync("drizzle/"+t+".sql").toString()).digest("hex");
   console.log("INSERT INTO drizzle.__drizzle_migrations (\"hash\", \"created_at\") VALUES ("+q+h+q+", "+e.when+");")' \
     0011_your_migration_tag
   ```
   Run the statement it prints. Nothing else in the file is executed.
6. Deploy.

**Its failure mode, stated plainly:** step 5 is a manual write to migration
bookkeeping, and getting it wrong in either direction is bad. Skip it and the
release command re-runs the `CREATE INDEX`, failing the deploy on "already
exists" — the transactional build you went out-of-band to avoid, now on a table
big enough to matter. Insert a wrong `created_at` and, because the table is read
as a high-water mark, you can silently mask *other* pending migrations as
already applied. Do steps 3–5 in one sitting, and check
`SELECT * FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 3`
before and after.

That manual step is the whole cost of this option, paid by a human at a
keyboard who can see it fail — which is the trade being made against a
permanent new failure surface inside an automated deploy gate.

## First-deploy Wanderer smoke check

The Wanderer client contract was confirmed from wanderer's source; verify it
against YOUR live instance once, at first deploy, with a throwaway character
id (any EVE character id not already on the ACL):

```bash
fly ssh console -C "sh -c 'cd /app && npm run smoke:wanderer -- <characterId>'"
```

PASS = read/add/remove all work. The script refuses to run against a
character already on the ACL.

## Environment variables

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | Postgres connection string (set by `fly postgres attach`) |
| `SESSION_COOKIE_NAME` | no (default `authgd_session`) | session cookie name |
| `TOKEN_ENCRYPTION_KEY` | yes | base64, exactly 32 bytes; encrypts EVE refresh tokens at rest |
| `APP_BASE_URL` | yes | public URL; OAuth redirect URIs derive from it |
| `ALLIANCE_ID` | yes | membership anchor: main in this alliance ⇒ member |
| `BOOTSTRAP_ADMIN_CHARACTER_IDS` | no | comma-separated; see recovery caveat below |
| `EVE_SSO_CLIENT_ID` / `EVE_SSO_CLIENT_SECRET` | yes | EVE application credentials |
| `EVE_SSO_SCOPES` | yes | space-separated full scope set requested at every login. Adding a scope flips every existing character to `needs_reauth` until its holder logs in again — a capability warning, not an outage: each job gates on the scopes it actually needs (`src/jobs/contacts.ts`, and `src/jobs/location.ts`, which gates on its one required scope and degrades rather than skipping when the other two are missing) |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | yes | Discord OAuth (identify only) |
| `DISCORD_BOT_TOKEN` | yes | bot with Manage Roles above the three managed roles |
| `DISCORD_GUILD_ID` | yes | the guild whose roles are managed |
| `DISCORD_ROLE_ID_MEMBER` / `_ASSOCIATE` / `_ALUMNI` | yes | the three managed role ids (distinct) |
| `DISCORD_OPS_WEBHOOK_URL` | no | ops alerts (final retry failures, config errors) |
| `DISCORD_STRUCTURE_WEBHOOK_URL` | no (falls back to `DISCORD_OPS_WEBHOOK_URL`) | structure notifications (see below). With neither set, nothing is alerted — events are still recorded, as `seeded` — and `/admin/structures` says so |
| `DISCORD_STRUCTURE_ROLE_ID` | no | a bare role snowflake to `@`-mention on structure alerts. The role must be set mentionable in Discord's role settings, or the ping silently fails to notify anyone despite posting correctly |
| `WANDERER_BASE_URL` / `WANDERER_API_KEY` | yes | Wanderer instance + the **ACL's own** API key (the map API key returns 401 on `/api/acls/*`) |
| `WANDERER_ACL_ID` | yes | the managed ACL — dedicated to authGD, reconciled destructively |
| `STANDINGS_LABEL` | no (default `authgd`) | in-game contact label the app OWNS — see the warning below |
| `STANDINGS_VALUE` | no (default 5) | standing pushed for members |
| `ESI_CONTACT` | yes | operator contact sent in the ESI User-Agent (CCP requirement) |
| `PAYOUT_CORP_SHARE_PCT` | no (default `10`) | the corp's cut, stamped onto each operation **at creation**. Changing it re-rates new operations only — see below |
| `SYNC_MODE` | **yes, no default** | `live` \| `dry-run`. `dry-run` suppresses every outbound mutation (see below). Production MUST be `live` |

### Recruitment evidence collection

**Scope and access.** authGD collects evidence; it does not accept interview
transcripts, call a model, or decide admission. From **Members**, an admin opens
the applicant's account drawer and chooses **Collect evidence** in the
**Recruitment evidence** section.
This starts one collection of all currently linked characters and downloads a
JSON attachment. Pending accounts are eligible. There is no scheduled member
sweep and no raw evidence/report archive in Postgres. Audit rows contain only
actor/target/snapshot identifiers, collection time and coverage/outcome metadata.
Downloaded copies remain private data under the recruiter's control: arrange
access, retention/deletion and any external model handling before using them.

**Shared authentication rollout.** Register and add these five read permissions
to your existing `EVE_SSO_SCOPES`, retaining its other scopes:

```text
esi-wallet.read_character_wallet.v1
esi-contracts.read_character_contracts.v1
esi-assets.read_assets.v1
esi-skills.read_skills.v1
esi-skills.read_skillqueue.v1
```

The complete example set is in `.env.example`; changing that file alone does not
update a running deployment. Update the EVE application's registered permissions
and actual deployment configuration, then restart/redeploy the web and worker.
These are common login permissions, not a separate recruitment grant. Existing
characters need reauthorisation. Use each character's **re-authorize** link on
**Your account**, selecting that same character in EVE's picker; the request
retains its previously granted optional scopes. The ordinary **Link character**
flow remains available. Scope warnings do not block unrelated jobs whose own
permissions remain granted. `SYNC_MODE=dry-run` cannot collect private evidence:
SSO refresh rotates credentials and is intentionally suppressed in that mode.

**Collection semantics.** The collector verifies refreshed token identity and
ownership before private reads and rechecks the admin session and complete
character linkage at release. Changed ownership or an unlink/relink rejects the
export. Each character has explicit coverage for corporation history, wallet
(journal plus market transactions), contracts (list, items, and auction bids),
assets, trained skills and skill queue. Public corporation history is labelled
separately from authenticated reads. Source numeric values are strings to avoid
rounding amounts and large IDs. Missing consent, upstream failures, partial
pagination and successfully empty datasets are not interchangeable. The linked
set does not prove every alt has been disclosed.

Wallet journal history is documented as 30 days. The contract list covers
contracts no older than 30 days or still in progress. Assets, skills and queue
are current state, not historical activity. The snapshot notes describe endpoint
coverage, collection failures and limitations; inspect them before review.

**Operational bounds.** Collection has a 120-second upstream/JWT budget,
4 MiB per upstream response, 32 MiB combined upstream bytes and 500 upstream
requests (including token refreshes and JWKS key downloads). A bound produces
explicit partial/failed coverage, never silent sampling. Collection database
work uses separate finite lock and statement timeouts, without holding
transactions open over network calls. Allow sufficient request time in your
reverse proxy; the browser waits up to 150 seconds. No background evidence store
is used to extend the request. A proxy/network timeout may prevent delivery even
if server-side collection finishes; an audit entry is not proof of download.
The download response uses `Cache-Control: private, no-store`. If SSO rotates a
refresh token but the bounded database write cannot save its replacement, that
character may need reauthorisation. Collection does not retry that write without
a timeout or persist credentials in a separate recovery queue.

**Review in Pi.** Update the repository checkout and load its trusted project
resources in Pi 0.85.1 or newer (`/reload` after an update). The Pi resources are
not shipped in the web application image. For each applicant:

1. Invoke `/skill:recruitment-review`.
2. Provide the authGD evidence download when prompted.
3. Paste the Discord interview exactly as copied into Pi's multiline editor.

Preparation, private working files and report checking happen automatically.
There are no operator shell commands, required `Speaker: text` labels, manual
bundles or preparer flags. If the applicant's Discord identity is unclear, Pi
asks which participant is the applicant without requesting the interview again.
The adapter uses the current Pi model and isolates the active case's context.
It does not collect more data or switch providers on its own.

The result remains a draft requiring human review. A checked indication covers
the canonical Markdown and its input-bound receipt, not visual substitutions by
other extensions or the correctness of the model's inferences. Aborted, truncated
or failed runs never count as completed reviews. A canonical temporary report
can be copied/saved explicitly before another review or session shutdown removes
it. Original downloads and explicitly saved copies are never deleted.

Managed intake accepts up to 64 MiB of source and 1 MiB of raw interview/added
notes. It preflights the complete compact packet against the selected model's
context capacity, with output headroom; not every accepted download fits every
model. Capacity failures are explicit, never a partial or silently summarised
review. The standalone advanced CLI keeps its original 4 MiB/128 KiB limits.
Existing prepared packets can be supplied with
`/skill:recruitment-review --prepared /path/packet.json`.

Temporary files have private permissions outside Git. Raw working inputs are
removed at completion/cancellation. Crash leftovers are cleaned opportunistically
after 24 hours on later use, excluding live process owners. Pi session storage,
other extensions and provider retention are separate: approve real-data handling
before using applicant evidence. Collection and deterministic preparation make
no model calls; the review uses the operator's existing Pi provider.

For advanced CLI contracts see
`.pi/skills/recruitment-review/references/input-format.md`. Developers can run
`npm run test:recruitment-review` for helper/adapter tests and
`PI_PACKAGE_DIR=/path/to/installed/pi npm run test:recruitment-pi` for native
Pi 0.85.1 integration with an isolated, scripted offline provider. That native
probe tests actual context delivery and canonical checking, not semantic model
quality or a live applicant workflow.

### Changing the corp share

`PAYOUT_CORP_SHARE_PCT` is read once, when an operation is created, and the
value is then persisted on that operation's own row. Changing the secret does
**not** re-rate anything that already exists — a payout finalized at 10% keeps
rendering and paying at 10% forever, which is the point: the number people were
actually paid at has to stay recoverable from the operation itself.

Accepts a plain percentage — `10`, `12.5`, `7.25`. Two decimal places maximum
(the column is `numeric(5, 2)`), 0 to 100 inclusive. A malformed value fails
startup rather than silently falling back, the same as every other config error.

There is deliberately no per-operation override in the UI. If a single operation
genuinely needs a different share, `setCorpSharePct` still exists in the service
layer and is still audited; it just has no page that calls it.

### Adding an SSO scope

Every character's granted scopes are compared against `EVE_SSO_SCOPES` in four
places — `tokenFields` (`src/services/accounts.ts`), the token-health job
(`src/jobs/token-health.ts`), the member account view and the admin accounts
view (both `src/services/account-view.ts`). Adding a scope therefore flips
**every** existing character to `needs_reauth` on the first token-health run
after deploy, and writes one `token.needs_reauth` audit row per character.

Sync keeps working throughout: each job gates on the scopes it actually needs,
so a character missing only the new scope still syncs. The warning clears
per member as they log in again.

**Rolling this out to an already-running deployment** (not the first-deploy
case above): run

```bash
fly secrets set EVE_SSO_SCOPES="esi-characters.read_contacts.v1 esi-characters.write_contacts.v1 esi-ui.open_window.v1 esi-location.read_location.v1 esi-universe.read_structures.v1 esi-location.read_online.v1"
fly deploy   # only if the secret change did not already trigger the rolling restart
```

`fly secrets set` restarts the machines itself, so the `fly deploy` line is a
backstop, not a second required step. To confirm it took: `fly secrets list`
shows an updated digest/timestamp for `EVE_SSO_SCOPES`, and the new scope
appears on the EVE SSO consent screen the next time someone logs in.

### The access-list scope is opt-in

`esi-access.read_lists.v1` is deliberately **absent** from `EVE_SSO_SCOPES`.
Putting it there would flip every existing character to `needs_reauth` on the
next token-health run, for a feature only one character needs.

An admin grants it by visiting `/auth/eve/link?grant=access-lists`, which adds
the scope to that one authorization. Token-health checks that nothing required
is *missing*, not that the sets are equal, so a character carrying the extra
scope stays `valid`.

The grant is **not sticky**. Clicking any ordinary re-authentication link drops
it, and nothing prevents that — EVE's character picker runs after the authorize
URL is built, so at that moment there is no "the character" whose existing
scopes could be carried forward. `/admin/access-lists` detects the loss and asks
for a re-grant rather than failing silently.

### The structure scopes are opt-in

`esi-corporations.read_structures.v1` (the roster read) and
`esi-characters.read_notifications.v1` (structure notifications) are both
deliberately **absent** from `EVE_SSO_SCOPES`, for the same reason the
access-list scope is: putting either there would flip every existing character
to `needs_reauth` on the next token-health run, for a feature only one
character needs.

An admin grants both by visiting `/auth/eve/link?grant=structures`, the same
mechanism as `grant=access-lists`, and the grant is equally **not sticky** — any
ordinary re-authentication drops it, and `/admin/structures` detects the loss
and asks for a re-grant rather than re-authenticating silently into a monitor
that has quietly stopped reading anything.

Granting the scope is necessary but not sufficient. Two **in-game corporation
roles** gate what the holder character can actually see, and this app has no
way to grant either of them — they are assigned in-game, by someone who already
holds them, to the character this app designates as the structure holder:

- **Station_Manager** (or higher) is what ESI's structure-list endpoint itself
  requires. Without it the roster read comes back forbidden and
  `/admin/structures` reports it as such (`no-corp-roles`, in
  `src/app/admin/structures/view.ts`), even though the scope grant succeeded.
- **Director or CEO** is what EVE requires before it will deliver structure
  notifications to a character **at all** — this is CCP's own delivery rule,
  not something this app enforces or can bypass. A holder below that rank sees
  an empty notification stream forever, with no error to point at: the read
  succeeds, it is simply never sent anything to read.

Designate a holder who already holds both roles, or have someone who does grant
them to the designated character before relying on this page.

## SYNC_MODE — the dry-run safety guard

`SYNC_MODE` is **required and has no default**. Every other arrangement has a
silent failure mode, so both production and development must state intent.

| Mode | Effect |
|---|---|
| `live` | normal operation — all outbound writes are real |
| `dry-run` | every outbound **mutation** is a logged no-op; **reads still happen** |

`dry-run` suppresses, at boundaries a job cannot bypass:

- ESI contact add / edit / **delete** (the job that once removed 130 contacts)
- Wanderer ACL add / remove / role change
- Discord role add / remove
- **EVE refresh-token rotation** — EVE rotates the refresh token on every use,
  so refreshing against production credentials silently invalidates the stored
  copy. This is destruction disguised as a read
- Discord ops-webhook posts, so a local worker never pages the real ops channel

It does **not** suppress the login / character-link OAuth exchanges: those mint
new credentials from a fresh authorization code and invalidate nothing.

In `dry-run` the Wanderer and Discord jobs write **no audit rows** and report
`wouldAdd` / `wouldRemove` / `wouldUnblock` / `wouldChangeRoles` instead of the
applied-change counters, so a suppressed run can never be mistaken for a real
one. The contacts job cannot obtain a token, so it reports every character as
skipped and shows no diff — an accepted limitation of refusing the refresh.

The worker prints its mode and its three targets at startup, before any queue
runs.

### Deploying this change

`SYNC_MODE` must be set **before** the deploy that introduces it, not with it:

```bash
fly secrets set --stage SYNC_MODE=live   # stored; applied by the next deploy
fly deploy
```

`--stage` avoids restarting the current machines for a value the running code
does not yet read. Plain `fly secrets set` also works — it just triggers its own
rolling restart first.

**A missing `SYNC_MODE` is not caught by anything, including the health check.**
Per component:

| Component | Behavior | Why |
|---|---|---|
| Release command | **succeeds** | `src/db/migrate.ts` reads `DATABASE_URL` directly, never `getConfig()` |
| `worker` | **crash-loops** | `getConfig()` runs at `src/worker/index.ts` startup |
| `web` | **boots, then 500s on every page** | `getConfig()` is lazily cached (`src/config.ts`) and every caller is inside a route handler or page |
| `/api/health` | **returns 200 — healthy** | it never calls `getConfig()`: `getDb()` reads `process.env.DATABASE_URL` directly (`src/db/index.ts`) and `checkLiveness` only runs `select 1` |

That last row is the trap. `fly.toml` *does* define an `http_service` check on
`/api/health`, and that check genuinely gates deploys — but only on database
reachability. A config error leaves it reporting healthy while every real page
is broken, so the machine stays in rotation and the deploy is never gated.

Setting the secret first is the safety net. There is no automatic one.

The `worker` still crash-loops on bad config, but it is no longer silent: it
posts to `DISCORD_OPS_WEBHOOK_URL` naming the invalid variables before it
exits (see [Worker boot failures](#worker-boot-failures)).

### What SYNC_MODE does NOT protect

**The database.** The purge job deletes rows directly, and the guard only covers
outbound HTTP. Never put a production `DATABASE_URL` in a local `.env` — no
setting in this app will save you from that.

## Worker boot failures

`## Monitoring` above covers the two endpoints and what they assert. This
section is the other half of the same problem: the worker process group has no
HTTP listener, so `/api/health/sync` can only notice it is gone *after* the
90-minute freshness threshold expires. Everything below is about the window
before that, and about the worker telling you itself.

### How a dead worker reaches you

Three independent paths, because the incident that prompted this defeated
having only one.

1. **Boot failure** — the worker posts to `DISCORD_OPS_WEBHOOK_URL` before
   exiting. Previously impossible: the only webhook caller in that process was
   the dead-letter handler, registered *after* `boss.start()`, so a worker dying
   at boot could never reach it. This path reads `process.env` directly rather
   than `getConfig()`, precisely because invalid config is the common cause.
   Suppressed when `SYNC_MODE=dry-run`, so a laptop never pages ops.
2. **Job failure after retries** — the dead-letter handler, unchanged.
3. **Silent death** (OOM-killed, wedged, restarts exhausted) — nothing inside
   the process can report this. A configured Healthchecks progress check alerts
   on missing completion pings; otherwise something outside Fly must notice
   `/api/health/sync` going stale. See [Healthchecks](#healthchecks-worker-progress-alerts).

Only ZodError detail is forwarded to Discord, because it names *variables* and
never values. Any other error sends a fixed summary and the full text goes to
stderr — a driver-level failure can carry a connection string or a credential
in its message, and the webhook is a chat room with a wider audience than
`fly logs`.

### The 60-second boot watchdog

`BOOT_TIMEOUT_MS` in `src/worker/index.ts` exits the process if startup has not
completed in 60 seconds. This is not belt-and-braces — it covers a failure mode
path 1 alone could not:

pg-boss 12's `start({ attempts: 4 })` bounds connection retries, but a late
connection claim, queue setup or another boot boundary can still outlive the
worker's own budget. With no watchdog, that process could remain alive without
ever printing its started banner, so Fly would not engage its restart policy and
`main().catch()` could not alert.

With the watchdog it exits 1 after 60s, which both engages the restart policy and
fires the boot-failure webhook. The explicit `attempts` bound remains the first
failure path; the timer covers later or wedged setup.

If you ever add slow work to `main()` — a large backfill, a warm-up query —
raise this constant or move that work behind `boss.work()`, or a healthy worker
will be killed mid-boot.

### The restart ceiling, and why the worker stays down

`[[restart]]` in `fly.toml` states `policy = "on-failure"`, `retries = 10`
explicitly. That was already the default; writing it down makes the ceiling
reviewable. It governs unexpected process **exits** — not health check results,
which never restart anything.

Exhausting the 10 retries leaves the Machine **stopped**, not permanently dead;
`stopped` is recoverable and it can be started again. What differs is who does
the starting:

- **web** — `auto_start_machines = true`, so Fly Proxy wakes a stopped machine
  on the next inbound request.
- **worker** — behind no proxy and receiving no requests, so nothing will ever
  wake it. It stays stopped until you run `fly machine start` or hit the API.
  This is the case that bit us, and path 1 above is the only thing that will
  tell you it happened as it happens.

### The external poll is a stopgap

`.github/workflows/uptime.yml` curls `/api/health/sync` every 15 minutes. It
needs a repository variable, set to the app's **public** URL — the custom
domain, not `authgd.fly.dev`. Both hostnames answer, but only the custom domain
exercises the DNS record and the certificate users actually depend on, so a
probe of the `.fly.dev` name would stay green through an expired cert:

```bash
gh variable set APP_BASE_URL --body https://auth.example.com
```

This is the same value as the app's own `APP_BASE_URL` secret, but the two are
unrelated storage: the secret is what OAuth redirect URIs derive from
(`src/config.ts`), while the variable is only the probe target.

It probes only that one URL, not both: a 200 from `/api/health/sync` already
proves the web process served a request and Postgres answered, and its `db`
field distinguishes a stale worker from an unreachable database. A separate
`/api/health` probe would add no information.

**It does not cover config validity.** Neither endpoint calls `getConfig()`, so
a `web` machine deployed with a missing secret answers 200 on both while every
real page 500s — the trap described under *Deploying this change*. Closing that
would mean either validating config in `/api/health` (which then pulls machines
out of rotation on a config error) or having `node web/server.js` call
`getConfig()` eagerly and refuse to start. Neither is done today.

Do not mistake this workflow for real alerting. GitHub cron is best-effort and
routinely runs 5-15 minutes late or skips runs entirely; scheduled workflows are
disabled after 60 days of repository inactivity; and if Actions is down the
check is down silently. A failed run notifies whoever's notification settings
happen to cover it, which is not a paging guarantee. Replace it with an uptime
service that actually pages — keep the endpoint, delete the workflow.

## Contact label — use a dedicated one

`STANDINGS_LABEL` names an in-game contact label that authGD **owns outright**.
On every contacts run it deletes every contact carrying that label that is not a
current member (`src/core/contacts-diff.ts`). Point it at a label created
for authGD; never at one people also curate by hand, or their contacts are
deleted on the first run.

Five properties worth knowing before changing it:

- **ESI cannot create labels.** Create it in the client first. Until it exists
  the job records `missing_label` and skips every write — safe, but inert.
- **The match ignores capitalization and surrounding whitespace**
  (`src/core/contact-label.ts`), so `authgd`, `AuthGD` and `AuthGD ` all match a
  configured `authgd`. An exact match still wins outright when one exists. What
  is *not* ignored is anything else, including internal whitespace runs:
  `Auth  GD` against `Auth GD` records `missing_label`.
- **Two labels that differ only in case or spacing are refused, not guessed
  between.** A member holding both `authgd` and `AuthGD` with no exact match
  records `label_mismatch`, names both, and gets no writes at all — there is no
  single label the delete authority could be bound to. They fix it by deleting
  or renaming one.
- **A case-only change to `STANDINGS_LABEL` no longer strands members who hold
  one matching label.** Before loose matching this was the sharpest edge here:
  on 2026-08-03 a recapitalization dropped eight of ten characters to a
  non-syncing state in one run. Now the old and new spellings both match, and
  those members need do nothing. One case survives, and it is worth knowing
  before you announce nothing: a member holding *two* labels that differ only in
  case or spacing syncs today only because one of them matches the configured
  value exactly. Recapitalize to a spelling neither label uses and neither
  matches, so they fall into the ambiguous refusal above and must delete one
  label before their sync resumes. (Recapitalizing *onto* one of the two labels
  they already hold is fine — that one becomes the exact match.) The other
  trade is that authGD's reach widened — see the warning above about
  hand-curated labels, which now also covers a label whose name differs from
  `STANDINGS_LABEL` only in case. Such a label was previously ignored and is now
  taken over and pruned on the first run.
- **Nothing about the label is persisted for matching** — the id is resolved
  from the name each run, so changing the value needs no migration. What *is*
  recorded is a label's name, in `contact_sync_state.last_detail`: the ambiguous
  candidates on `label_mismatch`, and the loosely matched name on a successful
  run, so you can tell which label authGD took over on a given character. Both
  are overwritten by that character's next run. Contacts left under an old label
  become unmanaged: the app stops touching them rather than cleaning up.

## Bootstrap admin — recovery caveat

The bootstrap grant is **once-ever per character id**: the first time an
account links a character listed in `BOOTSTRAP_ADMIN_CHARACTER_IDS`, a
consumed `bootstrap_admin_grant` row is written and can never fire again —
even if the account is deleted, the flag revoked, or the character sold.

**If you ever lose all admin access**, adding a previously used character id
back to the env var does nothing. Recovery requires adding a character id
that has NEVER had a grant row, then logging in with that character. Keep at
least one never-used id in reserve, or check
`select character_id from bootstrap_admin_grant` before relying on one.

## Local development

Requires **Node 24.15+** (Active LTS; the Dockerfile ships `node:24-alpine`)
and Docker. `npm install` enforces it via `engines` + `.npmrc`, and
`nvm use` picks it up from `.nvmrc`. The three pins (`Dockerfile`, `.nvmrc`,
`package.json` `engines`) must agree on the major — `scripts/check-node-version.sh`
fails CI if a bump misses one. The floor is a *minor*: Node 24 below 24.15.0
ships an npm that cannot install this lockfile, failing `npm ci` with a
misleading "Missing: esbuild@… from lock file" — `.npmrc` has the mechanism.
`.nvmrc` stays bare `24` on purpose, so it floats to the newest 24.x; if an
old cached 24 gets selected, run `nvm install 24 --latest-npm`.

### From a fresh clone

```bash
docker compose -f docker-compose.dev.yml up -d   # Postgres 16 on :5433
npm install
cp .env.example .env                             # working fakes; boots as-is
npm run db:migrate
npm run dev                                      # web → http://localhost:3000
```

`npm run dev` holds the terminal. Start the worker in a second one:

```bash
npm run worker
```

No editing is required to get a browsable app: **every value in `.env.example`
is a working fake**, and `SYNC_MODE=dry-run` means every outbound *sync*
mutation is a logged no-op — no in-game contacts deleted, no Wanderer ACL
reconciled, no Discord roles changed, no EVE refresh token rotated.

**`SYNC_MODE` does not cover the OAuth flows, deliberately.** Login and
character-link exchange a fresh authorization code for new credentials; they
invalidate nothing, and guarding them would make local OAuth testing
impossible. So if you put **real** EVE or Discord client credentials in
`.env`, those flows will contact the real providers and can mint real tokens
or create a real Discord link — dry-run will not stop them. It stops the sync
jobs from changing anything, not the app from authenticating.

The worker prints its mode and targets on startup — check it before trusting
that a terminal is safe:

```text
authGD worker: SYNC_MODE=dry-run — outbound writes are SUPPRESSED
  target: wanderer=https://wanderer.example acl=dev-acl-id
  target: discord guild=9000
  target: standings label=authgd value=5
```

### `npm test` cannot touch your dev database

This is not obvious, and it stops people running the tests.

`docker-compose.dev.yml` starts **one** Postgres hosting your dev database plus
a test database per worktree:

| Database | Used by | Destructive operations |
|---|---|---|
| `authgd` | `npm run dev`, `npm run worker`, `npm run db:migrate` | none automatic |
| `authgd_test_<worktree>_<hash>` | `npm test` in that worktree | `TRUNCATE` between every test |
| `authgd_test_unit` | unit CI, current schema | `TRUNCATE` between every test |
| `authgd_test_unit_legacy_migration` | unit CI, pinned pre-combat fixture | pinned migrations and fixture reset |

`npm test` derives its database name from the worktree directory
(`tests/helpers/test-db-url.ts`), creates it on first run, and migrates it. Two
worktrees therefore never share a database, and the `TRUNCATE ... CASCADE` the
suite runs between tests physically cannot reach `authgd`. The full suite's
historical regression additionally requires the explicit pair described below.

Nothing reclaims these databases when a worktree is deleted, so:

```bash
npm run test:clean        # drop this worktree's test database
```

**Full Vitest prerequisite:** explicitly set both `TEST_DATABASE_URL` and
`FLEET_LEGACY_TEST_DATABASE_URL` to separately provisioned, disposable databases
on the same owned loopback service/port. The main name must be `authgd_test_*`;
its historical sibling must be that name plus `_legacy_migration`. Explicit
URLs opt out of automatic creation and `test:clean`. Both immutable authGD refs
in `tests/helpers/fleet-legacy.ts` must also be available locally.

The **unit CI job** owns a fresh Postgres service: it names `authgd_test_unit`
explicitly, creates only its new sibling after `npm ci`, fetches both historical
refs, then runs `npm test`. Helpers migrate the main and pinned pre-combat
schemas separately under their test locks. Missing prerequisites fail rather
than skip the old-reader regression. The CI-only create command refuses reuse;
do not run it against existing local databases or assume local `5433` is yours.
The separate E2E job and its `authgd_test` default are unchanged.

`npm run test:e2e` does not appear above: it provisions a database of its own,
in its own container, and never touches either of these. See
[`npm run test:e2e` isolates itself](#npm-run-teste2e-isolates-itself) below.

**Two `npm test` runs at once used to fight** when every checkout shared one
database. Per-worktree databases remove that for the normal case, and
`tests/helpers/global-setup.ts` still takes a session-scoped
`pg_try_advisory_lock` for the cases that remain — CI, an explicit shared
`TEST_DATABASE_URL`, or two runs in the same worktree. A fixed 64-bit lock key
is chosen to be nowhere near pg-boss's own per-database advisory locks. A
second `npm test` contending for the same database fails immediately with a
message naming the database and suggesting a private `TEST_DATABASE_URL` of
its own, instead of running and corrupting the first run's results. If
Postgres isn't reachable at all, the lock check fails open rather than
blocking the suite: plenty of test files never touch the database and must
keep working with Postgres down.

**A database migrated by a different checkout is refused.** Drizzle applies
only migrations newer than the newest applied one, so a database migrated
*ahead* of your checkout looks up-to-date to the migrator, and the suite fails
against the wrong schema with errors that look like real regressions.
`tests/helpers/global-setup.ts` compares applied migration hashes against
`drizzle/` and fails the run with one message naming the database and the
migration counts instead. The fix, for a database this worktree owns, is
`npm run test:clean`.

#### `npm run test:e2e` isolates itself

The e2e suite is the exception: it needs none of the above. `e2e/env.ts` hashes
the worktree's absolute path into a dev-server port and a database port, and
`e2e/provision.ts` starts a Postgres container named `authgd-e2e-<worktree>` on
that port before the dev server boots. Both `playwright.config.ts` and
`e2e/helpers.ts` read the resulting URL from that one module, so the server and
the seeding code cannot end up pointed at different databases.

Concurrent worktrees therefore each get their own port and their own database,
and `npm run test:e2e` remains the only command you need.

```bash
npm run test:e2e          # provisions on first run, reuses afterwards
npm run test:e2e:clean    # remove this worktree's container when you're done
```

The container is kept between runs on purpose — a throwaway one would pay for
`initdb` plus a full migration every time, and would strand any reused dev
server against a database that no longer exists. Nothing reclaims it
automatically, so `test:e2e:clean` is the tidy-up.

Two overrides exist, both optional:

| Variable | Effect |
|---|---|
| `TEST_DATABASE_URL` | Use this database and skip provisioning entirely. |
| `E2E_PORT` / `E2E_DB_PORT` | Pin a port, e.g. after a hash collision. |

If something that is not this worktree's own dev server already holds the port,
the run **aborts** rather than attaching to it. Attaching is what used to make a
sibling worktree's server answer your tests and return a green suite that never
touched your branch.

### What works on fakes, and what needs real credentials

| Works with `.env.example` as-is | Needs real credentials |
|---|---|
| Browsing the app; every page renders | **EVE SSO login** — the fake client id is rejected by CCP |
| `npm run db:migrate`, `npm test`, `npm run test:e2e` | **Discord account linking** |
| `npm run typecheck`, `lint`, `format` | Any sync that actually changes something |
| Worker boots, queues are created, schedules registered | `npm run smoke:wanderer` (also requires `SYNC_MODE=live`) |

**Expect the sync jobs to fail on fakes, and that is correct.** With fake hosts
and tokens: the wanderer job's ACL read fails DNS (`wanderer.example` does not
resolve), the discord-roles job gets 401 from the real Discord API, and the
contacts job skips every character because dry-run refuses the token refresh. A
worker that boots cleanly and then logs failing jobs is working as designed.

### Logging in without EVE SSO

EVE SSO rejects the fake client id, so the way to browse as a real account —
including an admin — is to seed one and paste its session cookie.

```bash
npm run db:seed              # safe to re-run; upserts
npm run db:seed -- --reset   # TRUNCATE everything first, for a clean slate
```

It seeds six accounts covering every tier, an admin, alts, and the `cryo` and
`tier_locked` states the admin pages need something to render. For each it
prints a cookie:

```text
admin   Admin Prime        (member, admin, 2 alt(s))
  authgd_session=Ux7...redacted...

member  Member Pilot       (member, 1 alt(s))
  authgd_session=Qa2...redacted...
```

To use one:

1. Open devtools on the app → **Application** → **Cookies** → the origin you are
   actually browsing (`http://localhost:3000` by default).
2. Add a cookie whose **name** is your `SESSION_COOKIE_NAME` (default
   `authgd_session`). The **value** is only the text *after* the `=` — the
   script prints a full `name=value` assignment, but devtools has separate
   fields, and pasting the whole line into the value box fails to authenticate.
3. **Path `/`.** Reload.

Set it on the origin you browse, not on whatever `APP_BASE_URL` happens to say.
Those differ once you point `APP_BASE_URL` at an https tunnel — and over https
the cookie also needs the `Secure` attribute, or the browser will not send it.
The app sets `Secure` automatically for its own cookies when `APP_BASE_URL`
starts with `https` (`src/app/auth/eve/callback/route.ts`), but a cookie you
create by hand is yours to configure.

Two behaviors worth knowing:

- **Re-running revokes the previous run's sessions.** Cookies printed earlier
  stop working; you get a fresh set. That keeps sessions from accumulating and
  makes the output authoritative.
- **The script refuses a non-local `DATABASE_URL`.** Both paths write rows —
  `--reset` destructively, the default by adding fixture accounts — and a dev
  seed has no legitimate remote use. `ALLOW_REMOTE_SEED=1` overrides it
  deliberately.

Character ids come from the reserved **`91_000_000`–`91_999_999`** range
(mains at `91_000_00x`, alts at `91_000_1xx`), chosen to sit clear of the
`90_000_00x` ids `e2e/helpers.ts` generates, so the two can never collide.

### Real OAuth locally, over a tunnel

The seeded cookie above covers most dev work. You need real OAuth only when you
are changing the login or character-link flows themselves.

Both providers redirect back to a URL derived from `APP_BASE_URL`, so they have
to reach your machine. A tunnel with a **stable** domain is what makes this
bearable — a fresh random hostname per run means re-registering the redirect URI
in two developer portals every time.

#### 1. Start the tunnel

```bash
ngrok http 3000 --domain your-stable-domain.ngrok-free.app
```

#### 2. Override `APP_BASE_URL` in `.env.local`

`.env.local` takes precedence over `.env`, and `.env*` is gitignored apart from
`.env.example`. Both loaders agree on that: Next.js applies its own
`.env.local`-wins rule for `npm run dev`, and the `worker` / `db:migrate` /
`db:seed` scripts pass `--env-file-if-exists=.env` before
`--env-file-if-exists=.env.local`, where the later flag overrides the earlier. Keeping the override in a second file means
your working `.env` stays untouched and switching back is deleting one file.

```bash
# .env.local — tunnelled OAuth. Delete this file to go back to localhost.
APP_BASE_URL=https://your-stable-domain.ngrok-free.app
```

A trailing slash is harmless — `src/config.ts` strips it. That matters because
the two OAuth `redirect_uri` values are string-concatenated rather than
URL-joined, so an unnormalised `https://x.ngrok.app/` would yield
`https://x.ngrok.app//auth/eve/callback`, which no longer matches the URI
registered in the developer portal. `z.string().url()` accepts the slash, so
before normalisation this surfaced only as an unexplained redirect mismatch at
login. Write it without the slash anyway — that is the form you register below.

#### 3. Register the redirect URIs

Exactly two, and they must match character-for-character:

| Provider | Redirect URI to register |
|---|---|
| EVE (developers.eveonline.com → your application) | `https://your-stable-domain.ngrok-free.app/auth/eve/callback` |
| Discord (Developer Portal → your app → OAuth2 → Redirects) | `https://your-stable-domain.ngrok-free.app/auth/discord/callback` |

**One EVE entry covers both flows.** Login (`/auth/eve/login`) and adding a
character (`/auth/eve/link`) both call `buildEveAuthorizeUrl`, so they share the
single `/auth/eve/callback` URI. Discord needs only `identify` scope.

#### 4. Browse the tunnel URL, not localhost

Once `APP_BASE_URL` is `https://…`, the session cookie is issued with `Secure`
(`src/app/auth/eve/callback/route.ts`), so the browser will not send it back over
plain `http://localhost:3000`. You will appear logged out no matter how many
times you log in. Use the tunnel origin for the whole session.

This applies to seeded cookies too: paste them on the origin you are browsing,
and mark them `Secure` when that origin is https.

#### The failure that looks like a Discord bug

EVE and Discord treat `redirect_uri` differently, and it matters when you change
`APP_BASE_URL`:

- **EVE** sends `redirect_uri` only on the authorize request. The token exchange
  (`exchangeEveCode`, `src/lib/esi/sso.ts`) sends `grant_type`, `code`, and
  `code_verifier` — no `redirect_uri`.
- **Discord** sends it **twice** — on authorize *and* again in the token exchange
  (`src/lib/discord/oauth.ts`), where it must match the first one exactly.

So if you change `APP_BASE_URL` (or restart the server with a different tunnel
domain) *between* clicking "link Discord" and the redirect landing, the exchange
fails while EVE login keeps working. It reads like a Discord outage; it is a
mid-flight config change. Restart the flow from the current origin.

Since the callbacks were hardened, that failure lands on
`/account?error=discord_failed` rather than a bare 500, so the diagnosis is in
the server log rather than on the screen. Grep for `discord callback failed` (or
`eve callback failed`) — the line carries the underlying error message.

#### What each callback error code means

Both callbacks redirect on every failure so a member always has a way back. The
code in the URL is the only thing distinguishing them, so:

| Code | Reached `/` | Cause |
|---|---|---|
| `oauth_denied` / `discord_denied` | login / account | The member declined at the provider. Nothing was requested. |
| `oauth_expired` / `discord_expired` | login / account | State unknown, already used, or older than the 10-minute transaction TTL (`src/services/oauth-tx.ts`). Also covers a forged `state`. |
| `oauth_failed` / `discord_failed` | login / account | The provider or database threw. Details are logged, never shown. |
| `link_expired` / `link_failed` | account | Same two causes, for adding a character to a session that already exists. |
| `session_expired` | login | The session cookie is gone or dead. Emitted by both callbacks and by `/account`, which distinguishes a dead cookie from no cookie at all. |

A rise in `*_expired` with no matching log lines is normal background: members
abandon flows and browsers pre-fetch. A rise in `*_failed` is not — those always
log.

#### Switching back to localhost

```bash
rm .env.local     # or comment out the APP_BASE_URL line
```

Restart `npm run dev` — `.env.local` is read at process start, not per request.
The registered tunnel redirect URIs can stay in both portals; they are inert
while `APP_BASE_URL` points at localhost, so this is a one-line round trip.

### Expected noise

`--env-file-if-exists` prints one line per missing file, and `tsx` re-execs
node, so a missing `.env.local` produces this **twice**:

```text
.env.local not found. Continuing without it.
```

It is informational, not an error.

### Port 5433 is already allocated

```text
Bind for 0.0.0.0:5433 failed: port is already allocated
```

Something else already holds the port — often another checkout of this repo
running the same compose file under a different project name, in which case you
can just use it. **Do not assume that, though: verify before reusing.** Whatever
holds 5433 becomes your dev database, so pointing at the wrong one silently
gives you someone else's data.

Find the container, then check all three of these:

```bash
docker ps --filter publish=5433 --format '{{.Names}}\t{{.Image}}\t{{.Labels}}'
```

1. **Image** is `postgres:16-alpine` — a different major version will fail or
   behave differently under the same migrations.
2. **Compose project** is a checkout of this repo, not an unrelated service that
   happens to use 5433 (`com.docker.compose.project` in the labels).
3. **The test database exists** — `npm test` creates its own per worktree, so
   this is only a concern under CI or with an explicit `TEST_DATABASE_URL`.
   List them with:

   ```bash
   docker exec <container> psql -U authgd -lqt | cut -d'|' -f1 | grep authgd_test
   ```

If any of those don't hold, stop that container or change the host port rather
than reusing it.

### Note for deployers

`fly.toml` runs the worker as `npx tsx src/worker/index.ts` directly, **not**
`npm run worker`, so it does not inherit the `--env-file` flags. That is
deliberate and safe: `.dockerignore` excludes `.env*`, so no env file exists in
the image, and Fly secrets arrive as real environment variables — which take
precedence over `--env-file` anyway. But it does mean changes to the `worker`
npm script do not reach production.

`npm run db:migrate` **is** the release command (`fly.toml`), so it does carry
the flags into the deploy path. That is what makes the Node floor load-bearing
in production rather than a developer convenience: below Node 22.9 `node`
rejects `--env-file-if-exists` outright and every deploy fails. The floor now
sits at 24 to track Active LTS, well clear of that, but the Dockerfile copies
`.npmrc` before `npm ci` in both stages so `engine-strict` turns any regression
below the floor into a **build** failure instead of a release-time one.

## Branding deploy — set the secrets before you merge

Changing the vocabulary changes only what the page says, never what the database
stores: `TIER_LABEL_*` and `BRAND_*` are read at request time and have defaults,
so **there is no migration and no maintenance window** — a plain rolling deploy,
nothing to scale down.

The one thing that is order-dependent is the vocabulary. Unset, the labels fall
back to the enum values (`Member`, `Associate`, `Alumni`), so an image that
boots before its secrets exist serves the generic words to whoever is logged in
until the next release. Set them first and the new image comes up already
speaking the corp's language:

```bash
fly secrets set BRAND_NAME='<Your Corp>' \
                BRAND_TAGLINE='<subtitle under the name>' \
                BRAND_MOTTO=$'<first line>\n<second line>' \
                BRAND_FOOTER='Est. MMXXV · [<TICKER>]' \
                TIER_LABEL_MEMBER='<full member>' \
                TIER_LABEL_ASSOCIATE='<associate>' \
                TIER_LABEL_ALUMNI='<alumni>'
```

`BRAND_MOTTO` is the only value with structure: it renders as two lines, and
the line break has to survive the shell, which is what `$'…'` is for — plain
single quotes would set a literal backslash-n. An apostrophe inside `$'…'`
needs escaping as `\'`. Everything else is an ordinary string.

Setting secrets triggers a release on its own, so the sequence is: set the
secrets (the old image ignores the new names and keeps serving), wait for that
release to finish, then merge the PR. Watch `fly releases` for the second one.

`TIER_LABEL_PENDING`, `BRAND_MARK_URL`, and `BRAND_SEAL_URL` can be left unset
if their defaults suit you. See `.env.example` for the full list.

### Rollback

`fly secrets unset` the names above and the app returns to its defaults, which
is a valid state rather than a broken one. To go back to the previous code as
well, `fly deploy --image <previous image ref>` — no database work, because
this deploy did none.

## Shared fleet: explicit first use and safe disable

Shared enrollment is default-disabled. A green synthetic suite is **not**
permission to enable it. The operator must separately authorize first use after
normal review/CI and compatible Fly deployment. There is no deploy/startup hook,
new credential, public route or caller-supplied actor. Existing authenticated
Fly operator access is the operational boundary; the existing audit records
`system`, not a verified individual operator identity.

### Bounded empty first use

This path is **only** for an absent gate (disabled/pending/revision 0), or its
explicit initial equivalent: disabled, revision 0, pending key index, null cursor
and null transition timestamp. It refuses **any** row in devices, pairing
requests, key identities, fleet sessions, source intents, authority slots,
recovery challenges, publisher leases, telemetry or legacy eligibility. Expired,
consumed, revoked, conflicted and tombstone rows count; even an empty fenced
authority slot is not first use. It does not delete, reset, merge or reconcile
anything. The unrelated boss-readiness cooldown (`fleet_access_check_gate`),
accounts, Fleet Read grants and browser sessions are neither blockers nor changed.

1. Use the [normal Fly deployment](#deploy-flyio). Verify the migration ledger
   matches the deployed chain and **both web and source worker** are compatible;
   verify old replicas and their in-flight requests are drained. If the migration
   chain has not yet been applied, the migration lock-window guidance below still
   applies. Already-applied migrations are not rerun or edited for bootstrap.
2. Open an existing authorized Fly machine shell on the new image. In `/app`, use
   the deployed `DATABASE_URL`; do not copy it into commands, logs or env files.
   These flags assert deployment checks performed by the operator; they do not
   discover deployments or fabricate external quiescence.
3. Run the read-only inspection, then the separately approved write:

   ```bash
   cd /app
   node --import tsx scripts/fleet-sharing-mode.ts --dry-run --enable --first-use --expected-revision 0 --compatible-web --compatible-worker --old-replicas-drained
   node --import tsx scripts/fleet-sharing-mode.ts --apply --enable --first-use --expected-revision 0 --compatible-web --compatible-worker --old-replicas-drained
   ```

   Dry-run reports `current`, `firstUseCounts`, `refusal` and `releaseReady`.
   Require the initial state, every count zero and `refusal: null`. It is only a
   read-only snapshot, **not** permission to trust those counts later. Apply
   repeats the full check after acquiring the exclusive mode lock and table
   write locks, then commits `ready` + enabled + revision **1** with the existing
   key-ready/mode-transition audit rows in one transaction. No user/device is
   opted in. Lock waits are bounded at 2 seconds and each statement at 5 seconds;
   a failure rolls back, without internal retries or partial initialization.
   Apply requires READ COMMITTED isolation so a snapshot cannot predate a lock
   wait; a nonstandard isolation setting is refused, not silently overridden.
4. Record the returned revision. Re-run the same dry-run with
   `--expected-revision 1`: `current` must now be enabled/ready/revision 1, with
   zero inventory counts before enrollment. `first_use_initial_state_required`
   and `releaseReady: false` are expected now: replay is deliberately refused.
   Inspect the existing system audit, then perform separately authorized live
   acceptance with explicit user consents (see below). Normal pairing and source
   operations, not bootstrap, grant capabilities and start sharing.

On a timeout, conflict, nonempty count, or uncertain command outcome, inspect
again and stop rather than deleting state or changing a revision to force it.
There is no silent ongoing reconciliation. Generic `--enable` without
`--first-use` remains blocked, including after a later disable.

### Safe explicit disable

Keep the compatible web/worker deployed. Dry-run and then apply using the
**current** revision, not an assumed revision copied from an old result. Immediately
after the first-use invocation above, the commands are:

```bash
node --import tsx scripts/fleet-sharing-mode.ts --dry-run --disable --expected-revision 1 --compatible-web --compatible-worker --old-replicas-drained
node --import tsx scripts/fleet-sharing-mode.ts --apply --disable --expected-revision 1 --compatible-web --compatible-worker --old-replicas-drained
```

The returned revision is then **2**. Disable uses the existing transactional
lifecycle drain: ends pending/active/paused source consent, advances source/fetch
and occupied authority generations to fence late workers, clears source evidence,
and deletes only fleet sessions, leases, telemetry and legacy eligibility.
Registrations, key index/conflicts/tombstones, device participation preferences
and capability grants, accounts, SSO grants and browser sessions survive. This
is not device revocation and does not restore an old binary. Verify disabled
mode, zero sessions/leases/telemetry/legacy eligibility and no live source consent
or occupied authority before declaring the drain complete. The first-use dry-run
reports counts only for the Fleet tables in its inventory; it does not verify
preservation of accounts, SSO grants or browser sessions. Check those separately
when verifying retention after disable. Refusal while retained Fleet rows exist
is expected, not a cleanup request.

Before returning old readers, additionally await owned in-flight verification
and token settlement and follow the schema-retaining rollback guidance below.
A code revert alone is never the off procedure. Re-enabling a previously used
installation remains outside this bounded tool.

### Plan the migration lock window before the first deployment

The first deployment carrying the shared-fleet migration chain runs
`npm run db:migrate` as its release command, **before** shared admission is
turned on. Keeping the feature disabled does not avoid DDL locks.
`0021_fantastic_goblin_queen.sql` adds `character.fleet_link_epoch` with
`uuid DEFAULT gen_random_uuid() NOT NULL`. This is a volatile per-row default,
not PostgreSQL's metadata-only constant-default optimization: existing rows
must be rewritten while `ALTER TABLE` holds an `ACCESS EXCLUSIVE` lock.
Concurrent readers/writers and long transactions can delay that lock, and the
rewrite can block application work once acquired. Other ALTERs in the chain
also require their DDL lock windows.

Before that first deployment, the release owner must approve the maintenance
plan: assess table size, free space and expected lock contention in an
appropriate rehearsal; decide the outage/lock-wait budget; arrange web and
worker drain/quiescence and a verified backup/recovery path; and define who
stops a stalled release and when compatible processes resume. Do this before
starting the release command, not as a later shared-mode enablement check.
No production row counts, rewrite duration or live lock measurements are
established by this document or the synthetic suite.

Applied migrations `0018`–`0024` are immutable. On a failed or interrupted
release, inspect which transaction committed and retain the recorded schema
and migration history; do not guess from the deployment status alone. Do not
delete migration-ledger rows, drop/recreate link epochs, or edit/force
reapplication of already-applied SQL to retry or roll back. A later migration
cannot remove the rewrite already required by the preceding `0021`. Follow the
schema-retaining rollback order
below; any further database repair needs a separately reviewed plan.

### Existing-data rollout remains separately blocked

The bounded empty path above does not authorize migration of active Fleet users.
For a nonempty installation, the following remain a separate rollout/design
review, **not new prerequisites for empty first use**:

1. Deploy compatible web **and fleet-source worker** code while admission stays
   off. The pinned pre-feature dispatcher actually drops the new outbox kind;
   successful dispatch by an old worker is not evidence of source processing.
2. Drain old pairing writers and quiesce deletion-capable writers for the entire
   key-index reconciliation. The service's prerequisite booleans acknowledge
   these external checks; they cannot discover deployment quiescence. Reconcile
   in bounded resumable batches, inspect alias/conflict outcomes, and require
   `ready` before shared-mode enablement. Keep original registrations, sticky
   conflicts and deleted-binding tombstones. Never merge ambiguous keys.
3. Drain old readers/in-flight requests. The disposable mixed-version rehearsal
   loads genuine reader, signature and dispatcher modules from
   `62b2c6cd8d5ad7cc346ad4f96205e96e19f3e07d`, recording transitive source hashes.
   Actual old-reader locks block cutover; an authenticated request queued behind
   the drain subsequently fails. Do not substitute a current reader in legacy
   mode or infer that process deployment has been checked by this DB test.
4. Resolve the deferred persisted-audit decisions: whether and how to record
   first source activation and proven recovery-challenge consumption, including
   conflicted/deleted bindings without a unique account actor. Approve event
   semantics, actor attribution and retention before implementation; this
   runbook does not invent event names or payloads, nor authorize routine
   poll/roster history.
   These are not implemented by first use; the existing audit vocabulary remains
   unchanged. Any future general cutover tool needs its own reviewed authorization
   and audit contract, not an arbitrary actor argument or a bypass of this CLI.

Rollback order is also an operator action: disable admission, terminate sources,
await owned verification/token settlement, drain sessions/rows/leases and verify
legacy eligibility is empty **before** old readers return. Retain additive schema,
registrations and the ready key index. Reverting code alone is not a safe rollback.

### Live acceptance after authorized first use

Use the current Windows build for Windows/WebView2/DPAPI and separately authorized
live acceptance: two consenting Member accounts, one boss grant, no participant
grants, quiet receiving, all eligible linked local alts, an outside alt, source
handover/Stop and measured continuity/departure/cache expiry. Verify normal
restart/session recovery needs no browser, remote data never enters Settings or
publication, and network-failed withdrawal never claims acknowledgement. Synthetic
Linux verification does not establish these Windows or live-provider outcomes.

### Reproducing the joint synthetic proof

`npm run test:e2e:fleet` explicitly discovers both fleet-access and fleet-joint
specs, one worker and zero retries, after the ordinary profile. It requires an
explicit absolute `E2E_WINGMAN_ROOT` at immutable Task9b revision
`911ae540db00d822e01c80b6c5236c1fffe719c3` and an `E2E_WINGMAN_PYTHON` pointing into
that checkout's locked dev environment. The same variables are required by the
Python transport unit probes; a missing checkout is an error, not skipped proof.
CI pins `guarzo/FlyGD-Wingman`, not floating main. Each replacement pin requires
separately authorized publication before hosted CI can resolve it, followed by
an actual successful run against that exact pin before claiming hosted
verification. Consult the current PR checks rather than inferring success from
an older pin's results.

That pin is pre-v2: against the current backend its pairing/recovery must be
refused without creating sessions, changing key identity or publishing telemetry.
The former Task10 sharing-success journey belongs to pre-cutover history, not
current-client acceptance. `fleet-source-flow.ts` separately exercises signed
API2 source/control/combat traffic through real outbox/pg-boss and synthetic
providers. The positive current-desktop journey remains the explicit opt-in
[current-client gate](fleet-current-client-verification.md); these retirement
checks neither replace it nor waive its clock fences.

Local commands must name the approved disposable database explicitly:

```bash
# Set the two absolute Wingman variables on each invocation or in the test shell.
# Full Vitest requires this separately provisioned pair on the owned service:
TEST_DATABASE_URL=postgres://authgd:authgd@localhost:5639/authgd_test_unit FLEET_LEGACY_TEST_DATABASE_URL=postgres://authgd:authgd@localhost:5639/authgd_test_unit_legacy_migration NEXT_TELEMETRY_DISABLED=1 npm test
TEST_DATABASE_URL=postgres://authgd:authgd@localhost:5639/authgd_test NEXT_TELEMETRY_DISABLED=1 E2E_DB_PORT=5639 CI=true npm run test:e2e
TEST_DATABASE_URL=postgres://authgd:authgd@localhost:5639/authgd_test NEXT_TELEMETRY_DISABLED=1 E2E_DB_PORT=5639 CI=true npm run test:e2e:fleet
# Separate owned dev-mode proof, still one worker / zero retries:
TEST_DATABASE_URL=postgres://authgd:authgd@localhost:5639/authgd_test NEXT_TELEMETRY_DISABLED=1 E2E_DB_PORT=5639 CI=true E2E_FLEET_SERVER_MODE=dev npm run test:e2e:fleet -- -g 'HTTPS serves'
```

OpenSSL and NSS `certutil` are test prerequisites. The launcher creates a
short-lived CA/leaf, isolated HOME/NSS store and fresh Chrome profiles under
`tmp/task-10`; no system/user trust store is modified. Node trust is bootstrapped
before child imports. Python uses its real default verifying urllib transport,
trusts only the fixture CA, and denies non-fixture sockets/DNS before Wingman
imports. No insecure TLS switch is used. A distinct private HTTP upstream retains
the raw Next GET-framing regression, while browser approvals/cookies, signing and
recovery share one logical HTTPS origin. TLS, Python and worker owners are closed
before owned certificates/install roots are removed; the supplied DB/container is
never destroyed. Do not capture HAR, traces, cookies, keys or roster payloads.

The Fleet Bar adapter keeps the real factory, page-identity admission and
presentation lifecycle. Its native window double uses boolean visibility: a
height fit stages geometry while hidden, and readiness applies it before reveal.
The readiness boolean reports native horizontal-resize capability, not reveal
success; Linux legitimately returns `false`. The identity probe checks every
page callback against missing, invalid, replaced and retired identities, as well
as height fitting, position persistence, page Reset and Hide. With no completed
native resize gesture, settlement returns `ignored` without geometry/settings
changes; settlement returns `resizing` while an admitted header operation owns
geometry.
The position method's optional `begin`/`end` phases bracket pywebview's movement:
begin does not move, activate or write; only the exact current drag ID may end.
Position-only completion returns `None`, not a successful width-save result, so
it cannot clear a prior width warning. Reset/Hide/replacement retire older drag
owners. Legacy position-only calls remain covered. Linux activation/deactivation
retain the honest unavailable result. Actual completed native resize persistence,
including pending width plus a later header position, native-generation fencing,
focus, resize chrome, DPI and monitor behavior need Wingman's native-seam tests
and the separate Windows acceptance pass. Do not change a platform flag or
replace production admission to manufacture that evidence.

The two pinned installations are Linux synthetic roots using the existing
key-protection injection seam, **not installed Windows applications and not
DPAPI or live EVE proof**. They exercise rejection of old clients, including an
attempt to enable participation and produce local telemetry without gaining a
session or publishing a row. The separate API2 source test uses explicit shared
and combat capability approval fixtures, then actual signed HTTP, fleet-only
outbox/pg-boss and strict job handlers against bounded fake SSO/JWT/ESI providers.
It is protocol/backend integration evidence, not a current desktop restart,
future-fleet or live-provider acceptance result.
