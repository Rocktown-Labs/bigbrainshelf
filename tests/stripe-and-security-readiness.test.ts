// Stripe + security readiness pins:
//  1. Stripe SDK v23 club downgrade reads current_period_end from
//     subscription.items.data[*] (with legacy root and cancel_at fallbacks).
//  2. Stripe webhook handles async_payment_succeeded (fulfillment) and
//     async_payment_failed (pending order expiration).
//  3. Tokenized /order receipt sets privacy headers, omits Tracking on
//     pending/missing states, scrubs ?token= via history.replaceState before
//     Tracking on complete orders, and Sentry strips sensitive query params.
//  4. Password resets revoke existing sessions for both Better Auth
//     (revokeSessionsOnPasswordReset: true) and house admin sessions
//     (settings['admin_session_revoked_at'] + admin Better Auth sessions).
//  5. consumeDownload enforces DOWNLOAD_LIMIT atomically in one conditional
//     upsert so concurrent requests at count = 4 cannot exceed 5.
// Run with: bun tests/stripe-and-security-readiness.test.ts
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { subscriptionPeriodEnd } from "../src/lib/club";
import {
  createAdminSession,
  verifyAdminSession,
  readAdminSessionRevokedAt,
  revokeAdminSessions,
} from "../src/lib/admin-session";
import {
  DOWNLOAD_LIMIT,
  consumeDownload,
  grantForOrder,
} from "../src/lib/download-guard";

const root = resolve(import.meta.dir, "..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");

let failures = 0;
function assert(cond: any, label: string) {
  if (cond) console.log("PASS:", label);
  else {
    failures += 1;
    console.error("FAIL:", label);
  }
}

function makeDb(raw: Database) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: any[]) {
          const stmt = raw.query(sql);
          return {
            async run() {
              const r = stmt.run(...args) as any;
              return { meta: { changes: r?.changes ?? 0 } };
            },
            async first() {
              return stmt.get(...args) ?? null;
            },
            async all() {
              return { results: stmt.all(...args) };
            },
          };
        },
      };
    },
  } as any;
}

// ---- 1. Stripe v23 subscriptionPeriodEnd + downgrade route ----------------
assert(
  subscriptionPeriodEnd({
    id: "sub_v23",
    items: { data: [{ id: "si_1", current_period_end: 1799000000 }] },
  }) === 1799000000,
  "v23 subscription reads current_period_end from items.data[0]"
);
assert(
  subscriptionPeriodEnd({
    id: "sub_multi",
    items: {
      data: [
        { id: "si_1", current_period_end: 1799000000 },
        { id: "si_2", current_period_end: 1805000000 },
      ],
    },
  }) === 1805000000,
  "multi-item subscription takes the latest item current_period_end"
);
assert(
  subscriptionPeriodEnd({ id: "sub_legacy", current_period_end: 1788000000 }) === 1788000000,
  "legacy subscription falls back to root current_period_end"
);
assert(
  subscriptionPeriodEnd({ id: "sub_cancel_at", cancel_at: 1795000000 }) === 1795000000,
  "falls back to cancel_at when item and root period end are absent"
);
assert(subscriptionPeriodEnd(null) === 0 && subscriptionPeriodEnd({}) === 0, "empty subscription returns 0");

const downgradeSrc = read("src/pages/api/club/downgrade.ts");
assert(
  downgradeSrc.includes("subscriptionPeriodEnd(sub)") &&
    !downgradeSrc.includes("(sub as any).current_period_end"),
  "downgrade route uses subscriptionPeriodEnd helper instead of legacy root property"
);

// ---- 2. Stripe async payment webhooks -------------------------------------
const webhookSrc = read("src/pages/api/stripe/webhook.ts");
assert(
  webhookSrc.includes('event.type === "checkout.session.async_payment_succeeded"'),
  "webhook handles checkout.session.async_payment_succeeded"
);
assert(
  webhookSrc.includes('event.type === "checkout.session.async_payment_failed"'),
  "webhook handles checkout.session.async_payment_failed"
);
assert(
  webhookSrc.indexOf("checkout.session.async_payment_succeeded") <
    webhookSrc.indexOf("await processCheckoutCompleted"),
  "async_payment_succeeded routes into checkout fulfillment"
);

// ---- 3. Tokenized /order page & Sentry URL sanitization -------------------
const orderSrc = read("src/pages/order.astro");
assert(
  orderSrc.includes('Astro.response.headers.set("Cache-Control", "private, no-store")'),
  "/order sets Cache-Control: private, no-store"
);
assert(
  orderSrc.includes('Astro.response.headers.set("X-Robots-Tag", "noindex, nofollow")'),
  "/order sets X-Robots-Tag: noindex, nofollow"
);
assert(
  orderSrc.includes('Astro.response.headers.set("Referrer-Policy", "no-referrer")'),
  "/order sets Referrer-Policy: no-referrer"
);
assert(
  orderSrc.includes("window.history.replaceState(null, \"\", location.pathname)"),
  "/order strips query string via history.replaceState on complete"
);
assert(
  orderSrc.indexOf("window.history.replaceState") < orderSrc.indexOf("<Tracking"),
  "/order scrubs ?token= BEFORE <Tracking> mounts"
);
assert(
  orderSrc.includes("{complete && <Tracking traksEvent={purchaseTraksEvent} />}"),
  "/order omits <Tracking> on pending and missing states"
);

const trackingSrc = read("src/components/Tracking.astro");
assert(
  trackingSrc.includes('["token", "code", "state"]') &&
    trackingSrc.includes("request: { url: safeUrl }"),
  "Tracking Sentry reporter strips sensitive query parameters before reporting"
);

// ---- 4. Password-reset session revocation ---------------------------------
const authSrc = read("src/lib/auth.ts");
assert(
  authSrc.includes("revokeSessionsOnPasswordReset: true"),
  "Better Auth enables revokeSessionsOnPasswordReset"
);

const resetSrc = read("src/pages/api/admin-auth/reset.ts");
assert(
  resetSrc.includes("revokeAdminSessions(e.DB, now)"),
  "admin password reset revokes existing admin sessions"
);
const middlewareSrc = read("src/middleware.ts");
assert(
  middlewareSrc.includes("readAdminSessionRevokedAt") &&
    middlewareSrc.includes("verifyAdminSession"),
  "middleware checks admin session revocation timestamp"
);
const adminLoginSrc = read("src/pages/api/admin-auth/login.ts");
const googleCbSrc = read("src/pages/api/auth/callback/google.ts");
assert(
  adminLoginSrc.includes("createAdminSession(") && googleCbSrc.includes("createAdminSession("),
  "admin login and Google owner callback mint sessions with iat via createAdminSession"
);

const adminRaw = new Database(":memory:");
adminRaw.exec(`
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT);
CREATE TABLE "session" (id TEXT PRIMARY KEY, userId TEXT NOT NULL, token TEXT NOT NULL);
INSERT INTO "user" (id, email, role) VALUES
  ('u_admin', 'cg@rocktownlabs.com', 'admin'),
  ('u_cust', 'parent@example.com', 'user');
INSERT INTO "session" (id, userId, token) VALUES
  ('s_admin_1', 'u_admin', 'tok_admin_1'),
  ('s_cust_1', 'u_cust', 'tok_cust_1');
`);
const adminDb = makeDb(adminRaw);
const SECRET = "test-secret-for-admin-sessions";
const t0 = 1_750_000_000_000;
const preResetCookie = await createAdminSession("cg@rocktownlabs.com", SECRET, t0);
assert(
  (await verifyAdminSession(preResetCookie, SECRET, 0, t0 + 1000)) === "cg@rocktownlabs.com",
  "fresh admin session verifies before password reset"
);

// Legacy cookie without iat (pre-deploy format)
const legacyPayload = btoa(JSON.stringify({ email: "cg@rocktownlabs.com", exp: Math.floor(t0 / 1000) + 3600 }));
const key = await crypto.subtle.importKey(
  "raw",
  new TextEncoder().encode(SECRET),
  { name: "HMAC", hash: "SHA-256" },
  false,
  ["sign"]
);
const legacySig = btoa(
  String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(legacyPayload))))
);
const legacyCookie = `${legacyPayload}.${legacySig}`;
assert(
  (await verifyAdminSession(legacyCookie, SECRET, 0, t0 + 1000)) === "cg@rocktownlabs.com",
  "legacy admin cookie without iat still works before any reset"
);

const resetAt = t0 + 5_000;
await revokeAdminSessions(adminDb, resetAt);
const storedRevokedAt = await readAdminSessionRevokedAt(adminDb);
assert(storedRevokedAt === resetAt, "revokeAdminSessions stores revocation timestamp in settings");
assert(
  (await verifyAdminSession(preResetCookie, SECRET, storedRevokedAt, resetAt + 1000)) === null,
  "pre-reset admin cookie is rejected after password reset"
);
assert(
  (await verifyAdminSession(legacyCookie, SECRET, storedRevokedAt, resetAt + 1000)) === null,
  "legacy admin cookie without iat is rejected after password reset"
);
const postResetCookie = await createAdminSession("cg@rocktownlabs.com", SECRET, resetAt + 100);
assert(
  (await verifyAdminSession(postResetCookie, SECRET, storedRevokedAt, resetAt + 1000)) === "cg@rocktownlabs.com",
  "post-reset admin cookie is accepted"
);
const remainingSessions = adminRaw.query('SELECT id FROM "session"').all() as any[];
assert(
  remainingSessions.length === 1 && remainingSessions[0].id === "s_cust_1",
  "revokeAdminSessions clears admin Better Auth sessions without touching customer sessions"
);

// ---- 5. Atomic download budget concurrency --------------------------------
const dlRaw = new Database(":memory:");
const dlDb = makeDb(dlRaw);
const grant = grantForOrder({ id: "order-race-1", email: "buyer@example.com" });

// Consume up to DOWNLOAD_LIMIT - 1 (4)
for (let i = 1; i < DOWNLOAD_LIMIT; i++) {
  const r = await consumeDownload(dlDb, grant, "mira", "picture");
  assert(r.ok && r.count === i, `pre-race download ${i} succeeds`);
}

// Fire 5 concurrent downloads when only 1 slot remains
const raceResults = await Promise.all([
  consumeDownload(dlDb, grant, "mira", "picture"),
  consumeDownload(dlDb, grant, "mira", "picture"),
  consumeDownload(dlDb, grant, "mira", "picture"),
  consumeDownload(dlDb, grant, "mira", "picture"),
  consumeDownload(dlDb, grant, "mira", "picture"),
]);
const allowedCount = raceResults.filter((r) => r.ok).length;
const deniedCount = raceResults.filter((r) => !r.ok).length;
const finalRow = dlRaw
  .query("SELECT download_count FROM download_counts WHERE grant_key = ? AND slug = ? AND file_kind = ?")
  .get(grant.grantKey, "mira", "picture") as any;
assert(allowedCount === 1 && deniedCount === 4, "exactly 1 of 5 concurrent requests succeeds when 1 slot remains");
assert(Number(finalRow?.download_count) === DOWNLOAD_LIMIT, "final download_count never exceeds DOWNLOAD_LIMIT");

const dlGuardSrc = read("src/lib/download-guard.ts");
assert(
  dlGuardSrc.includes("WHERE download_counts.download_count < ?") &&
    dlGuardSrc.includes("RETURNING download_count"),
  "consumeDownload enforces cap atomically in one conditional upsert"
);

if (failures) {
  console.error(`\n${failures} FAILURE(S)`);
  process.exit(1);
}
console.log("\nALL STRIPE AND SECURITY READINESS TESTS PASSED");
