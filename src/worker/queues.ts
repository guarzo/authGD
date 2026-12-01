import { type PgBoss, type Queue, type UpdateQueueOptions } from "pg-boss";
import { cronFor } from "@/core/schedules";

export const QUEUES = {
  membership: "membership",
  membershipRecheck: "membership-recheck",
  contacts: "contacts",
  wanderer: "wanderer",
  discordRoles: "discord-roles",
  tokenHealth: "token-health",
  purge: "purge",
  location: "location",
  accessLists: "access-lists",
  structures: "structures",
  structureEvents: "structure-events",
  fleetSource: "fleet-source",
  fleetAutomatic: "fleet-automatic",
  deadLetter: "ops-dead-letter",
} as const;

/** ~5 tries over ~30 min: 60 s base delay with exponential backoff. */
const RETRY = { retryLimit: 5, retryDelay: 60, retryBackoff: true };

/**
 * Global singleton keys that do not follow the `${queue}:all` shape. Only
 * discord-roles differs, for historical reasons.
 *
 * This is the ONE definition. A scheduled tick, the "sync everything" fan-out
 * and a single-job re-run all have to name the same key or pg-boss stops
 * coalescing them and the job double-queues — and that agreement used to be
 * four hand-copied string literals across two files with nothing cross-checking
 * them. Renaming one and leaving the others was a silent production bug that
 * every existing test still passed.
 */
const GLOBAL_SINGLETON_KEYS: Record<string, string> = {
  [QUEUES.discordRoles]: "roles:all",
};

/** The singleton key for a queue-wide (non-account-scoped) run of `queue`. */
export function globalSingletonKey(queue: string): string {
  return GLOBAL_SINGLETON_KEYS[queue] ?? `${queue}:all`;
}

export const SCHEDULED_QUEUES = [
  QUEUES.membership,
  QUEUES.membershipRecheck,
  QUEUES.contacts,
  QUEUES.wanderer,
  QUEUES.discordRoles,
  QUEUES.tokenHealth,
  QUEUES.purge,
  QUEUES.location,
  QUEUES.accessLists,
  QUEUES.structures,
  QUEUES.structureEvents,
] as const;

type QueueDefinition = {
  name: string;
  create: Omit<Queue, "name">;
  update: UpdateQueueOptions;
};

export function queueDefinitions(): QueueDefinition[] {
  const dlq = {
    name: QUEUES.deadLetter,
    create: { ...RETRY },
    update: { ...RETRY },
  } satisfies QueueDefinition;
  const source = [QUEUES.fleetSource, QUEUES.fleetAutomatic].map(
    (name) =>
      ({
        name,
        create: {
          policy: "short",
          retryLimit: 0,
          retryDelay: 0,
          retryBackoff: false,
          expireInSeconds: 30,
          retentionSeconds: 60,
        },
        update: {
          retryLimit: 0,
          retryDelay: 0,
          retryBackoff: false,
          expireInSeconds: 30,
          retentionSeconds: 60,
          deadLetter: null,
        },
      }) satisfies QueueDefinition,
  );
  const scheduled = SCHEDULED_QUEUES.map(
    (name) =>
      ({
        name,
        create: { policy: "short", ...RETRY, deadLetter: QUEUES.deadLetter },
        update: { ...RETRY, deadLetter: QUEUES.deadLetter },
      }) satisfies QueueDefinition,
  );
  return [dlq, ...source, ...scheduled];
}

/** Create immutable pg-boss shape once, then repair only mutable settings. */
export async function createQueues(boss: PgBoss): Promise<void> {
  for (const definition of queueDefinitions()) {
    await boss.createQueue(definition.name, definition.create);
    const installed = await boss.getQueue(definition.name);
    if (!installed) throw new Error(`queue ${definition.name} is missing after creation`);
    const expectedPolicy = definition.create.policy ?? "standard";
    const expectedPartition = definition.create.partition ?? false;
    if (
      installed.policy !== expectedPolicy ||
      installed.partition !== expectedPartition
    ) {
      throw new Error(
        `queue ${definition.name} policy cannot be changed after creation: ` +
          `expected ${expectedPolicy}/${expectedPartition ? "partitioned" : "shared"}, ` +
          `found ${installed.policy}/${installed.partition ? "partitioned" : "shared"}`,
      );
    }
    await boss.updateQueue(definition.name, definition.update);
  }

  const dlq = await boss.getQueue(QUEUES.deadLetter);
  if (dlq?.deadLetter) {
    throw new Error(
      `queue ${QUEUES.deadLetter} has a dead-letter target (${dlq.deadLetter}); ` +
        "remove it before starting the worker",
    );
  }
}

/**
 * Spec schedules. pg-boss allows ONE schedule per queue, which is why the
 * weekly affiliation_invalid recheck is its own queue. Hourly jobs are
 * staggered to avoid stampeding shared integrations.
 *
 * The cron expressions themselves live in `@/core/schedules` because the admin
 * sync page renders their cadence: registering from the same constant is what
 * makes that display a fact rather than a second copy that can rot.
 */
export async function scheduleJobs(boss: PgBoss): Promise<void> {
  for (const name of SCHEDULED_QUEUES) {
    const cron = cronFor(name);
    // A queue with no cron entry would silently never tick. Fail startup
    // instead: the boot watchdog turns that into an alert an admin can see.
    if (!cron) throw new Error(`queue ${name} has no schedule in JOB_CRON`);
    await boss.schedule(
      name,
      cron,
      { jobType: name },
      // Shared with the dispatcher so a scheduled tick and an on-demand
      // trigger coalesce instead of double-queueing.
      { singletonKey: globalSingletonKey(name) },
    );
  }
}
