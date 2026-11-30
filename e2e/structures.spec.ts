/**
 * Coverage boundary: Playwright runs with `SYNC_MODE: "dry-run"`
 * (playwright.config.ts), and dry-run makes `getFreshAccessToken` return
 * before any network call — refreshing during a dry run would rotate and
 * destroy a real refresh token. So no e2e test here can reach an ESI fetch;
 * neither job can populate a roster or send an alert under this harness. That
 * behaviour is already proven in tests/ against real Postgres (Tasks 8 and 9).
 * What this file covers instead: the state cascade's sentences, designation
 * via the server action, and the roster/events tables rendering from rows
 * seeded directly into Postgres — plus the nav entry's visibility.
 */
import { expect, test } from "@playwright/test";
import { eq } from "drizzle-orm";
import {
  character,
  structure,
  structureHolder,
  structureReadState,
} from "../src/db/schema";
import { NOTIFICATIONS_SCOPE, STRUCTURES_SCOPE } from "../src/lib/esi/client";
import { resetDb, seedMember, sessionCookieFor, testDb } from "./helpers";

const { db, pool } = testDb();

test.afterAll(() => pool.end());
test.beforeEach(() => resetDb(db));

const CORP = 98_000_321;

test("an admin with no holder is asked to grant", async ({ page, context }) => {
  const admin = await seedMember(db, { name: "Vela Kaine", isAdmin: true });
  await context.addCookies([await sessionCookieFor(db, admin.id)]);
  await page.goto("/admin/structures");

  await expect(page.getByRole("main")).toContainText("No character has granted");
});

test("a seeded roster renders most-alarming-first", async ({ page, context }) => {
  const admin = await seedMember(db, { name: "Vela Kaine", isAdmin: true });
  await context.addCookies([await sessionCookieFor(db, admin.id)]);
  const holderCharacterId = admin.mainCharacterId!;
  await db
    .update(character)
    .set({
      scopes: [STRUCTURES_SCOPE, NOTIFICATIONS_SCOPE],
      tokenStatus: "valid",
      corporationId: CORP,
    })
    .where(eq(character.id, holderCharacterId));
  await db.insert(structureHolder).values({
    id: 1,
    characterId: holderCharacterId,
    corporationId: CORP,
    designatedBy: "e2e",
  });
  const now = new Date();
  await db.insert(structure).values([
    {
      structureId: 1001,
      corporationId: CORP,
      typeId: 1,
      typeName: "Astrahus",
      systemId: 30_000_142,
      name: "Alpha Keep",
      state: "shield_vulnerable",
      fuelExpires: new Date(now.getTime() + 3 * 60 * 60_000),
      observedAt: now,
    },
    {
      structureId: 1002,
      corporationId: CORP,
      typeId: 2,
      typeName: "Fortizar",
      systemId: 30_000_142,
      name: "Bravo Keep",
      state: "hull_reinforce",
      observedAt: now,
    },
    {
      structureId: 1003,
      corporationId: CORP,
      typeId: 3,
      typeName: "Athanor",
      systemId: 30_000_142,
      name: "Charlie Refinery",
      state: "anchoring",
      fuelExpires: new Date(now.getTime() - 2 * 60_000),
      observedAt: now,
    },
    {
      structureId: 1004,
      corporationId: CORP,
      typeId: 4,
      typeName: "Raitaru",
      systemId: 30_000_142,
      name: "Gone Structure",
      state: "online",
      observedAt: now,
      missingSince: now,
    },
    {
      structureId: 1005,
      corporationId: CORP,
      typeId: 4,
      typeName: "Raitaru",
      systemId: 30_000_142,
      name: "Low Fuel Rig",
      state: "online_deprecated",
      fuelExpires: new Date(now.getTime() + 6 * 24 * 60 * 60_000),
      observedAt: now,
    },
    {
      structureId: 1006,
      corporationId: CORP,
      typeId: 4,
      typeName: "Raitaru",
      systemId: 30_000_142,
      name: "Deploying Rig",
      state: "anchoring",
      observedAt: now,
    },
  ]);
  await db.insert(structureReadState).values({
    kind: "roster",
    corporationId: CORP,
    observedAt: now,
    lastAttemptAt: now,
    readStatus: "ok",
  });
  await page.goto("/admin/structures");

  const rows = page
    .getByRole("region", { name: "Structure roster" })
    .locator("tbody > tr");
  await expect(rows).toHaveCount(5);
  await expect(rows.first()).toContainText("hull");
  await expect(page.getByText("Gone Structure")).toHaveCount(0);
  await expect(
    rows.filter({ hasText: "Alpha Keep" }).locator('[data-column="fuel"]'),
  ).toContainText("3h");
  await expect(
    rows.filter({ hasText: "Charlie Refinery" }).locator('[data-column="fuel"]'),
  ).toContainText("out of fuel");
  await expect(
    rows.filter({ hasText: "Alpha Keep" }).locator('[data-column="fuel"]'),
  ).toContainText("critical fuel");
  await expect(
    rows.filter({ hasText: "Low Fuel Rig" }).locator('[data-column="fuel"]'),
  ).toContainText("low fuel");
  await expect(
    rows.filter({ hasText: "Deploying Rig" }).locator('[data-column="fuel"]'),
  ).toContainText("fuel not reported");
});

test("an old successful roster is labelled stale by age", async ({ page, context }) => {
  const admin = await seedMember(db, { name: "Vela Kaine", isAdmin: true });
  await context.addCookies([await sessionCookieFor(db, admin.id)]);
  const holderCharacterId = admin.mainCharacterId!;
  await db
    .update(character)
    .set({
      scopes: [STRUCTURES_SCOPE, NOTIFICATIONS_SCOPE],
      tokenStatus: "valid",
      corporationId: CORP,
    })
    .where(eq(character.id, holderCharacterId));
  await db.insert(structureHolder).values({
    id: 1,
    characterId: holderCharacterId,
    corporationId: CORP,
    designatedBy: "e2e",
  });
  const observedAt = new Date(Date.now() - 3 * 60 * 60_000);
  await db.insert(structure).values({
    structureId: 3001,
    corporationId: CORP,
    typeId: 1,
    typeName: "Astrahus",
    systemId: 30_000_142,
    name: "Old Keep",
    state: "online_deprecated",
    fuelExpires: new Date(Date.now() + 6 * 24 * 60 * 60_000),
    observedAt,
  });
  await db.insert(structureReadState).values({
    kind: "roster",
    corporationId: CORP,
    observedAt,
    lastAttemptAt: observedAt,
    readStatus: "ok",
  });

  await page.goto("/admin/structures");

  await expect(page.getByRole("main")).toContainText("Last successful refresh");
  const fuel = page
    .getByRole("region", { name: "Structure roster" })
    .locator('[data-column="fuel"]');
  await expect(fuel).toContainText("low fuel");
  await expect(fuel).toContainText("stale");
});

test("a failed roster refresh labels last-known fuel stale", async ({
  page,
  context,
}) => {
  const admin = await seedMember(db, { name: "Vela Kaine", isAdmin: true });
  await context.addCookies([await sessionCookieFor(db, admin.id)]);
  const holderCharacterId = admin.mainCharacterId!;
  await db
    .update(character)
    .set({
      scopes: [STRUCTURES_SCOPE, NOTIFICATIONS_SCOPE],
      tokenStatus: "valid",
      corporationId: CORP,
    })
    .where(eq(character.id, holderCharacterId));
  await db.insert(structureHolder).values({
    id: 1,
    characterId: holderCharacterId,
    corporationId: CORP,
    designatedBy: "e2e",
  });
  const now = new Date();
  await db.insert(structure).values({
    structureId: 2001,
    corporationId: CORP,
    typeId: 1,
    typeName: "Astrahus",
    systemId: 30_000_142,
    name: "Last Known Keep",
    state: "online",
    fuelExpires: new Date(now.getTime() + 3 * 60 * 60_000),
    observedAt: now,
  });
  await db.insert(structureReadState).values({
    kind: "roster",
    corporationId: CORP,
    observedAt: now,
    lastAttemptAt: new Date(now.getTime() + 1),
    readStatus: "failed",
  });

  await page.goto("/admin/structures");

  await expect(page.getByRole("main")).toContainText("latest refresh failed");
  const row = page
    .getByRole("region", { name: "Structure roster" })
    .locator("tbody > tr");
  await expect(row.locator('[data-column="fuel"]')).toContainText("stale");
});

test("designating a holder through the server action clears the ask", async ({
  page,
  context,
}) => {
  const admin = await seedMember(db, { name: "Vela Kaine", isAdmin: true });
  await context.addCookies([await sessionCookieFor(db, admin.id)]);
  const holderCharacterId = admin.mainCharacterId!;
  await db
    .update(character)
    .set({
      scopes: [STRUCTURES_SCOPE, NOTIFICATIONS_SCOPE],
      tokenStatus: "valid",
      corporationId: CORP,
    })
    .where(eq(character.id, holderCharacterId));

  await page.goto("/admin/structures");
  await expect(page.getByRole("main")).toContainText(
    "granted structure access but is not",
  );
  await page.getByRole("button", { name: "Designate as holder" }).click();

  await expect(page.getByRole("main")).not.toContainText("is not the holder");
});

test("corp-changed shows the designate form and never a second primary action", async ({
  page,
  context,
}) => {
  const admin = await seedMember(db, { name: "Vela Kaine", isAdmin: true });
  await context.addCookies([await sessionCookieFor(db, admin.id)]);
  const holderCharacterId = admin.mainCharacterId!;
  await db
    .update(character)
    .set({
      scopes: [STRUCTURES_SCOPE, NOTIFICATIONS_SCOPE],
      tokenStatus: "valid",
      corporationId: CORP,
    })
    .where(eq(character.id, holderCharacterId));
  await db.insert(structureHolder).values({
    id: 1,
    characterId: holderCharacterId,
    corporationId: CORP,
    designatedBy: "e2e",
  });
  // The character leaves the pinned corp after designation — this is what
  // produces corp-changed, distinct from the holder never existing.
  await db
    .update(character)
    .set({ corporationId: CORP + 1 })
    .where(eq(character.id, holderCharacterId));

  await page.goto("/admin/structures");

  await expect(page.getByRole("button", { name: "Designate as holder" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Check now" })).toHaveCount(0);
});

test("Structures appears in the admin nav and not for a plain member", async ({
  page,
  context,
}) => {
  const admin = await seedMember(db, { name: "Vela Kaine", isAdmin: true });
  await context.addCookies([await sessionCookieFor(db, admin.id)]);
  await page.goto("/admin/structures");
  await expect(
    page.locator(".shell__nav").getByRole("link", { name: "Structures" }),
  ).toBeVisible();

  await resetDb(db);
  const member = await seedMember(db, { name: "Rane Solette", tier: "member" });
  await context.clearCookies();
  await context.addCookies([await sessionCookieFor(db, member.id)]);
  await page.goto("/account");
  await expect(
    page.locator(".shell__nav").getByRole("link", { name: "Structures" }),
  ).toHaveCount(0);
});
