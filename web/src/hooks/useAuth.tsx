import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { User } from "@supabase/supabase-js";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { supabase, hasSupabaseConfig } from "@/lib/supabase";

export interface AuthState {
  user: User | null;
  loading: boolean;
}

interface AuthContextValue extends AuthState {
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
}

const ensuredUsers = new Set<string>();

async function ensureUserProfile(user: User) {
  if (ensuredUsers.has(user.id)) return;
  ensuredUsers.add(user.id);

  try {
    const { data, error } = await supabase
      .from("users")
      .select("id")
      .eq("id", user.id)
      .maybeSingle();

    if (error) {
      console.error("Failed to check user profile in public.users:", error);
      ensuredUsers.delete(user.id);
      return;
    }

    if (!data) {
      // 只用 OAuth 提供的顯示名稱;不再 fallback 到 email 前綴(會把 email 帳號名
      // 公開成 display_name)。沒有就存 null,UI 端自行顯示預設文字。
      const displayName =
        (user.user_metadata?.full_name as string | undefined) ||
        (user.user_metadata?.name as string | undefined) ||
        null;
      const avatarUrl =
        user.user_metadata?.avatar_url ||
        user.user_metadata?.picture ||
        null;

      const { error: insertError } = await supabase
        .from("users")
        .insert({
          id: user.id,
          display_name: displayName,
          avatar_url: avatarUrl,
        });

      if (insertError) {
        console.error("Failed to insert missing user profile:", insertError);
        ensuredUsers.delete(user.id);
      }
    }
  } catch (err) {
    console.error("Unexpected error ensuring user profile:", err);
    ensuredUsers.delete(user.id);
  }
}

/**
 * Query key prefixes that hold PUBLIC data (cafe corpus / cafe detail). Everything
 * else is user-scoped (pockets, votes, stats, preferences …) and must be dropped when
 * the signed-in user changes so the next account never flashes the previous one's data.
 */
const PUBLIC_QUERY_PREFIXES = new Set(["cafes", "cafe"]);

function clearUserScopedQueries(qc: QueryClient) {
  qc.removeQueries({
    predicate: (q) => !PUBLIC_QUERY_PREFIXES.has(String(q.queryKey[0])),
  });
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * Single app-wide auth subscription. getSession() / onAuthStateChange() /
 * ensureUserProfile() run ONCE here instead of once per useAuth() consumer.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [state, setState] = useState<AuthState>({ user: null, loading: hasSupabaseConfig });
  const currentUserIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!hasSupabaseConfig) return;
    let cancelled = false;

    const apply = (user: User | null) => {
      if (cancelled) return;
      const prevId = currentUserIdRef.current;
      const nextId = user?.id ?? null;
      if (prevId && prevId !== nextId) clearUserScopedQueries(qc);
      currentUserIdRef.current = nextId;
      // 只有 user 真的變了才換 state 物件,避免 TOKEN_REFRESHED 讓所有 consumer 重繪。
      setState((prev) =>
        prev.loading === false && (prev.user?.id ?? null) === nextId
          ? prev
          : { user, loading: false },
      );
      if (user) ensureUserProfile(user);
    };

    supabase.auth.getSession().then(({ data }) => apply(data.session?.user ?? null));
    const { data: listener } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_OUT") clearUserScopedQueries(qc);
      apply(session?.user ?? null);
    });
    return () => {
      cancelled = true;
      listener.subscription.unsubscribe();
    };
  }, [qc]);

  const signInWithGoogle = useCallback(async () => {
    if (!hasSupabaseConfig) return;
    await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: window.location.origin },
    });
  }, []);

  const signOut = useCallback(async () => {
    if (!hasSupabaseConfig) return;
    await supabase.auth.signOut();
    clearUserScopedQueries(qc);
  }, [qc]);

  const value = useMemo<AuthContextValue>(
    () => ({ ...state, signInWithGoogle, signOut }),
    [state, signInWithGoogle, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Supabase Auth hook — Google OAuth only. Must be used under <AuthProvider>. */
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within <AuthProvider>");
  return ctx;
}
