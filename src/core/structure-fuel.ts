import { STRUCTURE_ROSTER_STALE_MS } from "@/core/schedules";

export { STRUCTURE_ROSTER_STALE_MS } from "@/core/schedules";

export const FUEL_LEVELS = ["low", "critical", "out"] as const;
export type FuelLevel = (typeof FUEL_LEVELS)[number];
export type FuelState = FuelLevel | "neutral" | "unknown";

const LOW_FUEL_MS = 7 * 24 * 60 * 60_000;
const CRITICAL_FUEL_MS = 48 * 60 * 60_000;

/** States where an omitted fuel deadline is consistent with the structure not yet
 * or no longer being fuelled. Any state CCP adds in the future stays unknown rather
 * than being guessed into an out-of-fuel alert. */
const NON_OPERATIONAL_STATES = new Set([
  "anchor_vulnerable",
  "anchoring",
  "deploy_vulnerable",
  "fitting_invulnerable",
  "onlining_vulnerable",
  "unanchored",
  "unknown",
]);

const OPERATIONAL_STATES = new Set([
  "online_deprecated",
  "shield_vulnerable",
  "armor_vulnerable",
  "armor_reinforce",
  "hull_vulnerable",
  "hull_reinforce",
]);

export function classifyStructureFuel(
  state: string,
  fuelExpires: Date | null,
  now: Date,
): FuelState {
  if (fuelExpires === null) {
    if (NON_OPERATIONAL_STATES.has(state) || !OPERATIONAL_STATES.has(state)) {
      return "unknown";
    }
    return "out";
  }

  const remaining = fuelExpires.getTime() - now.getTime();
  if (remaining <= 0) return "out";
  if (remaining <= CRITICAL_FUEL_MS) return "critical";
  if (remaining <= LOW_FUEL_MS) return "low";
  return "neutral";
}

export function isStructureRosterStale(observedAt: Date | null, now: Date): boolean {
  return (
    observedAt === null ||
    now.getTime() - observedAt.getTime() > STRUCTURE_ROSTER_STALE_MS
  );
}

const FUEL_RANK: Record<FuelLevel, number> = {
  low: 1,
  critical: 2,
  out: 3,
};

export type FuelAlertSnapshot = {
  corporationId: number;
  fuelExpires: Date | null;
  fuelState: FuelState;
  missingSince: Date | null;
  sentLevel: FuelLevel | null;
  pendingLevel: FuelLevel | null;
  sentAt: Date | null;
};

export type FuelAlertTransition = Pick<
  FuelAlertSnapshot,
  "sentLevel" | "pendingLevel" | "sentAt"
>;

/** Purely decides what the successful roster write should persist. Delivery is
 * recorded by the worker only after the webhook succeeds. */
export function planFuelAlertTransition(
  previous: FuelAlertSnapshot | null,
  current: FuelAlertSnapshot,
): FuelAlertTransition {
  const retained = previous
    ? {
        sentLevel: previous.sentLevel,
        pendingLevel: previous.pendingLevel,
        sentAt: previous.sentAt,
      }
    : { sentLevel: null, pendingLevel: null, sentAt: null };

  if (current.missingSince !== null) {
    return { ...retained, pendingLevel: null };
  }

  const newEpisode =
    previous === null ||
    previous.corporationId !== current.corporationId ||
    (previous.fuelExpires === null && current.fuelExpires !== null) ||
    (previous.fuelExpires !== null &&
      current.fuelExpires !== null &&
      current.fuelExpires.getTime() > previous.fuelExpires.getTime());

  let sentLevel: FuelLevel | null = newEpisode ? null : retained.sentLevel;
  let sentAt: Date | null = newEpisode ? null : retained.sentAt;
  let pendingLevel: FuelLevel | null = newEpisode ? null : retained.pendingLevel;

  if (current.fuelState === "neutral" || current.fuelState === "unknown") {
    pendingLevel = null;
  } else {
    const level = current.fuelState;
    if (sentLevel !== null && FUEL_RANK[sentLevel] >= FUEL_RANK[level]) {
      pendingLevel = null;
    } else if (pendingLevel === null || FUEL_RANK[level] > FUEL_RANK[pendingLevel]) {
      pendingLevel = level;
    }
  }

  return { sentLevel, pendingLevel, sentAt };
}
