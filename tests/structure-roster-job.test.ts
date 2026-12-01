import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { runStructuresJob } from "@/jobs/structures";
import { structure } from "@/db/schema";
import {
  EsiError,
  NOTIFICATIONS_SCOPE,
  STRUCTURES_SCOPE,
  type EsiCorporationStructure,
  type StructuresEsi,
} from "@/lib/esi/client";
import { classifyEsiError } from "@/core/errors";
import {
  designateStructureHolder,
  getReadStates,
  getRoster,
} from "@/services/structures";
import { setupTestDb, truncateAll } from "./helpers/db";
import { testConfig } from "./helpers/config";
import { seedAccount, seedCharacter } from "./helpers/seed";

const CORP = 98000001;
const HOLDER = 90000001;

let ctx: Awaited<ReturnType<typeof setupTestDb>>;
beforeAll(async () => {
  ctx = await setupTestDb();
});
afterAll(() => ctx.cleanup());
beforeEach(() => truncateAll(ctx.db));

/** A refresh that always succeeds, rotating to a new blob. */
const okToken = (async () =>
  new Response(JSON.stringify({ access_token: "at", refresh_token: "rt2" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;

function fakeEsi(opts: {
  structures?: EsiCorporationStructure[];
  error?: Error;
}): StructuresEsi {
  return {
    getCorporationStructures: async () => {
      if (opts.error) throw opts.error;
      return opts.structures ?? [];
    },
    getUniverseNames: async (ids: number[]) =>
      ids.map((id) => ({ id, name: `name-${id}`, category: "inventory_type" })),
  };
}

function struct(id: number, over: Partial<EsiCorporationStructure> = {}) {
  return {
    structureId: id,
    typeId: 35832,
    systemId: 30004268,
    name: `S${id}`,
    state: "shield_vulnerable",
    stateTimerStart: null,
    stateTimerEnd: null,
    fuelExpires: null,
    ...over,
  };
}

/**
 * Designates a holder pinned to CORP, with both scopes granted and a live
 * token, and optionally moves the character's CURRENT corp elsewhere so the
 * corp-changed branch can be exercised.
 */
async function designate(opts: { currentCorp?: number; scopes?: string[] } = {}) {
  const account = await seedAccount(ctx.db);
  await seedCharacter(ctx.db, testConfig(), {
    id: HOLDER,
    accountId: account.id,
    corporationId: opts.currentCorp ?? CORP,
    scopes: opts.scopes ?? [STRUCTURES_SCOPE, NOTIFICATIONS_SCOPE],
    tokenStatus: "valid",
    // The helper encrypts this with the test key itself — never pass a
    // pre-encrypted blob (tests/helpers/seed.ts:33-50).
    refreshToken: "refresh",
  });
  await designateStructureHolder(ctx.db, HOLDER, CORP, account.id);
  return account;
}

function run(esi: StructuresEsi, fetchImpl = okToken, cfg = testConfig()) {
  return runStructuresJob({ db: ctx.db, cfg, esi, fetchImpl });
}

function webhookFetch(posts: Array<Record<string, unknown>>, fail = false): typeof fetch {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("login.eveonline.com")) {
      return okToken(input, init);
    }
    posts.push({ raw: String(init?.body), at: Date.now() });
    return new Response(null, { status: fail ? 503 : 204 });
  };
  return fetchImpl;
}

function noWebhookConfig() {
  const cfg = testConfig();
  return {
    ...cfg,
    discord: {
      ...cfg.discord,
      opsWebhookUrl: undefined,
      structureWebhookUrl: undefined,
    },
  };
}

describe("runStructuresJob", () => {
  it("returns ok with noHolder when nothing is designated", async () => {
    const res = await run(fakeEsi({}));
    expect(res.status).toBe("ok");
    expect(res.counts?.noHolder).toBe(1);
  });

  it("does not call ESI when the holder lacks the scope", async () => {
    await designate({ scopes: [] });
    let called = false;
    const esi: StructuresEsi = {
      getCorporationStructures: async () => {
        called = true;
        return [];
      },
      getUniverseNames: async () => [],
    };
    const res = await run(esi);
    expect(called).toBe(false);
    expect(res.counts?.scopeMissing).toBe(1);
  });

  it("refuses to read when the holder has left the pinned corporation", async () => {
    await designate({ currentCorp: 98000002 });
    const res = await run(fakeEsi({ structures: [struct(1)] }));
    expect(res.counts?.corpChanged).toBe(1);
    const states = await getReadStates(ctx.db, CORP);
    expect(states.roster.readStatus).toBe("failed");
    expect(states.roster.detail).toBe("corp-changed");
    expect(await getRoster(ctx.db, CORP)).toHaveLength(0);
  });

  it("records forbidden and mutates no roster rows on a corp-roles 403", async () => {
    await designate();
    await run(fakeEsi({ structures: [struct(1)] })); // one good read first
    const res = await run(
      fakeEsi({
        error: new EsiError("Character does not have required role(s)", 403, "permanent"),
      }),
    );
    expect(res.status).toBe("partial");
    const states = await getReadStates(ctx.db, CORP);
    expect(states.roster.readStatus).toBe("forbidden");
    // the last GOOD read's timestamp survives the failure
    expect(states.roster.observedAt).toBeInstanceOf(Date);
    const rows = await getRoster(ctx.db, CORP);
    expect(rows).toHaveLength(1);
    expect(rows[0].missingSince).toBeNull();
  });

  it("pins a corp-roles 403 as permanent, not needs_reauth", () => {
    // Load-bearing on CCP's error PROSE: classifyEsiError maps 403 to
    // needs_reauth only when the body names a scope/token/authorization
    // problem. If CCP reworded this, `forbidden` would start reading as a
    // token fault and send admins round the re-auth loop forever.
    expect(
      classifyEsiError(403, { error: "Character does not have required role(s)" }),
    ).toBe("permanent");
    expect(classifyEsiError(403, { error: "invalid token" })).toBe("needs_reauth");
  });

  it("stamps missingSince rather than deleting a structure that stopped appearing", async () => {
    await designate();
    await run(fakeEsi({ structures: [struct(1), struct(2)] }));
    await run(fakeEsi({ structures: [struct(1)] }));
    const rows = await getRoster(ctx.db, CORP);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.structureId === 2)?.missingSince).toBeInstanceOf(Date);
    expect(rows.find((r) => r.structureId === 1)?.missingSince).toBeNull();
  });

  it("clears missingSince when a structure reappears", async () => {
    await designate();
    await run(fakeEsi({ structures: [struct(1), struct(2)] }));
    await run(fakeEsi({ structures: [struct(1)] }));
    await run(fakeEsi({ structures: [struct(1), struct(2)] }));
    const rows = await getRoster(ctx.db, CORP);
    expect(rows.find((r) => r.structureId === 2)?.missingSince).toBeNull();
  });

  it("replaces the stored fuel expiry after a successful refuel refresh", async () => {
    await designate();
    const before = new Date("2026-12-01T00:00:00.000Z");
    const after = new Date("2026-12-08T00:00:00.000Z");
    await run(fakeEsi({ structures: [struct(1, { fuelExpires: before })] }));
    await run(fakeEsi({ structures: [struct(1, { fuelExpires: after })] }));
    expect((await getRoster(ctx.db, CORP))[0].fuelExpires).toEqual(after);
  });

  it("preserves the last fuel expiry but records a failed stale refresh", async () => {
    await designate();
    const fuelExpires = new Date("2026-12-01T00:00:00.000Z");
    await run(fakeEsi({ structures: [struct(1, { fuelExpires })] }));
    await expect(
      run(fakeEsi({ error: new EsiError("ESI down", 503, "transient") })),
    ).rejects.toThrow("roster read failed");
    expect((await getRoster(ctx.db, CORP))[0].fuelExpires).toEqual(fuelExpires);
    const state = (await getReadStates(ctx.db, CORP)).roster;
    expect(state.readStatus).toBe("failed");
    expect(state.observedAt).toBeInstanceOf(Date);
  });

  it("records a stale refresh when token refresh fails transiently", async () => {
    await designate();
    await run(fakeEsi({ structures: [struct(1)] }));
    const ssoDown = (async () => new Response("down", { status: 503 })) as typeof fetch;
    await expect(run(fakeEsi({ structures: [] }), ssoDown)).rejects.toThrow(
      "token refresh failed",
    );
    expect((await getReadStates(ctx.db, CORP)).roster.readStatus).toBe("failed");
    expect((await getRoster(ctx.db, CORP))[0].missingSince).toBeNull();
  });

  it("alerts a low-fuel structure once and records the delivered episode", async () => {
    await designate();
    const posts: Array<Record<string, unknown>> = [];
    const fuelExpires = new Date(Date.now() + 6 * 24 * 60 * 60_000);
    const esi = fakeEsi({ structures: [struct(1, { fuelExpires })] });

    const first = await run(
      esi,
      webhookFetch(posts),
      testConfig({ DISCORD_STRUCTURE_ROLE_ID: "123456789012345678" }),
    );
    expect(first.counts).toMatchObject({ queued: 1, alerted: 1, failedPosts: 0 });
    expect(posts).toHaveLength(1);
    expect(String(posts[0].raw)).not.toContain('"content"');
    expect((await getRoster(ctx.db, CORP))[0]).toMatchObject({
      fuelAlertSentLevel: "low",
      fuelAlertPendingLevel: null,
    });
    expect((await getRoster(ctx.db, CORP))[0].fuelAlertSentAt).toBeInstanceOf(Date);

    const repeated = await run(esi, webhookFetch(posts));
    expect(repeated.counts).toMatchObject({ queued: 0, alerted: 0 });
    expect(posts).toHaveLength(1);
  });

  it("escalates a sent low alert and resets a same-bucket refuel as a new episode", async () => {
    await designate();
    const posts: Array<Record<string, unknown>> = [];
    const fetchImpl = webhookFetch(posts);
    await run(
      fakeEsi({
        structures: [
          struct(1, { fuelExpires: new Date(Date.now() + 6 * 24 * 60 * 60_000) }),
        ],
      }),
      fetchImpl,
    );
    await run(
      fakeEsi({
        structures: [struct(1, { fuelExpires: new Date(Date.now() + 36 * 60 * 60_000) })],
      }),
      fetchImpl,
    );
    expect((await getRoster(ctx.db, CORP))[0].fuelAlertSentLevel).toBe("critical");

    await run(
      fakeEsi({
        structures: [struct(1, { fuelExpires: new Date(Date.now() + 46 * 60 * 60_000) })],
      }),
      fetchImpl,
    );
    expect(posts).toHaveLength(3);
    expect((await getRoster(ctx.db, CORP))[0].fuelAlertSentLevel).toBe("critical");
  });

  it("leaves failed posts pending for retry and clears pending on an unknown lifecycle state", async () => {
    await designate();
    const low = new Date(Date.now() + 6 * 24 * 60 * 60_000);
    const critical = new Date(Date.now() + 30 * 60 * 60_000);
    await run(
      fakeEsi({ structures: [struct(1, { fuelExpires: low })] }),
      webhookFetch([]),
    );
    const failed = await run(
      fakeEsi({ structures: [struct(1, { fuelExpires: critical })] }),
      webhookFetch([], true),
    );
    expect(failed.status).toBe("partial");
    expect((await getRoster(ctx.db, CORP))[0]).toMatchObject({
      fuelAlertSentLevel: "low",
      fuelAlertPendingLevel: "critical",
    });

    const posts: Array<Record<string, unknown>> = [];
    await run(
      fakeEsi({ structures: [struct(1, { state: "anchoring", fuelExpires: null })] }),
      webhookFetch(posts),
    );
    expect(posts).toHaveLength(0);
    expect((await getRoster(ctx.db, CORP))[0]).toMatchObject({
      fuelAlertSentLevel: "low",
      fuelAlertPendingLevel: null,
    });
  });

  it("does not create or post fuel alerts without a configured webhook", async () => {
    await designate();
    const posts: Array<Record<string, unknown>> = [];
    await run(
      fakeEsi({
        structures: [struct(1, { fuelExpires: new Date(Date.now() + 24 * 60 * 60_000) })],
      }),
      webhookFetch(posts),
      noWebhookConfig(),
    );
    expect(posts).toHaveLength(0);
    expect((await getRoster(ctx.db, CORP))[0]).toMatchObject({
      fuelAlertSentLevel: null,
      fuelAlertPendingLevel: null,
      fuelAlertSentAt: null,
    });
  });

  it("clears pending alerts when ESI omits the structure", async () => {
    await designate();
    const fuelExpires = new Date(Date.now() + 24 * 60 * 60_000);
    await run(
      fakeEsi({ structures: [struct(1, { fuelExpires })] }),
      webhookFetch([], true),
    );
    expect((await getRoster(ctx.db, CORP))[0].fuelAlertPendingLevel).toBe("critical");
    await run(fakeEsi({ structures: [] }), webhookFetch([]));
    const row = (await getRoster(ctx.db, CORP))[0];
    expect(row.missingSince).toBeInstanceOf(Date);
    expect(row.fuelAlertPendingLevel).toBeNull();
  });

  it("posts at most ten pending fuel alerts in severity and structure-id order", async () => {
    await designate();
    const posts: Array<Record<string, unknown>> = [];
    const at = (hours: number) => new Date(Date.now() + hours * 60 * 60_000);
    const rows = [
      struct(30, { state: "shield_vulnerable", fuelExpires: at(120) }),
      struct(20, { state: "shield_vulnerable", fuelExpires: at(120) }),
      struct(10, { state: "shield_vulnerable", fuelExpires: at(-1) }),
      struct(11, { state: "shield_vulnerable", fuelExpires: at(-1) }),
      ...Array.from({ length: 8 }, (_, index) =>
        struct(40 + index, {
          state: "shield_vulnerable",
          fuelExpires: at(24 * 6),
        }),
      ),
    ];

    const result = await run(fakeEsi({ structures: rows }), webhookFetch(posts));
    expect(result.counts).toMatchObject({ queued: 12, alerted: 10 });
    const bodies = posts.map((post) => JSON.stringify(post));
    for (let index = 1; index < posts.length; index += 1) {
      expect(
        Number(posts[index].at) - Number(posts[index - 1].at),
      ).toBeGreaterThanOrEqual(400);
    }
    expect(bodies[0]).toContain("S10");
    expect(bodies[1]).toContain("S11");
    expect(bodies[2]).toContain("S20");
    expect(bodies[3]).toContain("S30");
    const lowPosted = (await getRoster(ctx.db, CORP))
      .filter((row) => row.structureId >= 40 && row.fuelAlertSentLevel === "low")
      .map((row) => row.structureId);
    expect(lowPosted).toEqual([40, 41, 42, 43, 44, 45]);
  });

  it("does not post pending rows belonging to a previous corporation", async () => {
    await designate();
    await ctx.db.insert(structure).values({
      structureId: 999,
      corporationId: CORP + 1,
      typeId: 35832,
      systemId: 30004268,
      name: "Old corp structure",
      state: "online_deprecated",
      observedAt: new Date(),
      fuelAlertPendingLevel: "out",
    });
    const posts: Array<Record<string, unknown>> = [];
    await run(fakeEsi({ structures: [] }), webhookFetch(posts));
    expect(posts).toHaveLength(0);
    const [old] = await ctx.db
      .select()
      .from(structure)
      .where(eq(structure.structureId, 999));
    expect(old.fuelAlertPendingLevel).toBe("out");
  });

  it("acknowledges an already-posted alert while a holder changes after the roster commit", async () => {
    const account = await designate();
    const deadline = new Date(Date.now() + 24 * 60 * 60_000);
    let posts = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("login.eveonline.com")) return okToken(input, init);
      posts += 1;
      await designateStructureHolder(ctx.db, HOLDER, CORP + 1, account.id);
      return new Response(null, { status: 204 });
    };

    const result = await run(
      fakeEsi({ structures: [struct(1, { fuelExpires: deadline })] }),
      fetchImpl,
    );
    expect(posts).toBe(1);
    expect(result.counts?.alerted).toBe(1);
    const [row] = await ctx.db
      .select()
      .from(structure)
      .where(eq(structure.structureId, 1));
    expect(row.fuelAlertSentLevel).toBe("critical");
    expect(row.fuelAlertPendingLevel).toBeNull();
  });

  it("does not acknowledge an older same-level episode after refuel", async () => {
    await designate();
    const firstDeadline = new Date(Date.now() + 24 * 60 * 60_000);
    const secondDeadline = new Date(Date.now() + 36 * 60 * 60_000);
    const esi = fakeEsi({ structures: [struct(1, { fuelExpires: firstDeadline })] });
    const raced: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("login.eveonline.com")) return okToken(input, init);
      await ctx.db
        .update(structure)
        .set({ fuelExpires: secondDeadline, fuelAlertPendingLevel: "critical" })
        .where(eq(structure.structureId, 1));
      return new Response(null, { status: 204 });
    };

    const result = await run(esi, raced);
    expect(result.counts?.alerted).toBe(0);
    const [row] = await ctx.db
      .select()
      .from(structure)
      .where(eq(structure.structureId, 1));
    expect(row.fuelExpires).toEqual(secondDeadline);
    expect(row.fuelAlertPendingLevel).toBe("critical");
    expect(row.fuelAlertSentLevel).toBeNull();
  });

  it("keeps a good type name when the name lookup fails", async () => {
    await designate();
    await run(fakeEsi({ structures: [struct(1)] }));
    const esi: StructuresEsi = {
      getCorporationStructures: async () => [struct(1)],
      getUniverseNames: async () => {
        throw new Error("names down");
      },
    };
    await run(esi);
    expect((await getRoster(ctx.db, CORP))[0].typeName).toBe("name-35832");
  });
});
