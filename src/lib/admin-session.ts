// Signed house admin session cookie helper (no cloudflare:workers import so
// it can run directly under Bun tests as well as the Worker runtime).
//
// Format: base64(JSON({ email, iat, exp })).base64(HMAC-SHA256)
//   iat  millisecond epoch when the session was minted
//   exp  second epoch when the session expires (7 days)
//
// Revocation: resetting the admin password writes the current millisecond
// epoch to settings['admin_session_revoked_at'] and clears Better Auth
// sessions for admin accounts. Any house cookie minted before that epoch
// (or legacy cookies without iat) is rejected immediately.
import { ADMIN_EMAILS, isAdminEmail } from "./admins";
import type { DBLike } from "./orders";

export const ADMIN_SESSION_MAX_AGE = 7 * 24 * 3600;
export const ADMIN_SESSION_REVOKED_KEY = "admin_session_revoked_at";

export function adminSessionCookie(session: string): string {
  return `admin_session=${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${ADMIN_SESSION_MAX_AGE}`;
}

export function clearAdminSessionCookie(): string {
  return "admin_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
}

async function sign(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function createAdminSession(
  email: string,
  secret: string,
  nowMs: number = Date.now()
): Promise<string> {
  const payload = btoa(
    JSON.stringify({
      email: email.toLowerCase(),
      iat: nowMs,
      exp: Math.floor(nowMs / 1000) + ADMIN_SESSION_MAX_AGE,
    })
  );
  const sig = await sign(payload, secret);
  return `${payload}.${sig}`;
}

export async function verifyAdminSession(
  cookie: string | null,
  secret: string,
  revokedAtMs: number = 0,
  nowMs: number = Date.now()
): Promise<string | null> {
  if (!cookie || !secret) return null;
  try {
    const [payloadB64, sigB64] = cookie.split(".");
    if (!payloadB64 || !sigB64) return null;
    const expected = await sign(payloadB64, secret);
    if (!timingSafeEqualString(expected, sigB64)) return null;
    const payload = JSON.parse(atob(payloadB64));
    if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) < nowMs / 1000) return null;
    if (!isAdminEmail(payload.email)) return null;
    if (revokedAtMs > 0) {
      const iat = Number(payload.iat || 0);
      if (!Number.isFinite(iat) || iat < revokedAtMs) return null;
    }
    return String(payload.email);
  } catch {
    return null;
  }
}

// Returns null when the lookup fails or the stored cutoff is corrupted, so
// callers can fail closed instead of treating bad data as "never revoked".
// Only an absent or blank row means no revocation has ever been recorded.
export async function readAdminSessionRevokedAt(db: DBLike | null | undefined): Promise<number | null> {
  if (!db) return null;
  try {
    const row = (await db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind(ADMIN_SESSION_REVOKED_KEY)
      .first()) as { value?: string | number } | null;
    const raw = row?.value;
    if (raw === null || raw === undefined || String(raw).trim() === "") return 0;
    const ts = Number(raw);
    return Number.isFinite(ts) && ts >= 0 ? ts : null;
  } catch (err: any) {
    const message = String(err?.message || err);
    // Minimal/bootstrap setups may not have the settings table yet; that
    // means no revocation was ever recorded, not a lookup failure.
    if (/no such table/i.test(message)) return 0;
    console.error("admin-session: revocation lookup failed:", message);
    return null;
  }
}

// A Better Auth bridge session may be accepted only when the revocation
// lookup succeeded (not null) and the session was created at or after the
// last admin password reset. Shared by middleware and /auth/land so a
// stale cached session cannot mint a fresh house cookie.
export function isBridgeAdminSessionFresh(
  createdAt: unknown,
  revokedAtMs: number | null
): boolean {
  if (revokedAtMs === null || !Number.isFinite(revokedAtMs)) return false;
  const created = new Date(createdAt as string | number | Date).getTime();
  return Number.isFinite(created) && created >= revokedAtMs;
}

type DBStatementLike = ReturnType<DBLike["prepare"]>;
type DBBoundStatementLike = ReturnType<DBStatementLike["bind"]>;
export type DBBatchLike = DBLike & {
  batch(statements: DBBoundStatementLike[]): Promise<Array<{ meta?: { changes?: number } }>>;
};

const ADMIN_PASSWORD_HASH_KEY = "admin_password_hash";
export const ADMIN_RESET_TOKEN_KEY = "admin_reset_token";

const SETTINGS_INSERT_PREFIX = "INSERT INTO settings (key, value, updated_at) ";
const SETTINGS_UPSERT_CONFLICT =
  "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at";
const SETTINGS_UPSERT_SQL =
  `${SETTINGS_INSERT_PREFIX}VALUES (?, ?, ?) ${SETTINGS_UPSERT_CONFLICT}`;

// Thrown only after the reset batch has committed when the fallback
// confirmation read fails; lets the route avoid claiming the password is
// unchanged or that the link is still usable.
export class AdminResetUnconfirmedError extends Error {}

function settingsUpsertStatement(
  db: DBLike,
  key: string,
  value: string,
  updatedAt: number
) {
  return db.prepare(SETTINGS_UPSERT_SQL).bind(key, value, updatedAt);
}

function adminSessionRevocationStatement(db: DBLike, revokedAtMs: number) {
  return settingsUpsertStatement(
    db,
    ADMIN_SESSION_REVOKED_KEY,
    String(revokedAtMs),
    revokedAtMs
  );
}

async function clearAdminBridgeSessions(db: DBLike): Promise<void> {
  // Also revoke Better Auth bridge sessions belonging to admin accounts so
  // stolen bridge cookies cannot bypass the password reset.
  try {
    const placeholders = ADMIN_EMAILS.map(() => "?").join(",");
    const emailClause = placeholders ? ` OR lower(email) IN (${placeholders})` : "";
    await db
      .prepare(
        `DELETE FROM "session" WHERE userId IN (SELECT id FROM "user" WHERE role = 'admin'${emailClause})`
      )
      .bind(...ADMIN_EMAILS.map((e) => e.toLowerCase()))
      .run();
  } catch (err: any) {
    // Better Auth tables may not exist in minimal setups; house revocation
    // still stands. Log every other failure so a missed wipe stays visible.
    const message = String(err?.message || err);
    if (!/no such table/i.test(message)) {
      console.error("admin-session: Better Auth admin session cleanup failed:", message);
    }
  }
}

export async function revokeAdminSessions(
  db: DBLike,
  revokedAtMs: number = Date.now()
): Promise<number> {
  try {
    await adminSessionRevocationStatement(db, revokedAtMs).run();
  } finally {
    // Wipe bridge sessions even when the cutoff write fails, so one broken
    // store cannot leave stolen Better Auth cookies valid past the reset.
    await clearAdminBridgeSessions(db);
  }
  return revokedAtMs;
}

// Commit the password change, one-time token removal and session-revocation
// cutoff in one D1 batch, which runs as a single SQLite transaction. Every
// write is conditional on the exact reset-token value validated by the caller,
// so a concurrent or replayed submission with the same link matches nothing,
// returns false, and cannot overwrite the password the first request set. If
// any write fails, the old password and reset link stay in place so the admin
// can retry. Bridge-session cleanup is best-effort after the commit; the cutoff
// already makes middleware reject pre-reset house cookies and bridge sessions.
export async function commitAdminPasswordReset(
  db: DBBatchLike,
  passwordHash: string,
  expectedResetTokenValue: string,
  resetAtMs: number = Date.now()
): Promise<boolean> {
  // The stored value is "<token>:<expiryEpochMs>", so the guard binds the whole
  // settings value the route validated, not just the bare token.
  const tokenGuardUpsert =
    SETTINGS_INSERT_PREFIX +
    "SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM settings WHERE key = ? AND value = ?) " +
    SETTINGS_UPSERT_CONFLICT;
  const batch = [
    db
      .prepare(tokenGuardUpsert)
      .bind(
        ADMIN_PASSWORD_HASH_KEY,
        passwordHash,
        resetAtMs,
        ADMIN_RESET_TOKEN_KEY,
        expectedResetTokenValue
      ),
    db
      .prepare(tokenGuardUpsert)
      .bind(
        ADMIN_SESSION_REVOKED_KEY,
        String(resetAtMs),
        resetAtMs,
        ADMIN_RESET_TOKEN_KEY,
        expectedResetTokenValue
      ),
    db
      .prepare("DELETE FROM settings WHERE key = ? AND value = ?")
      .bind(ADMIN_RESET_TOKEN_KEY, expectedResetTokenValue),
  ];
  // Key success to the password-hash write, not the token delete: every
  // statement carries the same token guard, and the hash write is the outcome
  // the admin actually cares about.
  const PASSWORD_RESULT_INDEX = 0;
  const results = await db.batch(batch);
  const passwordChanges = results?.[PASSWORD_RESULT_INDEX]?.meta?.changes;
  let applied: boolean;
  if (typeof passwordChanges === "number") {
    applied = passwordChanges > 0;
  } else {
    // Some batch adapters omit meta.changes. A PBKDF2 hash carries a fresh
    // random salt, so the stored hash equals ours only if our write won.
    let stored: { value?: string } | null;
    try {
      stored = (await db
        .prepare("SELECT value FROM settings WHERE key = ?")
        .bind(ADMIN_PASSWORD_HASH_KEY)
        .first()) as { value?: string } | null;
    } catch (err) {
      console.error(
        "admin-session: reset commit verification failed:",
        err instanceof Error ? err.message : String(err)
      );
      // The batch may already have committed; wipe bridge sessions before
      // reporting the unconfirmed result so a verification failure cannot
      // leave Better Auth admin sessions alive past the reset.
      await clearAdminBridgeSessions(db);
      throw new AdminResetUnconfirmedError(
        "admin password reset committed but could not be verified"
      );
    }
    applied = stored?.value === passwordHash;
  }
  if (applied) await clearAdminBridgeSessions(db);
  return applied;
}
