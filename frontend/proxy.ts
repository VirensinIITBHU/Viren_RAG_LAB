import { NextResponse, type NextRequest } from "next/server";
import { runtimeConfig } from "./lib/server-config";

/** Sets the Content-Security-Policy, with a fresh nonce for Next's scripts. */
export function proxy(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV === "development";
  const { apiBase, supabaseUrl } = runtimeConfig();
  const connect = ["'self'", supabaseUrl, apiBase.startsWith("http") ? new URL(apiBase).origin : ""].filter(Boolean).join(" ");

  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'", // KaTeX positions symbols with inline styles
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${connect}${dev ? " ws:" : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  // Not /api: Next would buffer (and truncate) uploads that pass through here.
  matcher: ["/((?!api/|healthz|_next/static|_next/image|icon.png|apple-icon.png).*)"],
};
