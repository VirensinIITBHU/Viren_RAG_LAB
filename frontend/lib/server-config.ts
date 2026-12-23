import "server-only";
import type { RuntimeConfig } from "./config";

/**
 * The project's hosted deployment on Vercel, used when no variables are set
 * there. All three values are public by design (the key is Supabase's
 * publishable key). Vercel limits request bodies to a few MB, too small for PDF
 * uploads, so the browser calls the Hugging Face Space directly.
 */
const HOSTED = {
  apiUrl: "https://virennsinggh-viren-rag-backend.hf.space",
  supabaseUrl: "https://tdagtysmmjdxbnmazgsi.supabase.co",
  supabaseKey: "sb_publishable_CkmjcC4Nx5jDw1wPNHqIqQ_c_BOGnwt",
};

const env = (name: string) => (process.env[name] ?? "").trim();

/** Read on every request, so one built image works in any environment. */
export function runtimeConfig(): RuntimeConfig {
  const hosted = Boolean(process.env.VERCEL);
  return {
    apiBase: (env("PUBLIC_API_URL") || (hosted ? HOSTED.apiUrl : "/api")).replace(/\/+$/, ""),
    supabaseUrl: (env("SUPABASE_URL") || (hosted ? HOSTED.supabaseUrl : "")).replace(/\/+$/, ""),
    supabaseKey: env("SUPABASE_PUBLISHABLE_KEY") || (hosted ? HOSTED.supabaseKey : ""),
    authDisabled: /^(1|true|yes)$/i.test(env("AUTH_DISABLED")),
  };
}
