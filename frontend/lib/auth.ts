/**
 * Login, backed by Supabase Auth. The browser talks to Supabase directly;
 * passwords never reach our servers. supabase-js keeps the session in
 * localStorage and renews the short-lived access token, which the API client
 * sends with every request.
 */
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import { getConfig } from "./config";

let client: SupabaseClient | null = null;
let leaving = false;
let signingOut = false;

export function supabase(): SupabaseClient | null {
  const { supabaseUrl, supabaseKey } = getConfig();
  if (!supabaseUrl || !supabaseKey) return null;
  client ??= createClient(supabaseUrl, supabaseKey, {
    // Same key as before the Next.js version, so people stay logged in.
    auth: { storageKey: "vrl.auth", detectSessionInUrl: true },
  });
  return client;
}

export const LOCAL_USER = { id: "local", email: "Local user" } as User;

/** Only paths inside this app, so ?next= can't send people elsewhere. */
export const safeNext = (next: string | null) => (next && /^\/c\/[\w\-/%.]*$/.test(next) ? next : "/");

export function goToLogin(reason?: "expired" | "signed-out") {
  if (leaving) return;
  leaving = true;
  const params = new URLSearchParams();
  if (window.location.pathname.startsWith("/c/") && reason !== "signed-out") params.set("next", window.location.pathname);
  if (reason) params.set("reason", reason);
  window.location.replace(`/login${params.size ? `?${params}` : ""}`);
}

export async function accessToken() {
  return (await supabase()?.auth.getSession())?.data.session?.access_token ?? null;
}
export async function refreshToken() {
  return (await supabase()?.auth.refreshSession())?.data.session?.access_token ?? null;
}

/** The logged-in user, or null after sending the browser to the login page. */
export async function requireUser(): Promise<User | null> {
  if (getConfig().authDisabled) return LOCAL_USER;
  const sb = supabase();
  const session = (await sb?.auth.getSession())?.data.session;
  if (!sb || !session) {
    goToLogin();
    return null;
  }
  // Logged out in another tab, or the refresh token was revoked.
  sb.auth.onAuthStateChange((event) => {
    if (event === "SIGNED_OUT" && !signingOut) goToLogin();
  });
  return session.user;
}

export async function signOut() {
  signingOut = true;
  try {
    await supabase()?.auth.signOut();
  } finally {
    goToLogin("signed-out");
  }
}

export function authMessage(error: { message?: string; code?: string }) {
  const msg = (error.message ?? "").toLowerCase();
  const is = (code: string, text?: string) => error.code === code || (text ? msg.includes(text) : false);
  if (is("invalid_credentials", "invalid login credentials")) return "That email and password don’t match.";
  if (is("email_not_confirmed", "email not confirmed")) return "Confirm your email first. Check your inbox for the link.";
  if (is("user_already_exists", "already registered")) return "An account with this email already exists. Try logging in.";
  if (is("email_exists", "already been registered"))
    return "An account with this email already exists. You can log in to it, but your guest work stays in the guest account.";
  if (is("over_email_send_rate_limit", "rate limit") || is("over_request_rate_limit")) return "Too many attempts. Wait a minute and try again.";
  if (is("same_password")) return "Choose a password different from your current one.";
  if (is("anonymous_provider_disabled", "anonymous sign-ins are disabled")) return "Guest access is turned off. Create an account instead.";
  if (msg.includes("failed to fetch") || msg.includes("network")) return "Can’t reach the login service. Check your connection.";
  return error.message || "Something went wrong. Try again.";
}
