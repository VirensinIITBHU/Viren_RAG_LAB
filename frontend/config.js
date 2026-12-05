/**
 * Runtime configuration.
 *
 * This file is loaded before the application and is intentionally NOT bundled,
 * so each deployment (local, staging, production) can ship its own copy
 * without rebuilding anything.
 */
window.VRL_CONFIG = Object.assign(
    {
        // Base URL of the FastAPI backend (no trailing slash).
        API_BASE: "https://virennsinggh-viren-rag-backend.hf.space",

        // Supabase project used for login (Project Settings > API).
        // Both values are public by design; never put the secret key here.
        SUPABASE_URL: "https://tdagtysmmjdxbnmazgsi.supabase.co",
        SUPABASE_PUBLISHABLE_KEY: "sb_publishable_CkmjcC4Nx5jDw1wPNHqIqQ_c_BOGnwt",

        // Request timeouts (ms). Chat and upload involve LLM calls / embedding,
        // so they are much longer than regular API calls.
        REQUEST_TIMEOUT_MS: 30000,
        CHAT_TIMEOUT_MS: 180000,
        UPLOAD_TIMEOUT_MS: 900000,

        // Client-side upload guard rails.
        MAX_UPLOAD_FILE_MB: 50,
        MAX_UPLOAD_FILES: 20,

        // How often to re-check backend health (ms).
        HEALTH_INTERVAL_MS: 60000,
    },
    window.VRL_CONFIG || {}
);
