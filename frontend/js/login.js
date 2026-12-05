/**
 * Login page: log in, create an account, continue as guest, turn a guest into
 * a real account, forgot password and set a new password. Talks to Supabase
 * Auth directly; the backend is not involved.
 *
 * Guests are Supabase anonymous users: a real user id (so their data is
 * private to them) with no email. "Create your account" links an email to
 * that same user, so collections and chats carry over.
 */
import { getClient, isConfigured, pageUrl } from "./auth.js";

const MIN_PASSWORD = 8;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const params = new URLSearchParams(window.location.search);
const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
const notice = document.getElementById("auth-notice");

let mode = "login";
let pendingEmail = "";
let isGuest = false;

// ---------------------------------------------------------------- helpers

/** Where to go after logging in: the app, back on the page the user wanted. */
function appUrl() {
    const next = params.get("next") || "";
    return pageUrl("./") + (/^#\/[\w\-/%.]*$/.test(next) ? next : "");
}

function goToApp() {
    window.location.replace(appUrl());
}

function showNotice(text, type = "info") {
    notice.textContent = text;
    notice.dataset.type = type;
    notice.hidden = !text;
}

function setMode(next, { push = false } = {}) {
    // A guest creating an account keeps their data: link an email instead.
    if (next === "register" && isGuest) next = "upgrade";
    if (next === "upgrade" && !isGuest) next = "register";
    mode = next;
    document.querySelectorAll("[data-mode]").forEach((el) => {
        el.hidden = el.dataset.mode !== next;
    });
    document.querySelectorAll("form[data-mode] [data-error]").forEach((el) => (el.hidden = true));
    document.title = {
        login: "Log in",
        register: "Create an account",
        forgot: "Reset your password",
        reset: "Set a new password",
        upgrade: "Create your account",
        "check-email": "Check your email",
    }[next] + " — VirenRAGLab";
    if (push) {
        const url = new URL(window.location.href);
        url.searchParams.set("mode", next);
        url.hash = "";
        window.history.replaceState(null, "", url);
    }
    const form = document.querySelector(`[data-mode="${next}"]`);
    form?.querySelector("input")?.focus();
}

function formError(form, text) {
    const el = form.querySelector("[data-error]");
    el.textContent = text;
    el.hidden = !text;
}

function setBusy(form, busy) {
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = busy;
    btn.setAttribute("aria-busy", String(busy));
    form.querySelectorAll("input").forEach((i) => (i.readOnly = busy));
}

/** Turns Supabase error messages into plain language. */
function friendly(error) {
    const msg = (error?.message || "").toLowerCase();
    const code = error?.code || "";
    if (code === "invalid_credentials" || msg.includes("invalid login credentials")) {
        return "That email and password don't match. Check them and try again.";
    }
    if (code === "email_not_confirmed" || msg.includes("email not confirmed")) {
        return "Please confirm your email first. Check your inbox for the link.";
    }
    if (code === "user_already_exists" || msg.includes("already registered")) {
        return "An account with this email already exists. Try logging in.";
    }
    if (code === "weak_password" || msg.includes("password should")) {
        return error.message;
    }
    if (code === "over_email_send_rate_limit" || code === "over_request_rate_limit" || msg.includes("rate limit")) {
        return "Too many attempts. Please wait a minute and try again.";
    }
    if (code === "same_password") return "Choose a password different from your current one.";
    if (code === "anonymous_provider_disabled" || msg.includes("anonymous sign-ins are disabled")) {
        return "Guest access isn't turned on yet. Please create an account instead.";
    }
    if (code === "email_exists" || msg.includes("already been registered")) {
        return "An account with this email already exists. Log in to it instead (your guest work stays in the guest account).";
    }
    if (msg.includes("failed to fetch") || msg.includes("network")) {
        return "Can't reach the login service. Check your connection and try again.";
    }
    return error?.message || "Something went wrong. Please try again.";
}

function readCredentials(form) {
    const data = new FormData(form);
    return {
        email: String(data.get("email") || "").trim(),
        password: String(data.get("password") || ""),
        confirm: String(data.get("confirm") || ""),
    };
}

function checkPasswords(form, password, confirm) {
    if (password.length < MIN_PASSWORD) {
        formError(form, `Password must be at least ${MIN_PASSWORD} characters.`);
        return false;
    }
    if (password !== confirm) {
        formError(form, "The two passwords don't match.");
        return false;
    }
    return true;
}

function showCheckEmail(text, { canResend = false } = {}) {
    document.getElementById("check-email-text").textContent = text;
    document.getElementById("resend-btn").hidden = !canResend;
    setMode("check-email");
}

// ---------------------------------------------------------------- forms

function wireForms(sb) {
    document.querySelectorAll("[data-mode-link]").forEach((a) =>
        a.addEventListener("click", (e) => {
            e.preventDefault();
            showNotice("");
            setMode(a.dataset.modeLink, { push: true });
        })
    );

    document.getElementById("form-login").addEventListener("submit", async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        const { email, password } = readCredentials(form);
        if (!EMAIL_RE.test(email) || !password) {
            formError(form, "Enter your email and password.");
            return;
        }
        formError(form, "");
        setBusy(form, true);
        const { error } = await sb.auth.signInWithPassword({ email, password });
        setBusy(form, false);
        if (error) {
            formError(form, friendly(error));
            if (error.code === "email_not_confirmed") pendingEmail = email;
            return;
        }
        goToApp();
    });

    document.getElementById("form-register").addEventListener("submit", async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        const { email, password, confirm } = readCredentials(form);
        if (!EMAIL_RE.test(email)) {
            formError(form, "Enter a valid email address.");
            return;
        }
        if (!checkPasswords(form, password, confirm)) return;
        formError(form, "");
        setBusy(form, true);
        const { data, error } = await sb.auth.signUp({
            email,
            password,
            options: { emailRedirectTo: pageUrl("login.html") },
        });
        setBusy(form, false);
        if (error) {
            formError(form, friendly(error));
            return;
        }
        if (data.session) {
            // Email confirmation is turned off in Supabase: logged in already.
            goToApp();
            return;
        }
        pendingEmail = email;
        showCheckEmail(
            `We sent a confirmation link to ${email}. Open it to activate your account, then you'll be logged in.`,
            { canResend: true }
        );
    });

    document.querySelectorAll("[data-guest-btn]").forEach((btn) =>
        btn.addEventListener("click", async () => {
            const form = btn.closest("form");
            formError(form, "");
            btn.disabled = true;
            btn.setAttribute("aria-busy", "true");
            const { error } = await sb.auth.signInAnonymously();
            btn.disabled = false;
            btn.setAttribute("aria-busy", "false");
            if (error) {
                formError(form, friendly(error));
                return;
            }
            goToApp();
        })
    );

    document.getElementById("form-upgrade").addEventListener("submit", async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        const { email } = readCredentials(form);
        if (!EMAIL_RE.test(email)) {
            formError(form, "Enter a valid email address.");
            return;
        }
        formError(form, "");
        setBusy(form, true);
        // Supabase only allows a password once the email is confirmed, so the
        // link brings the user back here to choose one.
        const { error } = await sb.auth.updateUser(
            { email },
            { emailRedirectTo: pageUrl("login.html", { mode: "set-password" }) }
        );
        setBusy(form, false);
        if (error) {
            formError(form, friendly(error));
            return;
        }
        showCheckEmail(
            `We sent a confirmation link to ${email}. Open it to finish creating your account. Until then you can keep using the app as a guest.`
        );
    });

    document.getElementById("form-forgot").addEventListener("submit", async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        const { email } = readCredentials(form);
        if (!EMAIL_RE.test(email)) {
            formError(form, "Enter a valid email address.");
            return;
        }
        formError(form, "");
        setBusy(form, true);
        const { error } = await sb.auth.resetPasswordForEmail(email, {
            redirectTo: pageUrl("login.html", { mode: "reset" }),
        });
        setBusy(form, false);
        if (error) {
            formError(form, friendly(error));
            return;
        }
        // Same message whether or not the account exists, so the form can't
        // be used to find out who has an account.
        showCheckEmail(`If an account exists for ${email}, we sent a link to set a new password.`);
    });

    document.getElementById("form-reset").addEventListener("submit", async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        const { password, confirm } = readCredentials(form);
        if (!checkPasswords(form, password, confirm)) return;
        formError(form, "");
        setBusy(form, true);
        const { error } = await sb.auth.updateUser({ password });
        setBusy(form, false);
        if (error) {
            formError(form, friendly(error));
            return;
        }
        goToApp();
    });

    document.getElementById("resend-btn").addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        if (!pendingEmail) return;
        btn.disabled = true;
        const { error } = await sb.auth.resend({
            type: "signup",
            email: pendingEmail,
            options: { emailRedirectTo: pageUrl("login.html") },
        });
        btn.disabled = false;
        showNotice(error ? friendly(error) : "Sent. Check your inbox (and spam folder).", error ? "error" : "success");
    });
}

// ---------------------------------------------------------------- boot

async function init() {
    if (!isConfigured()) {
        setMode("login");
        showNotice(
            "Login isn't set up yet. Add SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY to config.js.",
            "error"
        );
        document.querySelectorAll("form button[type=submit]").forEach((b) => (b.disabled = true));
        return;
    }

    // Links from Supabase emails come back here with the result in the URL.
    const linkError = hashParams.get("error_description") || params.get("error_description");
    const isRecovery = params.get("mode") === "reset" || hashParams.get("type") === "recovery";
    const isSetPassword = params.get("mode") === "set-password";

    const sb = getClient({ detectSessionInUrl: true });
    wireForms(sb);

    sb.auth.onAuthStateChange((event) => {
        if (event === "PASSWORD_RECOVERY") setMode("reset");
    });

    // Waits until any token in the URL has been read.
    const { data } = await sb.auth.getSession();
    const session = data.session;
    isGuest = Boolean(session?.user?.is_anonymous);

    if (linkError) {
        setMode("login", { push: true });
        showNotice(`${linkError.replace(/\+/g, " ")}. Please try again.`, "error");
        return;
    }

    if (isRecovery) {
        if (session) {
            setMode("reset");
        } else {
            setMode("forgot", { push: true });
            showNotice("That reset link has expired or was already used. Request a new one.", "error");
        }
        return;
    }

    if (isSetPassword) {
        if (session && !isGuest) {
            // A guest just confirmed their email: now they choose a password.
            document.getElementById("reset-title").textContent = "Choose a password";
            document.getElementById("reset-subtitle").textContent =
                "Your email is confirmed. Choose a password so you can log in from any device.";
            setMode("reset");
            document.title = "Choose a password — VirenRAGLab";
        } else {
            setMode(isGuest ? "upgrade" : "login", { push: true });
            showNotice("That link has expired or was already used. Please try again.", "error");
        }
        return;
    }

    const requested = params.get("mode");

    if (session && isGuest) {
        // Guests may come here to create an account or switch to a real one.
        setMode(["login", "register", "upgrade", "forgot"].includes(requested) ? requested : "upgrade");
        if (mode === "login") {
            showNotice("You're using a guest account. If you log in to another account, your guest work stays behind.", "info");
        }
        return;
    }

    if (session) {
        goToApp();
        return;
    }

    const reason = params.get("reason");
    if (reason === "signed-out") showNotice("You've been logged out.", "success");
    if (reason === "expired") showNotice("Your session expired. Please log in again.", "info");

    setMode(["login", "register", "forgot"].includes(requested) ? requested : "login");
}

init();
