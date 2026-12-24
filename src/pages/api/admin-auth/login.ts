import { env } from "cloudflare:workers";
import type { APIRoute } from "astro";
import { verifyPassword } from "../../../lib/adminpass";
import { isAdminEmail } from "../../../lib/admins";
import { createAdminSession, adminSessionCookie } from "../../../lib/admin-session";
import { createBridgeSessionCookie } from "../../../lib/auth";

export const POST: APIRoute = async ({ request }) => {
  const e = env as any;
  const { email, password } = await request.json().catch(() => ({}));

  if (!isAdminEmail(email) || !password) {
    return Response.json({ error: "Invalid credentials" }, { status: 401 });
  }

  // Preferred: password hash in D1 settings (set via the reset flow).
  let ok = false;
  try {
    const row: any = await e.DB.prepare(
      "SELECT value FROM settings WHERE key = 'admin_password_hash'"
    ).first();
    if (row?.value) ok = await verifyPassword(password, row.value);
  } catch { /* settings row absent: fall through to bootstrap secret */ }

  // Bootstrap fallback: the ADMIN_PASSWORD worker secret.
  if (!ok) {
    const expected = e?.ADMIN_PASSWORD || "";
    ok = !!expected && password === expected;
  }

  if (!ok) {
    return Response.json({ error: "Invalid credentials" }, { status: 401 });
  }

  try {
    const session = await createAdminSession(email.toLowerCase(), e.BETTER_AUTH_SECRET);
    const headers = new Headers({ "Content-Type": "application/json" });
    headers.append("Set-Cookie", adminSessionCookie(session));
    // Route 2 (2026-10-31): owner sign-ins also carry a better-auth
    // session so the admin plugin endpoints work from /admin.
    const bridge = await createBridgeSessionCookie(email, request);
    if (bridge) headers.append("Set-Cookie", bridge);
    return new Response(JSON.stringify({ ok: true }), { headers });
  } catch (err) {
    console.error(
      "admin-auth/login: session mint failed:",
      err instanceof Error ? err.message : String(err)
    );
    return Response.json(
      { error: "Could not start your session. Please try again." },
      { status: 500 }
    );
  }
};
