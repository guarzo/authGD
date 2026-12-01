/**
 * The most frequent job (location) runs every 15 minutes
 * (`JOB_CRON` in src/core/schedules.ts). 90 minutes is six missed ticks: long
 * enough that a slow run or a single retry never pages, short enough that a
 * dead worker is caught within about 90 minutes plus the monitor's own poll
 * interval. Comparison is <=, so a run landing exactly on the threshold reads
 * as fresh. 90 is a hand-picked constant, not derived from the tick interval —
 * changing the busiest schedule does not change it. Deliberately a constant and
 * not an environment variable — a second knob would drift from the schedules.
 */
export const STALE_AFTER_MS = 90 * 60 * 1000;

export type Freshness = { fresh: boolean; ageSec: number | null };

export function evaluateFreshness(
  newestStartedAt: Date | null,
  now: Date,
  thresholdMs: number = STALE_AFTER_MS,
): Freshness {
  if (!newestStartedAt) return { fresh: false, ageSec: null };
  const ageMs = now.getTime() - newestStartedAt.getTime();
  return { fresh: ageMs <= thresholdMs, ageSec: Math.floor(ageMs / 1000) };
}

/**
 * pg-boss 12 registers each instance and heartbeats it every 30 seconds. The
 * worker leaves `instanceHeartbeatSeconds` at its pg-boss default, and
 * `workerHeartbeat` in `@/services/health` reads `pgboss_v48.instance` rather
 * than the removed v10 `version.maintained_on`. This is worker-scoped, so an
 * idle queue cannot masquerade as a dead process.
 */
export const HEARTBEAT_INTERVAL_MS = 30 * 1000;

/**
 * Three missed instance heartbeats, matching pg-boss 12's own live-instance
 * contract. Ordinary query latency or one missed tick stays green; a dead
 * worker is caught within 90 seconds rather than waiting for job freshness.
 */
export const HEARTBEAT_STALE_AFTER_MS = 3 * HEARTBEAT_INTERVAL_MS;
