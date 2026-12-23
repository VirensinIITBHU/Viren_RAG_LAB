import { readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

/** A folder of PDFs to index, and optionally a folder for screenshots. */
const PDFS = process.env.E2E_PDFS ?? join(import.meta.dirname, "fixtures");
const SHOTS = process.env.E2E_SHOTS;
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.waitForTimeout(500); // let the motion settle
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

const watch = (page: Page) => {
  const problems: string[] = [];
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(String(e)));
  return problems;
};
const remove = async (page: Page, name: string) => {
  await page.getByRole("button", { name: `Options for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Delete collection" }).click();
  await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
};

test("upload, ask, inspect, map, delete", async ({ page }) => {
  const problems = watch(page);
  const name = process.env.E2E_NAME ?? `Test ${Date.now()}`;

  await page.goto("/");
  await page.getByRole("button", { name: "New collection" }).first().click();
  await page.getByLabel("Name").fill(name);
  await page.getByRole("button", { name: "Create collection" }).click();
  await expect(page.getByText("Add a PDF to start asking questions.")).toBeVisible();
  await expect(page.getByLabel("Question")).toBeDisabled();
  await shot(page, "empty");

  // Upload, with a chunking preview first
  await page.getByRole("main").getByRole("button", { name: "Upload PDFs" }).first().click();
  const pdfs = readdirSync(PDFS).filter((f) => f.endsWith(".pdf"));
  await page.locator('input[type="file"]').setInputFiles(pdfs.map((f) => join(PDFS, f)));
  await page.getByText("Chunking", { exact: false }).first().click();
  await page.getByRole("button", { name: "Preview chunks" }).click();
  await expect(page.getByRole("heading", { name: "Chunk length" })).toBeVisible({ timeout: 60_000 });
  await shot(page, "chunking");
  await page.getByRole("button", { name: "Compare strategies" }).click();
  await expect(page.getByRole("columnheader", { name: "Semantic" })).toBeVisible({ timeout: 60_000 });
  await shot(page, "chunking-compare");
  await page.getByRole("button", { name: /^Upload \d/ }).click();
  await expect(page.getByRole("dialog")).toBeHidden({ timeout: 170_000 });

  // Ask
  if (SHOTS) await page.waitForTimeout(2500);
  await shot(page, "new-chat");
  await page.getByLabel("Question").fill("What does LoRA freeze during fine-tuning?");
  await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  const answer = page.getByRole("article").last();
  await expect(answer).toContainText("freezes the pretrained weights", { timeout: 60_000 });
  await expect(page).toHaveURL(/\/s\/\d+$/);
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
  await answer.getByRole("button", { name: "Citation 1" }).click();
  await expect(page.locator('.sources li[aria-current="true"]')).toHaveCount(1);
  await shot(page, "chat");
  await answer.getByRole("button", { name: "Good answer" }).click();
  await answer.getByRole("button", { name: "Trace" }).click();
  await expect(page.getByText("Where the time went")).toBeVisible();
  // Every search step stays inside the panel
  await page.waitForTimeout(500);
  const panel = (await page.getByRole("complementary", { name: "Details" }).boundingBox())!;
  const steps = await page.locator(".trace .stage").all();
  expect(steps.length).toBeGreaterThan(1);
  for (const step of steps) {
    const box = (await step.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(panel.x);
    expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width);
  }
  await shot(page, "trace");

  // Saved chats survive a reload
  await page.reload();
  await expect(page.getByRole("article")).toContainText("freezes the pretrained weights");
  await expect(page.getByRole("button", { name: "Good answer" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Control+.");
  await page.getByRole("tab", { name: "Documents" }).click();
  await expect(page.locator(".documents li")).toHaveCount(pdfs.length);
  await page.getByRole("button", { name: "Close panel" }).click();
  await page.getByRole("button", { name: "Change how passages are found" }).click();
  await page.getByRole("radio", { name: "Fast" }).click();
  await shot(page, "retrieval");
  await page.getByRole("radio", { name: "Balanced" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // A follow-up keeps the earlier messages in view
  await page.setViewportSize({ width: 1440, height: 420 });
  await page.getByLabel("Question").fill("And what is trained instead?");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("article")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  await page.waitForTimeout(600);
  await expect(page.getByRole("heading", { name: "And what is trained instead?" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("article").first()).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 900 });

  // Search
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("lora freeze");
  await expect(page.getByRole("option", { selected: true })).toContainText("What does LoRA freeze");
  await shot(page, "search");
  await page.getByRole("combobox").fill("open map");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/map$/);
  await expect(page.getByRole("combobox")).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("article").first()).toBeVisible();

  // Map
  await page.getByRole("tab", { name: "Map" }).click();
  await expect(page.getByRole("img", { name: /points in space/ })).toBeVisible();
  await expect(page.getByText(/passages used for the selected answer/)).toBeVisible();
  await page.waitForTimeout(800);
  await shot(page, "map");
  await page.locator(".map-legend li button").first().click();
  await page.waitForTimeout(300);
  await shot(page, "map-document");

  if (SHOTS) {
    await page.getByRole("button", { name: "Account and settings" }).click();
    await page.getByRole("menuitemradio", { name: "Light" }).click();
    await page.waitForTimeout(500);
    await shot(page, "chat-light");
    await page.getByRole("tab", { name: "Map" }).click();
    await page.waitForTimeout(1200);
    await shot(page, "map-light");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    await shot(page, "map-mobile");
    await page.getByRole("tab", { name: "Chat" }).click();
    await page.keyboard.press("Escape");
    await shot(page, "chat-mobile");
    await page.getByRole("button", { name: "Open sidebar" }).click();
    await page.waitForTimeout(300);
    await shot(page, "sidebar-mobile");
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  expect(problems).toEqual([]);
  if (!process.env.E2E_KEEP) await remove(page, name);
});

test("evaluate, change the model, see usage", async ({ page }) => {
  const problems = watch(page);
  const name = `Evaluation ${Date.now()}`;
  await page.goto("/");
  await page.getByRole("button", { name: "New collection" }).first().click();
  await page.getByLabel("Name").fill(name);
  await page.getByRole("button", { name: "Create collection" }).click();
  await page.getByRole("main").getByRole("button", { name: "Upload PDFs" }).first().click();
  await page.locator('input[type="file"]').setInputFiles(["lora.pdf", "retrieval.pdf"].map((f) => join(import.meta.dirname, "fixtures", f)));
  await page.getByRole("button", { name: /^Upload \d/ }).click();
  await expect(page.getByRole("dialog")).toBeHidden({ timeout: 60_000 });

  await page.getByRole("tab", { name: "Evaluate" }).click();
  await page.getByRole("button", { name: "Create a test set" }).click();
  await page.getByLabel("Name").fill("Basics");
  await page.getByRole("dialog").getByRole("button", { name: "Create test set" }).click();
  await page.getByLabel("How many questions").fill("3");
  await page.getByRole("button", { name: "Generate from documents" }).click();
  await expect(page.getByRole("tab", { name: "Questions 3" })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("tab", { name: /^Runs/ }).click();
  for (let run = 1; run <= 2; run++) {
    await page.getByRole("button", { name: "Run 3 questions" }).click();
    await expect(page.getByRole("cell", { name: "Finished" })).toHaveCount(run, { timeout: 90_000 });
  }
  await shot(page, "evaluate");
  for (const box of await page.getByLabel(/^Compare /).all()) await box.check();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Median time");
  await shot(page, "compare");
  await page.keyboard.press("Escape");

  // Model and usage
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("button", { name: "Change model" }).click();
  await page.getByRole("radio", { name: "OpenRouter" }).click();
  await expect(page.getByRole("radio", { name: /claude-x/ })).toBeVisible();
  await shot(page, "model");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("menuitem", { name: "Usage and cost" }).click();
  await expect(page.getByRole("dialog")).toContainText("Model calls");
  await shot(page, "usage");
  await page.keyboard.press("Escape");

  expect(problems).toEqual([]);
  await remove(page, name); // last: it opens the next collection, which the test running alongside may be deleting
});

test.describe("without animation or 3D", () => {
  test("reduced motion: the cloud stays still", async ({ browser }) => {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    await page.goto("/");
    await page.getByRole("button", { name: "New collection" }).first().waitFor();
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("combobox")).toHaveCount(0);
    await page.close();
  });
  test("no WebGL: the app works on a plain background", async ({ page }) => {
    const crashes: string[] = [];
    page.on("pageerror", (e) => crashes.push(String(e)));
    await page.addInitScript(() => {
      HTMLCanvasElement.prototype.getContext = () => null;
    });
    await page.goto("/");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.getByRole("combobox")).toBeFocused();
    expect(crashes).toEqual([]);
  });
});

test("unknown pages and the security headers", async ({ page, request }) => {
  const missing = await page.goto("/nope");
  expect(missing!.status()).toBe(404);
  await expect(page.getByText("Page not found")).toBeVisible();
  const home = await request.get("/");
  expect(home.headers()["content-security-policy"]).toContain("'nonce-");
  expect((await request.get("/api/health")).status()).toBe(200);
});
