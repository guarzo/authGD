import { expect, test } from "@playwright/test";
import { sql } from "drizzle-orm";
import { resetDb, seedMember, sessionCookieFor, testDb } from "./helpers";

const { db, pool } = testDb();
test.afterAll(() => pool.end());
test.beforeEach(() => resetDb(db));

/**
 * The error boundary. Every test here drives it through a *real* throw rather
 * than rendering the component directly, because most of what is being pinned
 * is framework behaviour that only exists at runtime — which title wins, what
 * `reset()` does to component identity, what `usePathname()` resolves to
 * inside a boundary.
 *
 * The trigger throughout is a table renamed out from under a page, restored in
 * `finally`. It is picked so the *guard* still passes and only the page body
 * falls over, which is the exact shape this boundary exists for; and the table
 * is always one the page reads and `generateMetadata` does not, so a static
 * `metadata` export still resolves and there is something for the hoisted
 * `<title>` to actually compete with.
 *
 * An earlier draft used `/payouts/<not a uuid>`, relying on postgres raising
 * 22P02 on the uuid cast. #80 fixed that route to 404 — correctly; it was
 * sweep finding 7, and this spec's first version said in as many words that
 * the coupling was intended. The rename technique replaces it because it does
 * not depend on any URL being malformed, so the next validation fix cannot
 * quietly turn these tests into assertions about a 404 page.
 */

/** `/payouts` reads payout_operation in its body, after `requirePayoutReader`
 *  (which reads neither payouts table), and exports a static
 *  `metadata: { title: "Operations" }` that resolves either way. `resetDb`
 *  truncates the table, so the rename is always undone.
 *
 *  payout_operation rather than loot_pool: `listPayoutOperations` skips its
 *  loot_pool and payout_participant child queries when the first page comes
 *  back empty (`payout-view.ts:125`), and these tests seed no operations — so
 *  renaming loot_pool stopped making the page throw at all. The operations
 *  query itself has no such short-circuit, which is the property this helper
 *  needs. */
async function breakPayoutsList<T>(run: () => Promise<T>): Promise<T> {
  await db.execute(sql`ALTER TABLE payout_operation RENAME TO payout_operation_probe`);
  try {
    return await run();
  } finally {
    await db.execute(sql`ALTER TABLE payout_operation_probe RENAME TO payout_operation`);
  }
}

const BROKEN_ROUTE = "/payouts";

test("the tab stops naming the page that failed", async ({ page, context }) => {
  const member = await seedMember(db, {
    name: "Link Follower",
    tier: "member",
    status: "active",
  });
  await context.addCookies([await sessionCookieFor(db, member.id)]);

  await breakPayoutsList(async () => {
    await page.goto(BROKEN_ROUTE);
    await expect(page.getByRole("heading", { name: "Something broke" })).toBeVisible();

    // `payouts/page.tsx` exports a static `metadata.title = "Operations"`, which
    // resolves whether or not the body throws, and this is the assertion that
    // the hoisted <title> beats it. Worth pinning precisely because the
    // segment-scoped `not-found.tsx` was measured going the other way — the
    // two boundaries genuinely differ, and a reader who knows one case will
    // guess the other one wrong.
    await expect(page).toHaveTitle("Something broke · Test Corp");
  });
});

test("focus lands in the boundary rather than on <body>", async ({ page, context }) => {
  const member = await seedMember(db, {
    name: "Link Follower",
    tier: "member",
    status: "active",
  });
  await context.addCookies([await sessionCookieFor(db, member.id)]);

  await breakPayoutsList(async () => {
    await page.goto(BROKEN_ROUTE);
    await expect(page.getByRole("heading", { name: "Something broke" })).toBeVisible();

    const focused = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      text: document.activeElement?.textContent,
    }));
    expect(focused.tag).toBe("H1");
    expect(focused.text).toBe("Something broke");
  });
});

test("a retry that fails again re-announces instead of looking like a dead click", async ({
  page,
  context,
}) => {
  const member = await seedMember(db, {
    name: "Link Follower",
    tier: "member",
    status: "active",
  });
  await context.addCookies([await sessionCookieFor(db, member.id)]);

  await breakPayoutsList(async () => {
    await page.goto(BROKEN_ROUTE);
    const retry = page.getByRole("button", { name: /Try again|Trying/ });
    await expect(retry).toBeVisible();

    // Move focus off the heading first, so "focus is on the h1" afterwards can
    // only be the boundary having re-run its focus effect — not a leftover from
    // the initial render.
    await retry.focus();
    await expect
      .poll(async () => page.evaluate(() => document.activeElement?.tagName))
      .toBe("BUTTON");

    await retry.click();

    // The table is still renamed away, so the retry is deterministically going
    // to fail and the boundary comes back. What must be observable is that
    // *something happened*: the remount re-runs FocusHeading, which pulls focus
    // back to the h1 and gets the page re-announced. Without it a screen-reader
    // user gets no confirmation the press landed at all, and presses again.
    await expect
      .poll(
        async () =>
          page.evaluate(() => ({
            tag: document.activeElement?.tagName,
            text: document.activeElement?.textContent,
          })),
        { timeout: 10_000 },
      )
      .toEqual({ tag: "H1", text: "Something broke" });

    await expect(page.getByRole("heading", { name: "Something broke" })).toBeVisible();
  });
});

/*
 * The other outcome, and the one that had no announcement at all: the retry
 * works. `reset()` unmounts the boundary, so the button holding focus goes with
 * it, the URL never changes, and nothing is left mounted to run a focus effect
 * — focus fell to `<body>` and a screen-reader user heard silence on the single
 * press that succeeded.
 *
 * Note the shape of the setup: the table is restored BEFORE the click, by
 * letting `breakPayoutsList` exit while the broken page is still on screen.
 * That is what makes the retry deterministically succeed, and it is the only
 * difference from the failing-retry test above.
 *
 * Writing it that way is also what exposed the larger defect this test now
 * guards. With the table repaired and the press made, the boundary came back
 * anyway: `reset()` alone re-runs the segment from the client router cache,
 * which is still holding the payload that threw, so for a server-side failure
 * the button could not recover anything at all. The fix pairs it with
 * `router.refresh()` (see error.tsx). So the first assertion below — that the
 * page is actually back — is the load-bearing one; the focus assertions ride
 * on top of a retry that now works.
 */
test("a retry that succeeds hands focus to the recovered page", async ({
  page,
  context,
}) => {
  const member = await seedMember(db, {
    name: "Retry Winner",
    tier: "member",
    status: "active",
  });
  await context.addCookies([await sessionCookieFor(db, member.id)]);

  await breakPayoutsList(async () => {
    await page.goto(BROKEN_ROUTE);
    await expect(page.getByRole("heading", { name: "Something broke" })).toBeVisible();
  });

  // The table is back; this press repairs the page.
  const retry = page.getByRole("button", { name: /Try again|Trying/ });
  await retry.focus();
  await retry.click();

  await expect(page.getByRole("heading", { name: "Operations" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Something broke" })).toHaveCount(0);

  // Focus is on the recovered page's own main — the skip link's target, and
  // where a member skipping to content would have landed. Asserting the
  // boundary marker is absent as well as the tag: both mains carry
  // `id="main"`, and `data-error-boundary` is the attribute the fix uses to
  // tell them apart, so a regression that focuses the wrong one still fails
  // here rather than passing on the tag alone.
  await expect
    .poll(
      async () =>
        page.evaluate(() => ({
          tag: document.activeElement?.tagName,
          boundary: document.activeElement?.hasAttribute("data-error-boundary"),
        })),
      { timeout: 10_000 },
    )
    .toEqual({ tag: "MAIN", boundary: false });
});

test("the boundary keeps an admin inside the admin section", async ({
  page,
  context,
}) => {
  const admin = await seedMember(db, {
    name: "Boss",
    tier: "member",
    status: "active",
    isAdmin: true,
  });
  await context.addCookies([await sessionCookieFor(db, admin.id)]);

  // Every admin page validates its own query params — `/admin/accounts` falls
  // back on an unknown `sort`, `/admin/audit` guards `before` with
  // `Number.isFinite` — so there is no URL that makes one of them throw, which
  // is the app being right rather than a gap. Same technique as the payouts
  // tests above: `/admin/sync` also reads pg-boss's v12 instance table for its worker
  // heartbeat, but that read is deliberately fail-open (`workerHeartbeat`,
  // @/services/health — a missing relation resolves to `{status: "never"}`
  // rather than throwing), so `sync_run` is still the one table whose absence takes the
  // page down. It is read *after* `requireAdminPage()`, so renaming it away
  // leaves the admin guard passing and takes down only the page body. Renamed
  // back in `finally` so the truncate in `beforeEach` still finds the table.
  await db.execute(sql`ALTER TABLE sync_run RENAME TO sync_run_probe`);
  try {
    await page.goto("/admin/sync");
    await expect(page.getByRole("heading", { name: "Something broke" })).toBeVisible();

    // The four admin destinations, under the nav's admin accessible name — not
    // the single "Your account" link a member gets. The wordmark follows the
    // same `admin` prop, which is the link that used to walk an admin out of
    // the section it promises to be "home" for.
    const nav = page.getByRole("navigation", { name: "Admin" });
    await expect(nav.getByRole("link", { name: "Members" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Audit log" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Sync" })).toBeVisible();
    // And NOT Operations — even though this particular admin can read them, being
    // seeded tier `member`. `isAdmin` and `tier` are orthogonal columns, so
    // standing on a route behind the admin guard proves the admin bit and
    // nothing whatever about tier. A boundary that inferred one from the other
    // would hand an alumni admin — the default tier — a link that redirects
    // them straight back out. The real `/admin/*` header does offer Operations to
    // this same account, off a tier read the layout performs; that gap between
    // the two is the whole of what "the same rule on weaker evidence" costs,
    // and it is deliberately paid in the safe direction (`nav-items.ts`).
    await expect(nav.getByRole("link", { name: "Operations", exact: true })).toHaveCount(
      0,
    );
    await expect(page.locator(".shell__register")).toHaveText("Admin");
    await expect(page.locator("a.shell__mark")).toHaveAttribute(
      "href",
      "/admin/accounts",
    );

    // And the escape goes back to the section, not to /account.
    await expect(page.getByRole("link", { name: "Back to Members" })).toBeVisible();

    // The escape comes first. Both controls are the plain grade and sit 8px
    // apart, so position is the only thing separating them — and the lede
    // above has just told this member their action may already have taken
    // effect and to check before sending it again. Offering the re-send as
    // the first and visually equal choice contradicts the sentence directly
    // above it.
    //
    // Asserted on DOM order rather than on x-coordinates: `.btn-row` wraps at
    // narrow widths, so the leftmost control is not stably the first one, and
    // the tab order this also fixes follows the DOM either way.
    const escapeFirst = await page.evaluate(() => {
      const row = document.querySelector(".btn-row")!;
      const back = row.querySelector("a.btn")!;
      const retry = row.querySelector("button.btn")!;
      // Node.DOCUMENT_POSITION_FOLLOWING — retry comes after back.
      return (back.compareDocumentPosition(retry) & 4) !== 0;
    });
    expect(escapeFirst, "Try again sits before the escape route").toBe(true);
  } finally {
    await db.execute(sql`ALTER TABLE sync_run_probe RENAME TO sync_run`);
  }
});

test("the boundary keeps a payouts reader inside payouts, and offers no admin links", async ({
  page,
  context,
}) => {
  const member = await seedMember(db, {
    name: "Link Follower",
    tier: "member",
    status: "active",
  });
  await context.addCookies([await sessionCookieFor(db, member.id)]);

  await breakPayoutsList(async () => {
    await page.goto(BROKEN_ROUTE);
    await expect(page.getByRole("heading", { name: "Something broke" })).toBeVisible();

    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("link", { name: "Operations" })).toBeVisible();
    // `access.isAdmin` is the one thing the boundary cannot read, so the admin
    // shortcut the real /payouts header offers conditionally is dropped rather
    // than guessed. A plain reader must not be shown a link that bounces.
    await expect(nav.getByRole("link", { name: "Members" })).toHaveCount(0);

    await expect(page.getByRole("link", { name: "Back to Operations" })).toHaveAttribute(
      "href",
      "/payouts",
    );
  });

  // The escape is followed only after the table is back, so this asserts it
  // reaches a *working* list rather than bouncing off the same throw. The link
  // is a plain `<a href>`, so this is a document load.
  await page.getByRole("link", { name: "Back to Operations" }).click();
  await expect(page).toHaveURL(/\/payouts$/);
  await expect(page.getByRole("heading", { name: "Operations", level: 1 })).toBeVisible();
});

test("the reference is inside the instruction that asks for it", async ({
  page,
  context,
}) => {
  const member = await seedMember(db, {
    name: "Link Follower",
    tier: "member",
    status: "active",
  });
  await context.addCookies([await sessionCookieFor(db, member.id)]);

  await breakPayoutsList(async () => {
    await page.goto(BROKEN_ROUTE);
    const alert = page.locator("p.notice--bad");
    await expect(alert).toContainText("tell an admin what you were doing");

    // The point of the merge: a member who follows the instruction to the letter
    // now relays the digest, because it is in the same sentence. It used to be a
    // separate line below the alert with no instruction attached to it.
    await expect(alert).toContainText("quote reference");
    const digest = alert.locator("code.mono");
    await expect(digest).toBeVisible();
    expect((await digest.innerText()).trim()).not.toBe("");

    // And it sits *in* the sentence, not beside it. `.notice` is `display:
    // flex` so the glyph in `::before` can hold its own column, which makes
    // every top-level child of the notice a flex item laid out in the row box
    // — the `<code>` became item 2 and the text runs around it items 1 and 3,
    // each separated by the container's `gap: var(--s-3)`. The DOM order was
    // right and the reading was not: "quote reference  4292868890  ." with the
    // digest floated off the words that name it and the period stranded past
    // it. `toContainText` cannot see that, because the text is all present and
    // in order in the DOM; only the painted boxes disagree. So measure them.
    //
    // The trailing period, ranged rather than located — it is a bare text node
    // with no element to address. Two pixels of slack for subpixel layout; the
    // gap this guards against is `--s-3`, an order of magnitude wider.
    const stranded = await alert.evaluate((el) => {
      const code = el.querySelector("code")!;
      const tail = code.nextSibling!;
      const range = document.createRange();
      range.selectNodeContents(tail);
      return {
        codeRight: code.getBoundingClientRect().right,
        tailLeft: range.getBoundingClientRect().left,
      };
    });
    expect(
      stranded.tailLeft - stranded.codeRight,
      "the period after the digest is stranded across a flex gap",
    ).toBeLessThan(2);

    // Only the value is monospaced. The prose around it, "reference" included,
    // stays proportional — DESIGN.md's split, which the old `dim mono` line ran
    // backwards by setting a code face on an English word.
    const fonts = await alert.evaluate((el) => ({
      prose: getComputedStyle(el).fontFamily,
      value: getComputedStyle(el.querySelector("code")!).fontFamily,
    }));
    expect(fonts.value).toContain("Plex");
    expect(fonts.prose).not.toContain("Plex");
  });
});

test("the lede no longer claims the request didn't go through", async ({
  page,
  context,
}) => {
  const member = await seedMember(db, {
    name: "Link Follower",
    tier: "member",
    status: "active",
  });
  await context.addCookies([await sessionCookieFor(db, member.id)]);

  await breakPayoutsList(async () => {
    await page.goto(BROKEN_ROUTE);
    const lede = page.locator("p.page__lede");

    // The sentence this page cannot support: a throw while enqueueing lands here
    // *after* the write it follows, so "didn't go through" is false in exactly
    // the case the file's own comment describes.
    await expect(lede).not.toContainText("didn't go through");
    await expect(lede).not.toContainText("didn’t go through");

    // The fault assignment is the best sentence on the surface and survives the
    // rewrite verbatim.
    await expect(lede).toContainText("a fault on this end, not something you did");
    await expect(lede).toContainText("check whether it took effect");
  });
});
