import { describe, expect, it } from "vitest";
import {
  STRUCTURE_ROSTER_STALE_MS,
  buildStructureFuelAlertEmbed,
  classifyStructureFuel,
  isStructureRosterStale,
  planFuelAlertTransition,
  type FuelAlertSnapshot,
} from "@/core/structure-fuel";

const now = new Date("2026-11-30T12:00:00.000Z");
const hours = (n: number) => new Date(now.getTime() + n * 60 * 60_000);

function snapshot(over: Partial<FuelAlertSnapshot> = {}): FuelAlertSnapshot {
  return {
    corporationId: 98000001,
    fuelExpires: hours(24 * 10),
    fuelState: "neutral",
    missingSince: null,
    sentLevel: null,
    pendingLevel: null,
    sentAt: null,
    ...over,
  };
}

describe("isStructureRosterStale", () => {
  it("stays fresh through 2h30 and becomes stale one millisecond later", () => {
    expect(
      isStructureRosterStale(new Date(now.getTime() - STRUCTURE_ROSTER_STALE_MS), now),
    ).toBe(false);
    expect(
      isStructureRosterStale(
        new Date(now.getTime() - STRUCTURE_ROSTER_STALE_MS - 1),
        now,
      ),
    ).toBe(true);
  });

  it("treats a never-observed roster as stale", () => {
    expect(isStructureRosterStale(null, now)).toBe(true);
  });
});

describe("classifyStructureFuel", () => {
  it("uses the exact 7d and 48h boundaries", () => {
    expect(classifyStructureFuel("online_deprecated", hours(24 * 7), now)).toBe("low");
    expect(
      classifyStructureFuel("online_deprecated", hours(24 * 7 + 1 / 3600), now),
    ).toBe("neutral");
    expect(classifyStructureFuel("online_deprecated", hours(48), now)).toBe("critical");
    expect(classifyStructureFuel("online_deprecated", hours(48 + 1 / 3600), now)).toBe(
      "low",
    );
  });

  it("classifies an exact or past deadline as out of fuel", () => {
    expect(classifyStructureFuel("online_deprecated", now, now)).toBe("out");
    expect(classifyStructureFuel("armor_reinforce", hours(-1), now)).toBe("out");
  });

  it("keeps lifecycle and future unknown states from becoming false out-of-fuel reports", () => {
    for (const state of [
      "anchor_vulnerable",
      "anchoring",
      "deploy_vulnerable",
      "fitting_invulnerable",
      "onlining_vulnerable",
      "unanchored",
      "unknown",
      "future_ccp_state",
    ]) {
      expect(classifyStructureFuel(state, null, now), state).toBe("unknown");
    }
  });

  it("classifies omitted fuel on established operational states as out", () => {
    for (const state of [
      "online_deprecated",
      "shield_vulnerable",
      "armor_vulnerable",
      "armor_reinforce",
      "hull_vulnerable",
      "hull_reinforce",
    ]) {
      expect(classifyStructureFuel(state, null, now), state).toBe("out");
    }
  });
});

describe("buildStructureFuelAlertEmbed", () => {
  it("keeps the complete fuel label inside Discord's 256-code-point title limit", () => {
    const embed = buildStructureFuelAlertEmbed({
      structureId: 1,
      structureName: "X".repeat(280),
      typeName: null,
      systemId: 30000142,
      fuelExpires: hours(24),
      level: "critical",
      sentAt: now,
    });
    expect(Array.from(embed.title)).toHaveLength(256);
    expect(embed.title).toMatch(/ has critical fuel$/);
  });
});

describe("planFuelAlertTransition", () => {
  it("queues the first current actionable level", () => {
    expect(planFuelAlertTransition(null, snapshot({ fuelState: "critical" }))).toEqual({
      sentLevel: null,
      pendingLevel: "critical",
      sentAt: null,
    });
  });

  it("escalates a pending low alert directly to critical", () => {
    expect(
      planFuelAlertTransition(
        snapshot({ fuelState: "low", pendingLevel: "low" }),
        snapshot({ fuelExpires: hours(24), fuelState: "critical" }),
      ),
    ).toMatchObject({ pendingLevel: "critical", sentLevel: null });
  });

  it("replaces an obsolete higher pending level after reclassification", () => {
    const deadline = hours(48);
    expect(
      planFuelAlertTransition(
        snapshot({
          fuelExpires: deadline,
          fuelState: "critical",
          pendingLevel: "critical",
        }),
        snapshot({
          fuelExpires: new Date(deadline.getTime() + 30 * 60_000),
          fuelState: "low",
        }),
      ),
    ).toMatchObject({ pendingLevel: "low", sentLevel: null });
  });

  it("does not queue a level already successfully sent", () => {
    const sentAt = hours(-1);
    expect(
      planFuelAlertTransition(
        snapshot({ fuelState: "low", sentLevel: "low", sentAt }),
        snapshot({ fuelExpires: hours(24 * 6), fuelState: "low" }),
      ),
    ).toEqual({ sentLevel: "low", pendingLevel: null, sentAt });
  });

  it("does not treat a small deadline drift as refuel", () => {
    const sentAt = hours(-1);
    const deadline = hours(24 * 2);
    expect(
      planFuelAlertTransition(
        snapshot({
          fuelExpires: deadline,
          fuelState: "critical",
          sentLevel: "critical",
          sentAt,
        }),
        snapshot({
          fuelExpires: new Date(deadline.getTime() + 59 * 60_000),
          fuelState: "critical",
        }),
      ),
    ).toEqual({ sentLevel: "critical", pendingLevel: null, sentAt });
  });

  it("resets the episode when the deadline moves later even in the same bucket", () => {
    const sentAt = hours(-1);
    expect(
      planFuelAlertTransition(
        snapshot({
          fuelExpires: hours(24 * 2),
          fuelState: "critical",
          sentLevel: "critical",
          sentAt,
        }),
        snapshot({ fuelExpires: hours(24 * 3), fuelState: "critical" }),
      ),
    ).toEqual({ sentLevel: null, pendingLevel: "critical", sentAt: null });
  });

  it("cancels pending work in an unknown state without forgetting a completed send", () => {
    const sentAt = hours(-1);
    expect(
      planFuelAlertTransition(
        snapshot({
          fuelExpires: null,
          fuelState: "out",
          pendingLevel: "out",
          sentLevel: "low",
          sentAt,
        }),
        snapshot({ fuelExpires: null, fuelState: "unknown" }),
      ),
    ).toEqual({ sentLevel: "low", pendingLevel: null, sentAt });
  });

  it("suppresses alerts for missing rows while preserving episode state", () => {
    const sentAt = hours(-1);
    expect(
      planFuelAlertTransition(
        snapshot({
          fuelState: "critical",
          sentLevel: "low",
          pendingLevel: "critical",
          sentAt,
        }),
        snapshot({
          fuelState: "critical",
          missingSince: now,
          sentLevel: "low",
          pendingLevel: "critical",
          sentAt,
        }),
      ),
    ).toEqual({ sentLevel: "low", pendingLevel: null, sentAt });
  });
});
