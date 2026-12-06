# VirenRAGLab Frontend

Dependency-free static frontend (HTML + CSS + native ES modules). No build step:
any static host (Vercel, Netlify, GitHub Pages, nginx) can serve this folder as-is.

## Configure

Edit `config.js` per deployment:

| Key | Default | Purpose |
|---|---|---|
| `API_BASE` | HF Space URL | FastAPI backend base URL (no trailing slash) |
| `SUPABASE_URL` | project URL | Supabase project used for login |
| `SUPABASE_PUBLISHABLE_KEY` | empty | Supabase publishable (anon) key. Public by design; never use the secret key |
| `CHAT_TIMEOUT_MS` | `180000` | Max wait for an answer |
| `UPLOAD_TIMEOUT_MS` | `900000` | Max wait for upload + indexing |
| `MAX_UPLOAD_FILE_MB` | `50` | Client-side per-file limit |

The backend must allow the frontend's origin in CORS (`ALLOWED_ORIGINS` /
`ALLOWED_ORIGIN_REGEX` in `app.py`).

## Login

Users register and log in on `login.html` with Supabase Auth (email and
password, email confirmation, password reset). `index.html` sends anyone who is
not logged in to `login.html`. The API client adds the user's access token to
every backend request as `Authorization: Bearer <token>`, refreshes it once on a
401, and otherwise sends the user back to log in.

In the Supabase dashboard, set Authentication > URL Configuration > Site URL to
the deployed frontend, and add `<frontend>/login.html` to the redirect URLs so
confirmation and reset emails come back to the login page.

## Themes

The look is set by `css/tokens.css`, `css/theme.css` (the default "Aurora" theme) and
`css/motion.css` (animations, switched off with prefers-reduced-motion). The palette
button in the sidebar footer lets each user pick another theme; it loads one extra
file from `css/themes/` and remembers the choice in the browser (`vrl.style`).
Light and dark mode work with every theme. To add a theme, add a file there and an
entry to `STYLES` in `js/features/shell.js` and to the boot scripts in `index.html`
and `login.html`.

## Run locally

```bash
python -m http.server 5500 --directory frontend
```

Then open http://localhost:5500.

## Structure

```
config.js              runtime config (not bundled)
login.html             login and register page
css/tokens.css         design tokens, light/dark themes
css/base.css           reset, utilities
css/layout.css         responsive app shell
css/components.css     UI components
js/main.js             entry point / boot sequence
js/api.js              HTTP client (timeouts, retries, error normalisation, auth header)
js/auth.js             Supabase session: login gate, tokens, sign out
js/login.js            login / register / forgot / reset password page
js/store.js            observable state store
js/actions.js          business logic; the only module that calls the API
js/ui/*                DOM builder, markdown, dialogs, menus, toasts, formatting
js/llm-store.js        chosen provider/model and the user's own API key (browser only)
js/features/*          views: sidebar, chat, composer, inspector, upload, health, router
js/features/llm-settings.js   Model & API key dialog (Groq / OpenRouter, prices)
js/features/trace.js          pipeline trace view (funnel, prompt, model calls, export)
js/features/insights.js       chunk browser and Usage & cost dialogs
js/features/eval.js           Evaluation lab (test sets, runs, metrics, compare)
js/features/chunking.js       Chunking strategy panel in the upload dialog (preview, metrics, compare)
css/engineer.css       styles for the AI-engineer features
```

## Features

- Grounded answers with inline citations and hover previews of the source passage
- Inspector: sources, pipeline latency waterfall, document library, retrieval tuning presets
- Drag-and-drop PDF upload with progress, validation and duplicate detection
- Deep links (`#/c/<collection>/s/<session>`), light/dark theme, responsive drawers
- Cold-start aware: retries and a "backend waking up" state for sleeping HF Spaces
- XSS-safe rendering, keyboard navigation, ARIA roles, reduced-motion support

Keyboard: `Enter` send · `Shift+Enter` newline · `/` focus input ·
`Ctrl/Cmd+Shift+O` new chat · `Ctrl/Cmd+.` toggle inspector · `Esc` close panels
