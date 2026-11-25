import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

export const FLOW_URL = "https://flow.google.com/";
const FLOW_HOSTS = /^https:\/\/(flow\.google\.com|labs\.google\/fx)/;

export const HOME_DIR = process.env.FAST_FLOW_HOME ?? join(homedir(), ".fast-flow-mcp");

function resolveProfileDir(): string {
  if (process.env.FLOW_PROFILE_DIR) return process.env.FLOW_PROFILE_DIR;
  const own = join(HOME_DIR, "chrome-profile");
  const legacy = join(homedir(), ".flow-mcp", "chrome-profile");
  // Seamless upgrade: reuse an existing ~/.flow-mcp profile if our own hasn't been created yet.
  if (!existsSync(own) && existsSync(legacy)) return legacy;
  return own;
}

function resolveOutputRoot(): string {
  if (process.env.FLOW_OUTPUT_DIR) return process.env.FLOW_OUTPUT_DIR;
  if (process.env.FLOW_MCP_OUTPUT) return process.env.FLOW_MCP_OUTPUT;
  const legacy = join(homedir(), "flow-mcp-out");
  const own = join(homedir(), "fast-flow-out");
  if (!existsSync(own) && existsSync(legacy)) return legacy;
  return own;
}

export const PROFILE_DIR = resolveProfileDir();
export const OUTPUT_ROOT = resolveOutputRoot();
export const CDP_PORT = Number(process.env.FLOW_CDP_PORT ?? process.env.FLOW_MCP_CDP_PORT ?? 9333);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;

const CHROME_PATHS = [
  process.env.FLOW_CHROME_PATH,
  process.env.FLOW_MCP_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter((p): p is string => Boolean(p));

export function inEnglish(url: string): string {
  const u = new URL(url);
  u.searchParams.set("hl", "en");
  return u.toString();
}

export function findChromeExecutable(): string | undefined {
  return CHROME_PATHS.find((p) => existsSync(p));
}

export function chromeExecutable(): string {
  const found = findChromeExecutable();
  if (!found) {
    throw new Error(
      "Google Chrome not found. Install Google Chrome or set FLOW_CHROME_PATH to your Chrome executable.",
    );
  }
  return found;
}

export async function cdpUp(): Promise<boolean> {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function launchChrome(): Promise<void> {
  const chromePath = chromeExecutable();
  mkdirSync(PROFILE_DIR, { recursive: true });
  const child = spawn(
    chromePath,
    [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${CDP_PORT}`,
      "--no-first-run",
      "--no-default-browser-check",
      inEnglish(FLOW_URL),
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (await cdpUp()) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Chrome started but CDP port ${CDP_PORT} did not open. Check if another process is using port ${CDP_PORT}.`);
}

let browser: Browser | null = null;
let cachedPage: Page | null = null;

export async function getBrowser(): Promise<Browser> {
  if (browser?.isConnected()) return browser;
  browser = null;
  cachedPage = null;
  if (!(await cdpUp())) await launchChrome();
  browser = await chromium.connectOverCDP(CDP_URL);
  browser.on("disconnected", () => {
    browser = null;
    cachedPage = null;
  });
  return browser;
}

export async function ensureEnglish(page: Page): Promise<void> {
  if (!/^https:\/\/flow\.google\.com\//.test(page.url())) return;
  const lang = await page.evaluate(() => document.documentElement.lang).catch(() => "");
  if (!lang || /^en\b/i.test(lang)) return;
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(document.documentElement.lang), null, { timeout: 12_000 }).catch(() => {});
  const after = await page.evaluate(() => document.documentElement.lang).catch(() => "");
  if (after && !/^en\b/i.test(after)) {
    throw new Error(`Flow is showing in "${after}" instead of English. Open Flow with ?hl=en or set Google account language to English.`);
  }
}

export async function getFlowPage(): Promise<Page> {
  if (cachedPage && !cachedPage.isClosed() && browser?.isConnected() && FLOW_HOSTS.test(cachedPage.url())) {
    return cachedPage;
  }
  const b = await getBrowser();
  const context = b.contexts()[0];
  if (!context) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");
  const existing = context.pages().find((p) => FLOW_HOSTS.test(p.url()));
  if (existing) {
    await ensureEnglish(existing);
    cachedPage = existing;
    return existing;
  }
  const page = await context.newPage();
  await page.goto(inEnglish(FLOW_URL), { waitUntil: "domcontentloaded" });
  await ensureEnglish(page);
  cachedPage = page;
  return page;
}

export async function closeBrowser(): Promise<void> {
  cachedPage = null;
  if (browser?.isConnected()) {
    await browser.close().catch(() => {});
  }
  browser = null;
}
