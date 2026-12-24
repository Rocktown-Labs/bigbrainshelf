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

// Returns null when the lookup itself fails, so callers can fail closed
// instead of treating a database error as "never revoked".
export async function readAdminSessionRevokedAt(db: DBLike | null | undefined): Promise<number | null> {
  if (!db) return null;
  try {
    const row = (await db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind(ADMIN_SESSION_REVOKED_KEY)
      .first()) as { value?: string | number } | null;
    const ts = Number(row?.value || 0);
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  } catch (err: any) {
    console.error("admin-session: revocation lookup failed:", err?.message || err);
    return null;
  }
}

export async function revokeAdminSessions(
  db: DBLike,
  revokedAtMs: number = Date.now()
): Promise<number> {
  await db
    .prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    )
    .bind(ADMIN_SESSION_REVOKED_KEY, String(revokedAtMs), revokedAtMs)
    .run();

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

  return revokedAtMs;
}
