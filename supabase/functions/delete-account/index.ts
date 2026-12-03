// delete-account — permanently delete the calling user's account.
//
// Deleting auth.users cascades to public.users; migration 0035 changed the
// edits / reports / cafe_recommendations FKs to ON DELETE SET NULL so the
// cascade no longer fails for users who have contributed.
//
// Errors are logged server-side only; the client gets a generic code.

import { createClient } from "npm:@supabase/supabase-js@2";
import { jsonResponse, preflightResponse } from "../_shared/cors.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

function bearerToken(req: Request): string | null {
  const h = req.headers.get("Authorization") ?? "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return preflightResponse(req);
  if (req.method !== "POST") return jsonResponse(req, { error: "method_not_allowed" }, 405);

  try {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      console.error("delete-account: missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY");
      return jsonResponse(req, { error: "account_deletion_failed" }, 500);
    }

    const token = bearerToken(req);
    if (!token) return jsonResponse(req, { error: "unauthenticated" }, 401);

    const { data: { user }, error: authErr } = await admin.auth.getUser(token);
    if (authErr || !user) return jsonResponse(req, { error: "unauthenticated" }, 401);

    const { error: delErr } = await admin.auth.admin.deleteUser(user.id);
    if (delErr) {
      console.error("delete-account: deleteUser failed", { user_id: user.id, error: delErr });
      return jsonResponse(req, { error: "account_deletion_failed" }, 500);
    }

    return jsonResponse(req, { ok: true });
  } catch (e) {
    console.error("delete-account: unexpected error", e);
    return jsonResponse(req, { error: "account_deletion_failed" }, 500);
  }
});
