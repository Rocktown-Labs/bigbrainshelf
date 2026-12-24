// Stripe + security readiness pins:
//  1. Stripe SDK v23 club downgrade reads current_period_end from
//     subscription.items.data[*] (with legacy root and cancel_at fallbacks).
//  2. Stripe webhook handles async_payment_succeeded (fulfillment),
//     async_payment_failed (recorded without expiring the still-payable
//     session) and no_payment_required checkouts.
//  3. Tokenized /order receipt sets privacy headers, omits Tracking on
//     pending/missing states, scrubs ?token= via history.replaceState before
//     Tracking on complete orders, and Sentry strips sensitive query params.
//  4. Password resets revoke existing sessions for both Better Auth
//     (revokeSessionsOnPasswordReset: true) and house admin sessions
//     (settings['admin_session_revoked_at'] + admin Better Auth sessions),
//     with password, token removal and revocation committed atomically.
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
  isBridgeAdminSessionFresh,
  revokeAdminSessions,
  commitAdminPasswordReset,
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

function makeDb(raw: Database, opts: { batchMeta?: boolean } = {}) {
  const prepare = (sql: string, args: any[] = []) => {
    const stmt = raw.query(sql);
    return {
      bind(...bound: any[]) {
        return prepare(sql, bound);
      },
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
      __args: args,
      __stmt: stmt,
    };
  };
  return {
    prepare(sql: string) {
      return prepare(sql);
    },
    async batch(statements: any[]) {
      const tx = raw.transaction((items: any[]) =>
        items.map((item) => {
          const r = item.__stmt.run(...item.__args) as any;
          return opts.batchMeta === false
            ? {}
            : { success: true, meta: { changes: r?.changes ?? 0 } };
        })
      );
      return tx(statements);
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
  subscriptionPeriodEnd({ id: "sub_cancel_at_only", cancel_at: 1795000000 }) === 0,
  "bare cancel_at is not used as period end unless cancel_at_period_end is set"
);
assert(
  subscriptionPeriodEnd({
    id: "sub_cancel_at_period_end",
    cancel_at: 1795000000,
    cancel_at_period_end: true,
  }) === 1795000000,
  "falls back to cancel_at when cancel_at_period_end is true and item/root period end are absent"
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
assert(
  webhookSrc.includes('s.payment_status === "no_payment_required"'),
  "webhook treats no_payment_required as paid for fully discounted checkouts"
);
const asyncFailedIndex = webhookSrc.indexOf('event.type === "checkout.session.async_payment_failed"');
const asyncFailedBlock = asyncFailedIndex >= 0 ? webhookSrc.slice(asyncFailedIndex, asyncFailedIndex + 900) : "";
assert(
  asyncFailedIndex >= 0 &&
    !asyncFailedBlock.includes("expireOrderBySession") &&
    asyncFailedBlock.includes("markOrderPaymentFailedBySession") &&
    asyncFailedBlock.includes("still payable"),
  "async_payment_failed parks the order as payment_failed without expiring a still-payable checkout"
);
const ordersSrc = read("src/lib/orders.ts");
assert(
  ordersSrc.includes("status IN ('pending', 'payment_failed')") &&
    ordersSrc.includes("markOrderPaymentFailedBySession"),
  "expired checkout sessions close both pending and payment_failed orders"
);
const adminSessionSrc = read("src/lib/admin-session.ts");
assert(
  /revokeAdminSessions[\s\S]*?try \{[\s\S]*?finally \{/.test(adminSessionSrc),
  "revokeAdminSessions wipes bridge sessions even when the cutoff write fails"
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
  orderSrc.includes('window.history.replaceState(window.history.state, "", location.pathname)'),
  "/order strips query string via history.replaceState on complete and preserves router state"
);
assert(
  orderSrc.indexOf("window.history.replaceState") < orderSrc.indexOf("<Tracking"),
  "/order scrubs ?token= BEFORE <Tracking> mounts"
);
assert(
  orderSrc.includes("bbs-order-receipt-query") &&
    orderSrc.includes('nav.type === "reload"') &&
    orderSrc.includes("if (!isReload)") &&
    orderSrc.includes("location.replace(location.pathname + saved)"),
  "/order restores the tokenized receipt URL only on an actual reload, never on fresh navigation"
);
assert(
  orderSrc.includes('order.status === "payment_failed"') &&
    orderSrc.includes("Your payment did not go through") &&
    orderSrc.includes("Check payment status"),
  "/order tells the buyer when an async payment failed and offers a status check"
);
assert(
  orderSrc.includes("{complete && <Tracking traksEvent={purchaseTraksEvent} />}"),
  "/order omits <Tracking> on pending and missing states"
);

const trackingSrc = read("src/components/Tracking.astro");
assert(
  trackingSrc.includes("SENSITIVE_KEYS") &&
    trackingSrc.includes("SENSITIVE_PAIR") &&
    trackingSrc.includes("SENSITIVE_BARE") &&
    trackingSrc.includes("u.origin + u.pathname") &&
    trackingSrc.includes("var safeUrl = location.origin + location.pathname") &&
    trackingSrc.includes("scrub(value || \"Unknown error\")") &&
    trackingSrc.includes("scrub(stack)") &&
    trackingSrc.includes("request: { url: safeUrl }"),
  "Tracking Sentry reporter sends only origin+pathname as URL and scrubs sensitive pairs from message and stack"
);

// ---- 4. Password-reset session revocation ---------------------------------
const authSrc = read("src/lib/auth.ts");
assert(
  authSrc.includes("revokeSessionsOnPasswordReset: true"),
  "Better Auth enables revokeSessionsOnPasswordReset"
);
assert(
  authSrc.includes("onPasswordReset:") &&
    authSrc.includes("revokeAdminSessions((env as any).DB, Date.now())"),
  "Better Auth password reset also revokes house admin sessions for admin emails"
);

const resetSrc = read("src/pages/api/admin-auth/reset.ts");
assert(
  resetSrc.includes("commitAdminPasswordReset(e.DB, hash, savedValue, now)") &&
    resetSrc.includes("catch (err)") &&
    resetSrc.includes("err instanceof Error ? err.message : String(err)") &&
    resetSrc.includes("Your current password is unchanged") &&
    resetSrc.includes("{ status: 500 }") &&
    resetSrc.includes("if (!applied)") &&
    resetSrc.includes("Reset link is invalid or already used.") &&
    resetSrc.includes("err instanceof AdminResetUnconfirmedError") &&
    resetSrc.includes("could not confirm it") &&
    resetSrc.indexOf("commitAdminPasswordReset(e.DB, hash, savedValue, now)") <
      resetSrc.indexOf("return Response.json({ ok: true })"),
  "admin password reset commits atomically against the saved token, catches failure clearly and only reports ok after commit"
);
const middlewareSrc = read("src/middleware.ts");
assert(
  middlewareSrc.includes("readAdminSessionRevokedAt") &&
    middlewareSrc.includes("verifyAdminSession"),
  "middleware checks admin session revocation timestamp"
);
assert(
  middlewareSrc.includes("await verifyAdminSession(sessionCookie, secret)") &&
    middlewareSrc.includes("cutoff === null ? null"),
  "middleware verifies cookie signature before D1 and fails closed on revocation lookup errors"
);
assert(
  middlewareSrc.includes("isBridgeAdminSessionFresh(s.session?.createdAt, cutoff)"),
  "middleware rejects Better Auth bridge admin sessions minted before the last password reset"
);
const adminLoginSrc = read("src/pages/api/admin-auth/login.ts");
const googleCbSrc = read("src/pages/api/auth/callback/google.ts");
assert(
  adminLoginSrc.includes("createAdminSession(") && googleCbSrc.includes("createAdminSession("),
  "admin login and Google owner callback mint sessions with iat via createAdminSession"
);
const authLandSrc = read("src/pages/auth/land.astro");
assert(
  authLandSrc.includes("readAdminSessionRevokedAt(e.DB)") &&
    authLandSrc.includes("isBridgeAdminSessionFresh(session.session?.createdAt, cutoff)"),
  "/auth/land refuses to exchange a pre-reset cached Better Auth session for a fresh house cookie"
);
assert(
  adminLoginSrc.includes("adminSessionCookie(session)") &&
    googleCbSrc.includes("adminSessionCookie(session)") &&
    authLandSrc.includes("adminSessionCookie(cookie)") &&
    !adminLoginSrc.includes("SameSite=Lax") &&
    !googleCbSrc.includes("SameSite=Lax") &&
    !authLandSrc.includes("SameSite=Lax"),
  "admin login, Google owner callback and /auth/land share the adminSessionCookie helper"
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
const revokedAt = storedRevokedAt ?? 0;
const brokenDb = {
  prepare() {
    throw new Error("D1 unavailable");
  },
} as any;
assert(
  (await readAdminSessionRevokedAt(brokenDb)) === null &&
    (await readAdminSessionRevokedAt(null)) === null,
  "revocation lookup returns null on missing database or database failure so middleware can fail closed"
);
adminRaw.query("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('admin_session_revoked_at', 'not-a-number', 1)").run();
assert(
  (await readAdminSessionRevokedAt(adminDb)) === null,
  "revocation lookup fails closed on a corrupted non-numeric cutoff"
);
const missingTableDb = {
  prepare() {
    return {
      bind() { return this; },
      async first() { throw new Error("no such table: settings"); },
    };
  },
} as any;
assert(
  (await readAdminSessionRevokedAt(missingTableDb)) === 0,
  "revocation lookup treats a missing settings table as never revoked for bootstrap setups"
);
adminRaw.query("UPDATE settings SET value = ? WHERE key = 'admin_session_revoked_at'").run(String(resetAt));
assert(
  isBridgeAdminSessionFresh(new Date(resetAt - 1).toISOString(), resetAt) === false &&
    isBridgeAdminSessionFresh(new Date(resetAt).toISOString(), resetAt) === true &&
    isBridgeAdminSessionFresh(new Date(resetAt + 1).toISOString(), null) === false &&
    isBridgeAdminSessionFresh(0, resetAt) === false,
  "bridge admin sessions are only fresh at or after the reset cutoff and never when the cutoff lookup fails"
);
assert(
  (await verifyAdminSession(preResetCookie, SECRET, revokedAt, resetAt + 1000)) === null,
  "pre-reset admin cookie is rejected after password reset"
);
assert(
  (await verifyAdminSession(legacyCookie, SECRET, revokedAt, resetAt + 1000)) === null,
  "legacy admin cookie without iat is rejected after password reset"
);
const postResetCookie = await createAdminSession("cg@rocktownlabs.com", SECRET, resetAt + 100);
assert(
  (await verifyAdminSession(postResetCookie, SECRET, revokedAt, resetAt + 1000)) === "cg@rocktownlabs.com",
  "post-reset admin cookie is accepted"
);
const remainingSessions = adminRaw.query('SELECT id FROM "session"').all() as any[];
assert(
  remainingSessions.length === 1 && remainingSessions[0].id === "s_cust_1",
  "revokeAdminSessions clears admin Better Auth sessions without touching customer sessions"
);

// Password reset settings writes must commit or roll back together.
const resetRaw = new Database(":memory:");
resetRaw.exec(`
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
INSERT INTO settings (key, value, updated_at) VALUES
  ('admin_password_hash', 'old-hash', 1),
  ('admin_reset_token', 'tok_reset:9999999999999', 1);
`);
const resetDb = makeDb(resetRaw);
const resetTs = 1_760_000_000_000;
resetRaw.exec(`
CREATE TRIGGER fail_admin_revocation BEFORE INSERT ON settings
WHEN NEW.key = 'admin_session_revoked_at'
BEGIN
  SELECT RAISE(ABORT, 'revocation write failed');
END;
`);
const resetTokenValue = "tok_reset:9999999999999";
let resetFailed = false;
try {
  await commitAdminPasswordReset(resetDb, "new-hash", resetTokenValue, resetTs);
} catch {
  resetFailed = true;
}
const afterFailure = resetRaw.query("SELECT key, value FROM settings ORDER BY key").all() as any[];
assert(
  resetFailed &&
    afterFailure.find((r) => r.key === "admin_password_hash")?.value === "old-hash" &&
    afterFailure.find((r) => r.key === "admin_reset_token")?.value === resetTokenValue &&
    !afterFailure.some((r) => r.key === "admin_session_revoked_at"),
  "reset transaction failure leaves the old password, reset token and sessions untouched"
);
resetRaw.exec("DROP TRIGGER fail_admin_revocation;");

// A wrong/stale token must match nothing and leave the row set untouched.
const wrongTokenApplied = await commitAdminPasswordReset(
  resetDb,
  "wrong-token-hash",
  "tok_other:9999999999999",
  resetTs
);
const afterWrongToken = resetRaw.query("SELECT key, value FROM settings ORDER BY key").all() as any[];
assert(
  wrongTokenApplied === false &&
    afterWrongToken.find((r) => r.key === "admin_password_hash")?.value === "old-hash" &&
    afterWrongToken.find((r) => r.key === "admin_reset_token")?.value === resetTokenValue &&
    !afterWrongToken.some((r) => r.key === "admin_session_revoked_at"),
  "reset commit with a token that no longer matches writes nothing"
);

const firstApplied = await commitAdminPasswordReset(resetDb, "new-hash", resetTokenValue, resetTs);
const afterSuccess = resetRaw.query("SELECT key, value FROM settings ORDER BY key").all() as any[];
assert(
  firstApplied === true &&
    afterSuccess.find((r) => r.key === "admin_password_hash")?.value === "new-hash" &&
    !afterSuccess.some((r) => r.key === "admin_reset_token") &&
    afterSuccess.find((r) => r.key === "admin_session_revoked_at")?.value === String(resetTs),
  "reset transaction commits the new password, token removal and revocation cutoff together"
);

// Replaying the same link after it was spent must not overwrite the password.
const replayApplied = await commitAdminPasswordReset(
  resetDb,
  "attacker-hash",
  resetTokenValue,
  resetTs + 1000
);
const afterReplay = resetRaw.query("SELECT key, value FROM settings ORDER BY key").all() as any[];
assert(
  replayApplied === false &&
    afterReplay.find((r) => r.key === "admin_password_hash")?.value === "new-hash" &&
    afterReplay.find((r) => r.key === "admin_session_revoked_at")?.value === String(resetTs) &&
    !afterReplay.some((r) => r.key === "admin_reset_token"),
  "replayed reset link cannot overwrite the password or bump the revocation cutoff"
);

// Adapters that omit meta.changes verify the stored hash instead of falsely
// reporting a committed reset as unused.
const noMetaRaw = new Database(":memory:");
noMetaRaw.exec(`
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
INSERT INTO settings (key, value, updated_at) VALUES
  ('admin_password_hash', 'old-hash', 1),
  ('admin_reset_token', 'tok_nometa:9999999999999', 1);
`);
const noMetaDb = makeDb(noMetaRaw, { batchMeta: false });
const noMetaFirst = await commitAdminPasswordReset(
  noMetaDb,
  "nomethash",
  "tok_nometa:9999999999999",
  resetTs
);
const noMetaFirstRow = noMetaRaw.query("SELECT value FROM settings WHERE key = 'admin_password_hash'").get() as any;
const noMetaReplay = await commitAdminPasswordReset(
  noMetaDb,
  "nomethash-replay",
  "tok_nometa:9999999999999",
  resetTs + 1000
);
const noMetaReplayRow = noMetaRaw.query("SELECT value FROM settings WHERE key = 'admin_password_hash'").get() as any;
assert(
  noMetaFirst === true &&
    noMetaFirstRow?.value === "nomethash" &&
    noMetaReplay === false &&
    noMetaReplayRow?.value === "nomethash",
  "reset commit falls back to the stored hash when batch metadata omits changes"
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
