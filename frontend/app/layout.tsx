import "@fontsource-variable/atkinson-hyperlegible-next/wght.css";
import "@fontsource-variable/atkinson-hyperlegible-mono/wght.css";
import "katex/dist/katex.min.css";
import "./globals.css";
import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { ConfigProvider } from "@/components/config-provider";
import { Motion } from "@/components/ui/motion";
import { runtimeConfig } from "@/lib/server-config";
import { THEME_SCRIPT } from "@/lib/theme";

export const metadata: Metadata = {
  title: { default: "VirenRAGLab", template: "%s · VirenRAGLab" },
  description: "Ask questions about your PDFs, get cited answers, and see how each one was retrieved.",
};
export const viewport: Viewport = {
  themeColor: "#0a0d12",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body><ConfigProvider config={runtimeConfig()}><Motion>{children}</Motion></ConfigProvider></body>
    </html>
  );
}
