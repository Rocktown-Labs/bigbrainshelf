import { env } from "cloudflare:workers";
import type { APIRoute } from "astro";
import { hashPassword } from "../../../lib/adminpass";
import {
  ADMIN_RESET_TOKEN_KEY,
  AdminResetUnconfirmedError,
  commitAdminPasswordReset,
} from "../../../lib/admin-session";

const RESET_UNCONFIRMED_MESSAGE =
  "Your password reset may have completed, but we could not confirm it. Try signing in with your new password before requesting a new link.";

type SettingsRow = { value?: string | number | null };

async function readSetting(db: any, key: string): Promise<string | null> {
  const row = (await db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .bind(key)
    .first()) as SettingsRow | null;
  return row?.value !== null && row?.value !== undefined ? String(row.value) : null;
}

// One-time admin password reset. The token lives in the settings table as
// 'admin_reset_token' with value '<token>:<expiryEpochMs>'. A successful
// reset stores 'admin_password_hash' and deletes the token.
export const POST: APIRoute = async ({ request }) => {
  const e = env as any;
  const { token, password } = await request.json().catch(() => ({}));

  if (!token || !password || typeof password !== "string" || password.length < 8) {
    return Response.json(
      { error: "Password must be at least 8 characters." },
      { status: 400 }
    );
  }

  let savedValue: string | null;
  try {
    savedValue = await readSetting(e.DB, ADMIN_RESET_TOKEN_KEY);
  } catch (err) {
    console.error(
      "admin-auth/reset: token lookup failed:",
      err instanceof Error ? err.message : String(err)
    );
    return Response.json(
      {
        error:
          "We could not reset the password. Your current password is unchanged, so you can try the same link again.",
      },
      { status: 500 }
    );
  }
  if (!savedValue) {
    return Response.json({ error: "Reset link is invalid or already used." }, { status: 400 });
  }
  const [savedToken, expiryStr] = savedValue.split(":");
  if (token !== savedToken || Date.now() > Number(expiryStr || 0)) {
    return Response.json({ error: "Reset link is invalid or expired." }, { status: 400 });
  }

  const hash = await hashPassword(password);
  const now = Date.now();
  let applied: boolean;
  try {
    applied = await commitAdminPasswordReset(e.DB, hash, savedValue, now);
  } catch (err) {
    console.error(
      "admin-auth/reset: password reset failed:",
      err instanceof Error ? err.message : String(err)
    );
    if (err instanceof AdminResetUnconfirmedError) {
      return Response.json({ error: RESET_UNCONFIRMED_MESSAGE }, { status: 500 });
    }
    // A transport error on the D1 boundary can surface after the batch
    // committed. Confirm whether the one-time token is still present before
    // telling the admin their password is unchanged and the link is reusable.
    let unchanged = false;
    try {
      unchanged = (await readSetting(e.DB, ADMIN_RESET_TOKEN_KEY)) === savedValue;
    } catch (checkErr) {
      console.error(
        "admin-auth/reset: state check after failure failed:",
        checkErr instanceof Error ? checkErr.message : String(checkErr)
      );
    }
    if (unchanged) {
      return Response.json(
        {
          error:
            "We could not reset the password. Your current password is unchanged, so you can try the same link again.",
        },
        { status: 500 }
      );
    }
    return Response.json({ error: RESET_UNCONFIRMED_MESSAGE }, { status: 500 });
  }

  if (!applied) {
    // Another request spent the link between our read and the transaction.
    console.error("admin-auth/reset: reset link was already spent or changed concurrently");
    return Response.json({ error: "Reset link is invalid or already used." }, { status: 400 });
  }

  return Response.json({ ok: true });
};
