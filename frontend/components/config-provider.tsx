"use client";

import type { ReactNode } from "react";
import { setConfig, type RuntimeConfig } from "@/lib/config";

/** Hands the server's runtime settings to the browser code before anything uses them. */
export function ConfigProvider({ config, children }: { config: RuntimeConfig; children: ReactNode }) {
  setConfig(config);
  return children;
}
