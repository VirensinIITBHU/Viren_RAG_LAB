"use client";

import { useEffect, useId, useState, type ReactNode, type SyntheticEvent } from "react";
import { authMessage, safeNext, supabase } from "@/lib/auth";

type Mode = "login" | "register" | "upgrade" | "forgot" | "reset" | "sent";
interface Notice { text: string; tone: "info" | "error" }
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 8;

const COPY: Record<Exclude<Mode, "sent">, { title: string; text?: string; submit: string }> = {
  login: { title: "Log in", submit: "Log in" },
  register: { title: "Create an account", submit: "Create account" },
  upgrade: { title: "Create your account", text: "Add an email to keep your guest collections and chats.", submit: "Send confirmation link" },
  forgot: { title: "Reset your password", text: "We’ll email you a link to choose a new one.", submit: "Send reset link" },
  reset: { title: "Choose a password", text: "You’ll use it to log in from any device.", submit: "Save password" },
};

// The address on Supabase's redirect allow-list; next.config.ts sends it on to /login.
const callback = (mode?: string) => `${window.location.origin}/login.html${mode ? `?mode=${mode}` : ""}`;
const enter = () => window.location.replace(safeNext(new URLSearchParams(window.location.search).get("next")));

/** Works out what to show from the session and the link that was followed. */
async function begin(onRecovery: () => void): Promise<{ mode: Mode; guest: boolean; notice?: Notice } | null> {
  const params = new URLSearchParams(window.location.search);
  const hash = new URLSearchParams(window.location.hash.slice(1));
  const linkError = hash.get("error_description") ?? params.get("error_description");
  const wanted = params.get("mode");
  const recovery = wanted === "reset" || hash.get("type") === "recovery";

  const sb = supabase();
  if (!sb) return { mode: "login", guest: false, notice: { tone: "error", text: "Login isn’t set up. Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY on the server." } };
  sb.auth.onAuthStateChange((event) => {
    if (event === "PASSWORD_RECOVERY") onRecovery();
  });
  const user = (await sb.auth.getSession()).data.session?.user;
  const guest = Boolean(user?.is_anonymous);
  const expired: Notice = { tone: "error", text: "That link has expired or was already used. Request a new one." };

  if (linkError) return { mode: "login", guest, notice: { tone: "error", text: linkError } };
  if (recovery) return user ? { mode: "reset", guest } : { mode: "forgot", guest, notice: expired };
  if (wanted === "set-password") return user && !guest ? { mode: "reset", guest } : { mode: guest ? "upgrade" : "login", guest, notice: expired };
  if (user && !guest) {
    enter();
    return null;
  }
  if (guest) return { mode: wanted === "login" || wanted === "forgot" ? wanted : "upgrade", guest };
  const reason = params.get("reason");
  const notice = reason === "expired" ? "Your session expired. Log in again." : reason === "signed-out" ? "You’re logged out." : null;
  return { mode: wanted === "register" || wanted === "forgot" ? wanted : "login", guest, notice: notice ? { tone: "info", text: notice } : undefined };
}

export function LoginForm() {
  const [mode, setMode] = useState<Mode>("login");
  const [guest, setGuest] = useState(false);
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [sent, setSent] = useState<{ text: string; resend: boolean }>({ text: "", resend: false });

  useEffect(() => {
    let current = true;
    void begin(() => setMode("reset")).then((start) => {
      if (!current || !start) return;
      setMode(start.mode);
      setGuest(start.guest);
      setNotice(start.notice ?? null);
      setReady(true);
    });
    return () => {
      current = false;
    };
  }, []);

  const go = (next: Mode) => {
    setMode(next === "register" && guest ? "upgrade" : next);
    setNotice(next === "login" && guest ? { tone: "info", text: "Logging in to another account leaves your guest work behind." } : null);
    setPassword("");
    setConfirm("");
  };
  const fail = (text: string) => setNotice({ tone: "error", text });

  /** Runs a Supabase call; true if it worked. */
  const run = async (call: () => Promise<{ error: { message?: string; code?: string } | null }>) => {
    setBusy(true);
    setNotice(null);
    const { error } = await call().catch((e: Error) => ({ error: e as { message?: string; code?: string } }));
    setBusy(false);
    if (error) fail(authMessage(error));
    return !error;
  };

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    const auth = supabase()?.auth;
    if (!auth || busy) return;
    const address = email.trim();
    if (mode !== "reset" && !EMAIL.test(address)) return fail("Enter a valid email address.");
    if (mode === "login" && !password) return fail("Enter your password.");
    if (mode === "register" || mode === "reset") {
      if (password.length < MIN_PASSWORD) return fail(`Use at least ${MIN_PASSWORD} characters for the password.`);
      if (password !== confirm) return fail("The two passwords don’t match.");
    }
    if (mode === "login") {
      if (await run(() => auth.signInWithPassword({ email: address, password }))) enter();
    } else if (mode === "register") {
      let signedIn = false;
      const ok = await run(async () => {
        const result = await auth.signUp({ email: address, password, options: { emailRedirectTo: callback() } });
        signedIn = Boolean(result.data.session);
        return result;
      });
      if (!ok) return;
      if (signedIn) return enter();
      setSent({ text: `We sent a confirmation link to ${address}. Open it to activate your account.`, resend: true });
      setMode("sent");
    } else if (mode === "upgrade") {
      // Supabase accepts a password only once the email is confirmed; the link comes back here for it.
      if (!(await run(() => auth.updateUser({ email: address }, { emailRedirectTo: callback("set-password") })))) return;
      setSent({ text: `We sent a confirmation link to ${address}. You can keep working as a guest until you open it.`, resend: false });
      setMode("sent");
    } else if (mode === "forgot") {
      if (!(await run(() => auth.resetPasswordForEmail(address, { redirectTo: callback("reset") })))) return;
      // The same whether or not the account exists, so this can't be used to look people up.
      setSent({ text: `If ${address} has an account, a link to set a new password is on its way.`, resend: false });
      setMode("sent");
    } else if (mode === "reset") {
      if (await run(() => auth.updateUser({ password }))) enter();
    }
  };

  const asGuest = async () => {
    if (guest) return enter();
    const auth = supabase()?.auth;
    if (auth && (await run(() => auth.signInAnonymously()))) enter();
  };
  const resend = async () => {
    const auth = supabase()?.auth;
    if (auth && (await run(() => auth.resend({ type: "signup", email: email.trim(), options: { emailRedirectTo: callback() } }))))
      setNotice({ tone: "info", text: "Sent again. Check your spam folder too." });
  };
  const link = (to: Mode, label: string) => <button type="button" className="link" onClick={() => go(to)}>{label}</button>;
  const note = notice && <p className={`notice notice-${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"}>{notice.text}</p>;

  if (mode === "sent")
    return (
      <div className="login-form">
        <p className="wordmark">VirenRAGLab</p>
        <h1>Check your email</h1>
        <p className="muted">{sent.text}</p>
        {note}
        {sent.resend && <button type="button" className="button" disabled={busy} onClick={resend}>Send it again</button>}
        <p>{guest ? <button type="button" className="link" onClick={enter}>Back to the app</button> : link("login", "Back to log in")}</p>
      </div>
    );

  const copy = COPY[mode];
  const newPassword = mode === "register" || mode === "reset";
  return (
    <form className="login-form" onSubmit={submit} noValidate aria-busy={!ready}>
      <p className="wordmark">VirenRAGLab</p>
      <h1>{copy.title}</h1>
      {copy.text && <p className="muted">{copy.text}</p>}
      {note}
      {mode !== "reset" && <Field label="Email"><input type="email" name="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>}
      {(mode === "login" || newPassword) && (
        <Field label="Password" aside={mode === "login" && link("forgot", "Forgot password?")} hint={newPassword ? `At least ${MIN_PASSWORD} characters` : undefined}>
          <input type="password" name="password" autoComplete={newPassword ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
      )}
      {newPassword && (
        <Field label="Repeat password"><input type="password" name="confirm" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} /></Field>
      )}
      <button type="submit" className="button button-primary" disabled={!ready || busy}>{copy.submit}</button>
      {(mode === "login" || mode === "register" || mode === "upgrade") && (
        <button type="button" className="button" disabled={!ready || busy} onClick={asGuest}>{guest ? "Back to the app" : "Continue as guest"}</button>
      )}
      <p className="muted">
        {mode === "login" && <>New here? {link("register", "Create an account")}</>}
        {(mode === "register" || mode === "upgrade") && <>Already have an account? {link("login", "Log in")}</>}
        {mode === "forgot" && link("login", "Back to log in")}
      </p>
    </form>
  );
}

function Field({ label, aside, hint, children }: { label: string; aside?: ReactNode; hint?: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <div className="field-head"><label htmlFor={id}>{label}</label>{aside}</div>
      <FieldSlot id={id}>{children}</FieldSlot>
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}
function FieldSlot({ id, children }: { id: string; children: ReactNode }) {
  const child = children as React.ReactElement<{ id?: string }>;
  return <child.type {...child.props} id={id} />;
}
