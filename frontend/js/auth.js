/**
 * Login state, backed by Supabase Auth.
 *
 * The browser talks to Supabase directly to sign up, log in and refresh
 * tokens. supabase-js keeps the session (a short-lived access token plus a
 * refresh token) in localStorage and renews the access token before it
 * expires. The API client attaches the access token to every backend call.
 *
 * supabase-js is loaded as a classic script (vendor/supabase/supabase.js),
 * which defines the global `supabase`.
 */
import { config } from "./config.js";

const LOGIN_PAGE = "login.html";

let client = null;
let leaving = false;
let signingOut = false;

export const isConfigured = () => Boolean(config.supabaseUrl && config.supabaseKey && window.supabase);

/**
 * @param {{detectSessionInUrl?: boolean}} [opts]
 *   Only the login page reads tokens from the URL (email confirmation and
 *   password-reset links). The app page uses the URL hash for its own routes.
 */
export function getClient({ detectSessionInUrl = false } = {}) {
    if (client) return client;
    if (!isConfigured()) return null;
    client = window.supabase.createClient(config.supabaseUrl, config.supabaseKey, {
        auth: {
            persistSession: true,
            autoRefreshToken: true,
            detectSessionInUrl,
            storageKey: "vrl.auth",
        },
    });
    return client;
}

/** URL of a page next to the current one, e.g. pageUrl("login.html"). */
export function pageUrl(page, params) {
    const url = new URL(page, window.location.href);
    url.hash = "";
    url.search = params ? new URLSearchParams(params).toString() : "";
    return url.href;
}

/** Sends the browser to the login page, remembering where to come back to. */
export function redirectToLogin(reason) {
    if (leaving) return;
    leaving = true;
    const params = {};
    const back = window.location.hash;
    if (back && back.startsWith("#/")) params.next = back;
    if (reason) params.reason = reason;
    window.location.replace(pageUrl(LOGIN_PAGE, Object.keys(params).length ? params : undefined));
}

/** The current session, or null. */
export async function getSession() {
    const sb = getClient();
    if (!sb) return null;
    const { data } = await sb.auth.getSession();
    return data.session ?? null;
}

/** The current access token (refreshed by supabase-js when needed), or null. */
export async function getAccessToken() {
    return (await getSession())?.access_token ?? null;
}

/** Forces a token refresh. Returns the new access token, or null if the session is gone. */
export async function refreshAccessToken() {
    const sb = getClient();
    if (!sb) return null;
    const { data, error } = await sb.auth.refreshSession();
    if (error) return null;
    return data.session?.access_token ?? null;
}

/**
 * Resolves with the logged-in user, or redirects to the login page (and never
 * resolves).
 */
export async function requireUser() {
    const session = await getSession();
    if (!session) {
        redirectToLogin();
        return new Promise(() => {});
    }
    // Leave the app as soon as the session ends (logout in another tab,
    // refresh token revoked).
    getClient().auth.onAuthStateChange((event, next) => {
        if (signingOut) return;
        if (event === "SIGNED_OUT" || !next) redirectToLogin();
    });
    return session.user;
}

export async function signOut() {
    const sb = getClient();
    // signOut also fires SIGNED_OUT; send the user away once, with the
    // "logged out" message, instead of from the listener too.
    signingOut = true;
    try {
        await sb?.auth.signOut();
    } finally {
        leaving = false;
        redirectToLogin("signed-out");
    }
}
