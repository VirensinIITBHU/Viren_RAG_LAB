import type { NextConfig } from "next";

const config: NextConfig = {
  // A self-contained server for the Docker image (see Dockerfile).
  output: "standalone",
  agentRules: false,
  experimental: { agentUpgrade: false },
  devIndicators: false,
  outputFileTracingRoot: import.meta.dirname,
  poweredByHeader: false,
  reactStrictMode: true,
  async headers() {
    // The Content-Security-Policy needs a per-request nonce: see proxy.ts.
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
        ],
      },
    ];
  },
  async redirects() {
    // Email links use /login.html, the address allowed in Supabase. Browsers keep the #hash.
    return [
      { source: "/login.html", destination: "/login", permanent: false },
      { source: "/index.html", destination: "/", permanent: false },
    ];
  },
};

export default config;
