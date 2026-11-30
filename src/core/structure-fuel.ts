import { STRUCTURE_ROSTER_STALE_MS } from "@/core/schedules";
import type { DiscordEmbed } from "@/core/structure-event";

export { STRUCTURE_ROSTER_STALE_MS } from "@/core/schedules";

export const FUEL_LEVELS = ["low", "critical", "out"] as const;
export type FuelLevel = (typeof FUEL_LEVELS)[number];
export type FuelState = FuelLevel | "neutral" | "unknown";

const LOW_FUEL_MS = 7 * 24 * 60 * 60_000;
const CRITICAL_FUEL_MS = 48 * 60 * 60_000;
const REFUEL_MINIMUM_EXTENSION_MS = 60 * 60_000;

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

function truncateCodePoints(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join("")}…`;
}

export function buildStructureFuelAlertEmbed(input: {
  structureId: number;
  structureName: string | null;
  typeName: string | null;
  systemId: number;
  fuelExpires: Date | null;
  level: FuelLevel;
  sentAt: Date;
}): DiscordEmbed {
  const subject =
    input.structureName ?? input.typeName ?? `Structure ${input.structureId}`;
  const label =
    input.level === "out"
      ? "is out of fuel"
      : `has ${input.level === "critical" ? "critical" : "low"} fuel`;
  const suffix = ` ${label}`;
  const title = `${truncateCodePoints(subject, 256 - Array.from(suffix).length)}${suffix}`;
  const color =
    input.level === "out" ? 0xe74c3c : input.level === "critical" ? 0xe67e22 : 0xf1c40f;
  return {
    title,
    color,
    fields: input.fuelExpires
      ? [
          {
            name: "Fuel expires",
            value: `<t:${Math.floor(input.fuelExpires.getTime() / 1000)}:F>`,
          },
        ]
      : [{ name: "Fuel", value: "No deadline reported by ESI" }],
    url: `https://zkillboard.com/system/${input.systemId}/`,
    timestamp: input.sentAt.toISOString(),
    footer: { text: `Structure ${input.structureId}` },
  };
}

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
      current.fuelExpires.getTime() - previous.fuelExpires.getTime() >=
        REFUEL_MINIMUM_EXTENSION_MS);

  const sentLevel: FuelLevel | null = newEpisode ? null : retained.sentLevel;
  const sentAt: Date | null = newEpisode ? null : retained.sentAt;
  let pendingLevel: FuelLevel | null = newEpisode ? null : retained.pendingLevel;

  if (current.fuelState === "neutral" || current.fuelState === "unknown") {
    pendingLevel = null;
  } else {
    const level = current.fuelState;
    if (sentLevel !== null && FUEL_RANK[sentLevel] >= FUEL_RANK[level]) {
      pendingLevel = null;
    } else {
      // A new classification supersedes an unsent obsolete level in either
      // direction. Retrying the same current level stays idempotent.
      pendingLevel = level;
    }
  }

  return { sentLevel, pendingLevel, sentAt };
}
