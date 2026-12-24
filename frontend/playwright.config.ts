import { defineConfig } from "@playwright/test";

/** Runs against a stack started with compose.yaml + compose.test.yaml and AUTH_DISABLED=1. */
export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  workers: 2,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: process.env.E2E_URL ?? "http://localhost:3000",
    channel: process.env.E2E_CHANNEL,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    launchOptions: { args: ["--enable-unsafe-swiftshader"] }, // WebGL without a GPU
  },
});
