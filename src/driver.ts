import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { DOWNLOAD_DIR, getDownloadSession, getFlowPage, inEnglish } from "./chrome.js";
import { UploadCache, extensionOf, extractVideoFrame, isVideoPath, moveFile, sha256Short, unpackTakes } from "./files.js";

export type MediaKind = "image" | "video";
export type DownloadQuality = "original" | "upscaled" | "2k" | "4k";
export const IMAGE_ASPECT_RATIOS = [
  "8:1",
  "4:1",
  "21:9",
  "16:9",
  "3:2",
  "4:3",
  "5:4",
  "1:8",
  "1:4",
  "9:16",
  "2:3",
  "3:4",
  "4:5",
  "1:1",
] as const;
export type AspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];
export const RESOLUTIONS = ["360p", "720p", "1k", "2k"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
export const THINKING_LEVELS = ["low", "medium", "high"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface FlowState {
  url: string;
  projectId?: string;
  signedIn: boolean;
  inProject: boolean;
  plan?: string;
  credits_remaining?: number;
  composer?: string;
  hint?: string;
}

export interface FlowAsset {
  name: string;
  kind: "image" | "video" | "scene";
  id?: string;
}

export interface TileSnapshot {
  index: number;
  id: string;
  mediaId?: string;
  label: string;
  kind: "image" | "video" | "scene" | "other";
  busy: boolean;
  progress?: string;
  isError: boolean;
  errorText?: string;
  taggedJobId?: string;
  isUpload: boolean;
  isCollection: boolean;
}

export interface GenerationSettings {
  type: MediaKind;
  model?: string;
  aspect_ratio?: AspectRatio;
  duration?: number;
  resolution?: Resolution;
  thinking_level?: ThinkingLevel;
  variants?: number;
  framesMode: boolean;
}

export const LATEST_IMAGE_MODEL = "latest";
const LEGACY_IMAGE_MODEL = /^\s*(nano banana( 2)?|latest)?\s*$/i;
const ASSET_PREFIX = "asset:";
const POLICY_RE = /polic|violat|prominent|safety|not allowed|guideline/i;
const SYSTEM_DOWNLOADS = join(homedir(), "Downloads");

const uploadCache = new UploadCache();
// In-memory set of "<projectId>:<assetName>" verified to exist in Flow during this session.
const verifiedUploads = new Set<string>();

export function projectIdFromUrl(url: string): string | undefined {
  return url.match(/\/project\/([0-9a-f-]{36})/i)?.[1];
}

export function isPolicyError(reason: string): boolean {
  return POLICY_RE.test(reason);
}

export function newestNanoBanana(names: string[]): number {
  const version = (n: string) => /nano banana\s+(\d+(?:\.\d+)*)/i.exec(n)?.[1]?.split(".").map(Number);
  let best = -1;
  names.forEach((n, i) => {
    const v = version(n);
    if (!v || /\blite\b/i.test(n)) return;
    const b = best < 0 ? undefined : version(names[best])!;
    const newer =
      !b ||
      v.some((x, k) => x !== (b[k] ?? 0) && v.slice(0, k).every((y, j) => y === (b[j] ?? 0)) && x > (b[k] ?? 0));
    if (newer) best = i;
  });
  return best;
}

const settingsTrigger = (page: Page) => page.getByRole("button", { name: "Settings trigger" });
const agentToggle = (page: Page) => page.getByRole("button", { name: /^(Flow )?Agent$/ });

// Blurs sidenav focus (so Escape never collapses Flow's left drawer) and dismisses only open overlays.
export async function dismissOverlaysFast(page: Page): Promise<void> {
  const state = await page
    .evaluate(() => {
      const focused = document.activeElement as HTMLElement | null;
      if (focused?.closest("mat-sidenav")) focused.blur();
      const closeAccount = document.querySelector('button[aria-label="Close account panel"]') as HTMLElement | null;
      if (closeAccount) closeAccount.click();
      const backdrops = [...document.querySelectorAll(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing")] as HTMLElement[];
      const hasPopover = !!document.querySelector(".cdk-overlay-pane:has(.credit-cost-label), [role='menu'], [role='listbox']");
      return { hasBackdrops: backdrops.length > 0, hasPopover };
    })
    .catch(() => ({ hasBackdrops: false, hasPopover: false }));

  if (!state.hasBackdrops && !state.hasPopover) return;

  await page.keyboard.press("Escape").catch(() => {});
  const showing = page.locator(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
  for (let i = 0; i < 3 && (await showing.count().catch(() => 0)); i++) {
    await showing.last().click({ force: true, timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(80);
  }
}

export async function scrollToTopFast(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.querySelectorAll(".page-container").forEach((el) => {
      if (el.scrollTop !== 0) el.scrollTop = 0;
    });
  });
}

export async function readCreditsFast(page: Page): Promise<number | undefined> {
  await dismissOverlaysFast(page);
  await scrollToTopFast(page);
  await page.getByRole("button", { name: "Account details" }).click({ timeout: 5000 });
  const link = page.getByRole("link", { name: /Google Flow credits/ });
  try {
    await link.waitFor({ state: "visible", timeout: 5000 });
    const n = Number((await link.innerText()).replace(/[^\d]/g, ""));
    return Number.isNaN(n) ? undefined : n;
  } finally {
    await dismissOverlaysFast(page);
  }
}

export async function getFlowState(detailed = false): Promise<FlowState> {
  const page = await getFlowPage();
  const url = page.url();
  const signedIn = !/\/about|accounts\.google\.com/.test(url);
  const projectId = projectIdFromUrl(url);
  const inProject = Boolean(projectId);
  const state: FlowState = { url, projectId, signedIn, inProject };
  if (!signedIn) {
    state.hint = "Not signed in. Run `npm run login` and sign in to Google in the Flow Chrome window.";
    return state;
  }
  if (!inProject) {
    state.hint = "Signed in, but no project is open. Open or create a project in Flow (or call flow_new_project).";
    return state;
  }
  const quick = await page
    .evaluate(() => {
      const acct = document.querySelector('button[aria-label="Account details"]') as HTMLElement | null;
      const trig = document.querySelector('button[aria-label="Settings trigger"]') as HTMLElement | null;
      return {
        plan: acct?.innerText?.trim().split("\n")[0] || undefined,
        composer: trig?.innerText?.replace(/\s+/g, " ").trim() || undefined,
      };
    })
    .catch(() => ({ plan: undefined, composer: undefined }));
  state.plan = quick.plan;
  state.composer = quick.composer;
  if (detailed) {
    state.credits_remaining = await readCreditsFast(page).catch(() => undefined);
  }
  return state;
}

export async function ensureProjectGridFast(page: Page): Promise<string> {
  await dismissOverlaysFast(page);
  const url = page.url();
  const match = url.match(/^(https:\/\/[^/]+\/project\/([0-9a-f-]{36}))/i);
  if (!match) throw new Error("No Flow project is open. Open a project or call flow_new_project.");
  const [, root, projectId] = match;

  if (new URL(url).pathname !== new URL(root).pathname) {
    await page.goto(inEnglish(root), { waitUntil: "domcontentloaded" });
    await page.locator("flow-base-prompt-box").waitFor({ state: "visible", timeout: 15_000 });
  }

  // Click "All media" in project nav only if we aren't already viewing it.
  await page.evaluate(() => {
    const nav = document.querySelector('[role="navigation"][aria-label="Project navigation"], nav[aria-label="Project navigation"]');
    if (!nav) return;
    const btns = [...nav.querySelectorAll("button, a")] as HTMLElement[];
    const allMedia = btns.find((b) => /All media\s*$/.test((b.textContent ?? "").trim()));
    if (!allMedia) return;
    const active =
      allMedia.getAttribute("aria-current") === "page" ||
      allMedia.getAttribute("aria-selected") === "true" ||
      allMedia.classList.contains("active") ||
      allMedia.classList.contains("selected");
    if (!active) {
      allMedia.click();
      allMedia.blur();
    }
  });

  await scrollToTopFast(page);
  return projectId;
}

export async function ensureAgentOffFast(page: Page): Promise<void> {
  // Close agent settings panel if open
  const back = page.locator("flow-agent-panel").getByRole("button", { name: "Back", exact: true });
  for (let i = 0; i < 3 && (await back.isVisible().catch(() => false)); i++) {
    await back.click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(100);
  }
  const agent = agentToggle(page);
  if ((await agent.getAttribute("aria-pressed").catch(() => null)) === "true") {
    await agent.click({ timeout: 5000 });
    await page
      .waitForFunction(() => {
        const b = document.querySelector('button[aria-label="Flow Agent"], button[aria-label="Agent"]');
        return b?.getAttribute("aria-pressed") !== "true";
      }, null, { timeout: 4000 })
      .catch(() => {});
  }
}

// Flow now opens the composer in agent mode, without a settings button; "/image", "/video" and "/animate" switch it to
// direct prompting. Older layouts show the settings button at once and need no command.
export async function ensureDirectModeFast(page: Page, type: MediaKind, framesMode: boolean): Promise<void> {
  const tour = page.getByRole("button", { name: "Skip", exact: true });
  if (await tour.isVisible().catch(() => false)) await tour.click({ timeout: 3000 }).catch(() => {});
  const remove = page.getByRole("button", { name: "Remove command" });
  if (await remove.isVisible().catch(() => false)) await remove.click({ timeout: 3000 });
  else if (await settingsTrigger(page).isVisible().catch(() => false)) return;

  const command = type === "image" ? "/image" : framesMode ? "/animate" : "/video";
  await page.locator("flow-base-prompt-box .ProseMirror").first().click({ timeout: 5000 });
  await page.keyboard.type("/");
  await page.getByRole("option", { name: new RegExp(command) }).first().click({ timeout: 5000 });
  await settingsTrigger(page).waitFor({ state: "visible", timeout: 5000 });
}

// Clears prompt text AND any lingering Start/End/Ingredient chips from previous jobs in one fast pass.
export async function clearComposerFast(page: Page): Promise<void> {
  await page.evaluate(() => {
    const box = document.querySelector("flow-base-prompt-box");
    if (!box) return;
    // Remove attached frame / ingredient chips (buttons whose aria-label is "Image ingredient" or "Ingredient" with cancel icon)
    const chips = [...box.querySelectorAll('button[aria-label="Image ingredient"], button[aria-label="Ingredient"]')] as HTMLElement[];
    for (const chip of chips) {
      if (/cancel|close/i.test(chip.textContent ?? "")) chip.click();
    }
    const clearBtn = box.querySelector('button[aria-label="Clear prompt"]') as HTMLElement | null;
    if (clearBtn && clearBtn.offsetParent !== null) {
      clearBtn.click();
    } else {
      const pm = box.querySelector(".ProseMirror") as HTMLElement | null;
      if (pm) {
        pm.focus();
        document.execCommand("selectAll", false);
        document.execCommand("delete", false);
      }
    }
  });
}

// Clicks a radio inside the open Settings popover using in-page JS (stripping Material icon text) and verifies aria-checked.
async function pickSettingsRadioFast(page: Page, target: string | RegExp): Promise<void> {
  const isRe = target instanceof RegExp;
  const pattern = isRe ? target.source : target;
  const flags = isRe ? target.flags : "";

  const result = await page.evaluate(
    ({ pattern, flags, isRe }) => {
      const pane = [...document.querySelectorAll(".cdk-overlay-pane")].find((p) => p.querySelector(".credit-cost-label"));
      if (!pane) return { status: "no-pane" as const, available: [] as string[] };
      const re = isRe ? new RegExp(pattern, flags) : null;
      const cleanLabel = (el: Element): string => {
        const clone = el.cloneNode(true) as Element;
        clone.querySelectorAll("mat-icon, .material-icons, .google-symbols, .material-symbols-outlined, svg").forEach((n) => n.remove());
        return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
      };
      const radios = [...pane.querySelectorAll('[role="radio"]')] as HTMLElement[];
      const labels = radios.map(cleanLabel);
      const idx = labels.findIndex((l) => (re ? re.test(l) : l === pattern));
      if (idx < 0) return { status: "not-found" as const, available: labels };
      const radio = radios[idx];
      if (radio.getAttribute("aria-checked") === "true") return { status: "already" as const, label: labels[idx] };
      radio.click();
      return { status: "clicked" as const, label: labels[idx] };
    },
    { pattern, flags, isRe },
  );

  if (result.status === "no-pane") throw new Error("Settings popover closed unexpectedly.");
  if (result.status === "not-found") {
    throw new Error(`Flow has no "${String(target)}" option for the current mode/model. Available: ${result.available.join(", ")}`);
  }
  if (result.status === "already") return;

  // Confirm Angular updated aria-checked="true" (~10-40ms)
  await page
    .waitForFunction(
      ({ expected }) => {
        const pane = [...document.querySelectorAll(".cdk-overlay-pane")].find((p) => p.querySelector(".credit-cost-label"));
        if (!pane) return false;
        const cleanLabel = (el: Element): string => {
          const clone = el.cloneNode(true) as Element;
          clone.querySelectorAll("mat-icon, .material-icons, .google-symbols, .material-symbols-outlined, svg").forEach((n) => n.remove());
          return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
        };
        const radios = [...pane.querySelectorAll('[role="radio"]')];
        return radios.some((r) => cleanLabel(r) === expected && r.getAttribute("aria-checked") === "true");
      },
      { expected: result.label },
      { timeout: 3000 },
    )
    .catch(() => {});
}

async function pickAspectRatioFast(page: Page, aspectRatio: AspectRatio): Promise<void> {
  const arButton = page.locator('.cdk-overlay-pane:has(.credit-cost-label) button[aria-label^="Aspect ratio"]').first();
  if (!(await arButton.count())) {
    // Video mode (and older Flow UI) renders aspect ratios as inline radios.
    return pickSettingsRadioFast(page, aspectRatio);
  }

  const currentLabel = ((await arButton.getAttribute("aria-label").catch(() => "")) || (await arButton.innerText().catch(() => ""))).trim();
  if (new RegExp(`\\b${aspectRatio}\\b`).test(currentLabel)) return;

  await arButton.click({ timeout: 4000 });
  const items = page.getByRole("menuitemradio");
  await items.first().waitFor({ state: "visible", timeout: 4000 });

  const pickRes = await page.evaluate((target) => {
    const els = [...document.querySelectorAll('[role="menuitemradio"]')] as HTMLElement[];
    const labels = els.map((el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim());
    const re = new RegExp(`^${target}(?:\\s|$)`);
    const idx = labels.findIndex((l) => re.test(l));
    if (idx < 0) return { found: false as const, available: labels };
    els[idx].click();
    return { found: true as const, label: labels[idx] };
  }, aspectRatio);

  if (!pickRes.found) {
    await page.keyboard.press("Escape").catch(() => {});
    throw new Error(`Flow has no "${aspectRatio}" aspect ratio option. Available: ${pickRes.available.join(", ")}`);
  }

  await page
    .waitForFunction(
      (expected) => {
        const btn = document.querySelector('.cdk-overlay-pane button[aria-label^="Aspect ratio"]') as HTMLElement | null;
        if (!btn) return false;
        const text = `${btn.getAttribute("aria-label") ?? ""} ${btn.innerText ?? ""}`;
        return new RegExp(`\\b${expected}\\b`).test(text);
      },
      aspectRatio,
      { timeout: 3000 },
    )
    .catch(() => {});
}

async function pickModelFast(page: Page, model: string): Promise<void> {
  const button = page.getByRole("button", { name: "Select model family" });
  const latest = model === LATEST_IMAGE_MODEL;
  const shownBefore = (await button.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  if (!latest && shownBefore.toLowerCase().includes(model.toLowerCase())) return;

  await button.click();
  const items = page.getByRole("menuitem");
  await items.first().waitFor({ state: "visible", timeout: 4000 });
  const names = (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  const index = latest ? newestNanoBanana(names) : names.findIndex((n) => n.toLowerCase().includes(model.toLowerCase()));

  if (index < 0 || (latest && shownBefore.includes(names[index]))) {
    // Close model submenu without closing settings popover (click backdrop of submenu if present, else Escape + reopen if needed)
    await page.keyboard.press("Escape");
    if (index < 0 && !latest) throw new Error(`Model "${model}" not found. Available: ${names.join(", ")}`);
    return;
  }

  const pickedFull = names[index].replace(/^[^\w]+/, "").trim() || names[index];
  await items.nth(index).click();
  await page
    .waitForFunction(
      (picked) => {
        const btn = document.querySelector('button[aria-label="Select model family"]') as HTMLElement | null;
        return Boolean(btn && btn.innerText.replace(/\s+/g, " ").toLowerCase().includes(picked.toLowerCase()));
      },
      pickedFull,
      { timeout: 4000 },
    )
    .catch(() => {});
}

async function pickDurationFast(page: Page, seconds: number): Promise<void> {
  const sliderRes = await page.evaluate((targetSec) => {
    const pane = [...document.querySelectorAll(".cdk-overlay-pane")].find((p) => p.querySelector(".credit-cost-label")) as
      | HTMLElement
      | undefined;
    const inp = pane?.querySelector('input[type="range"]') as HTMLInputElement | null;
    if (!pane || !inp) return { hasSlider: false as const };

    const min = Number(inp.min || "0");
    const max = Number(inp.max || "0");
    const curVal = Number(inp.value || "0");
    const m = /Length\s*(\d+)\s*Sec/i.exec(pane.innerText);
    const curSec = m ? Number(m[1]) : NaN;
    if (Number.isNaN(curSec)) return { hasSlider: true as const, status: "unknown-sec" as const };
    if (curSec === targetSec) return { hasSlider: true as const, status: "already" as const };

    const baseSec = curSec - (curVal - min);
    const maxSec = baseSec + (max - min);
    if (targetSec < baseSec || targetSec > maxSec) {
      return { hasSlider: true as const, status: "out-of-range" as const, baseSec, maxSec };
    }

    const nextVal = min + (targetSec - baseSec);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) return { hasSlider: true as const, status: "no-setter" as const };
    setter.call(inp, String(nextVal));
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("change", { bubbles: true }));
    return { hasSlider: true as const, status: "set" as const, nextVal };
  }, seconds);

  if (!sliderRes.hasSlider) {
    return pickSettingsRadioFast(page, `${seconds}s`);
  }
  if (sliderRes.status === "already") return;
  if (sliderRes.status === "out-of-range") {
    throw new Error(`This model/mode supports ${sliderRes.baseSec}–${sliderRes.maxSec}s clips; ${seconds}s is out of range.`);
  }
  if (sliderRes.status === "set") {
    const landed = await page
      .waitForFunction(
        (sec) => {
          const pane = [...document.querySelectorAll(".cdk-overlay-pane")].find((p) => p.querySelector(".credit-cost-label")) as
            | HTMLElement
            | undefined;
          const m = /Length\s*(\d+)\s*Sec/i.exec(pane?.innerText ?? "");
          return m ? Number(m[1]) === sec : false;
        },
        seconds,
        { timeout: 1500 },
      )
      .then(() => true, () => false);
    if (landed) return;
  }

  // Fallback: keyboard Home + ArrowRight with zero delay if mat-slider ever rejects synthetic events
  const slider = page.getByRole("slider", { name: "Length" });
  await slider.focus();
  await page.keyboard.press("Home");
  const baseSec = await page.evaluate(() => {
    const pane = [...document.querySelectorAll(".cdk-overlay-pane")].find((p) => p.querySelector(".credit-cost-label")) as
      | HTMLElement
      | undefined;
    return Number(/Length\s*(\d+)\s*Sec/i.exec(pane?.innerText ?? "")?.[1] ?? NaN);
  });
  if (Number.isNaN(baseSec) || seconds < baseSec) {
    throw new Error(`Could not set length slider to ${seconds}s.`);
  }
  for (let i = 0; i < seconds - baseSec; i++) {
    await page.keyboard.press("ArrowRight");
  }
  await page.waitForFunction(
    (sec) => {
      const pane = [...document.querySelectorAll(".cdk-overlay-pane")].find((p) => p.querySelector(".credit-cost-label")) as
        | HTMLElement
        | undefined;
      return Number(/Length\s*(\d+)\s*Sec/i.exec(pane?.innerText ?? "")?.[1] ?? NaN) === sec;
    },
    seconds,
    { timeout: 2000 },
  );
}

async function openSettingsFast(page: Page): Promise<void> {
  const pane = page.locator(".cdk-overlay-pane:has(.credit-cost-label)");
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await pane.isVisible().catch(() => false)) return;
    await settingsTrigger(page).click({ timeout: 4000 });
    if (await pane.waitFor({ state: "visible", timeout: 2500 }).then(() => true, () => false)) return;
  }
  throw new Error("Could not open Flow's generation settings popover.");
}

async function closeSettingsFast(page: Page): Promise<void> {
  const pane = page.locator(".cdk-overlay-pane:has(.credit-cost-label)");
  for (let i = 0; i < 3; i++) {
    if (!(await pane.count().catch(() => 0))) return;
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    await page.keyboard.press("Escape");
    if (await pane.waitFor({ state: "hidden", timeout: 1000 }).then(() => true, () => false)) return;
  }
  if (await pane.count().catch(() => 0)) {
    await settingsTrigger(page).click({ timeout: 3000 }).catch(() => {});
  }
}

export async function applySettingsFast(page: Page, s: GenerationSettings): Promise<number> {
  await openSettingsFast(page);
  try {
    // In direct prompting the command itself sets the mode, and the popover has no mode choices.
    if (!(await page.getByRole("button", { name: "Remove command" }).isVisible().catch(() => false))) {
      await pickSettingsRadioFast(page, s.type === "image" ? "Image" : "Video");
      if (s.type === "video") await pickSettingsRadioFast(page, s.framesMode ? "Frames" : "Ingredients");
    }

    const model = s.type === "image" && LEGACY_IMAGE_MODEL.test(s.model ?? "") ? LATEST_IMAGE_MODEL : s.model;
    if (model) {
      await pickModelFast(page, model);
      // If Escape on model menu also shut the settings popover, reopen cleanly
      await openSettingsFast(page);
    }

    if (s.aspect_ratio) {
      await pickAspectRatioFast(page, s.aspect_ratio);
      await openSettingsFast(page);
    }

    if (s.resolution) await pickSettingsRadioFast(page, new RegExp(`^${s.resolution}\\b`, "i"));
    if (s.type === "image" && s.thinking_level) {
      await pickSettingsRadioFast(page, new RegExp(`^${s.thinking_level}\\b`, "i"));
    }
    if (s.type === "video" && s.duration !== undefined) await pickDurationFast(page, s.duration);
    await pickSettingsRadioFast(page, `x${s.variants ?? 1}`);

    // Wait briefly until Angular settles the live credit cost label
    await page
      .waitForFunction(() => {
        const el = document.querySelector(".cdk-overlay-pane .credit-cost-label");
        return Boolean(el && /\d[\d,]*\s+credits?/i.test(el.textContent ?? ""));
      }, null, { timeout: 3000 })
      .catch(() => {});

    const costText = await page.evaluate(() => {
      const el = document.querySelector(".cdk-overlay-pane .credit-cost-label");
      return (el?.textContent ?? "").replace(/\s+/g, " ").trim();
    });
    const m = costText.match(/(\d[\d,]*)\s+credits?/i);
    const cost = m ? Number(m[1].replace(/,/g, "")) : NaN;
    if (Number.isNaN(cost)) throw new Error(`Could not read credit quote from Flow ("${costText}").`);
    return cost;
  } finally {
    await closeSettingsFast(page);
  }
}

// Fast instant prompt entry via CDP Input.insertText (~7ms for 500+ chars).
export async function setPromptFast(page: Page, prompt: string): Promise<void> {
  const clean = prompt.replace(/\s*\n+\s*/g, " ").trim();
  await page.evaluate(() => {
    const pm = document.querySelector("flow-base-prompt-box .ProseMirror, .ProseMirror") as HTMLElement | null;
    if (!pm) throw new Error("Flow prompt box (.ProseMirror) not found.");
    pm.focus();
    document.execCommand("selectAll", false);
    document.execCommand("delete", false);
  });
  await page.keyboard.insertText(clean);

  // Confirm ProseMirror accepted the text and Start generation enabled (~5-30ms)
  await page.waitForFunction(
    (minLen) => {
      const pm = document.querySelector("flow-base-prompt-box .ProseMirror, .ProseMirror") as HTMLElement | null;
      const btn = document.querySelector('flow-base-prompt-box button[aria-label="Start generation"]') as HTMLButtonElement | null;
      return Boolean(pm && pm.innerText.trim().length >= minLen && btn && !btn.disabled);
    },
    Math.min(clean.length, 10),
    { timeout: 4000 },
  );
}

// Uploads a local file with SHA-256 deduplication per project. Reuses existing asset if already uploaded.
export async function resolveOrUploadAsset(
  page: Page,
  projectId: string,
  spec: string,
  frameAt?: "first" | "last" | number,
): Promise<{ assetName: string; cacheHit: boolean; hash?: string }> {
  if (spec.startsWith(ASSET_PREFIX)) {
    return { assetName: spec.slice(ASSET_PREFIX.length).trim(), cacheHit: true };
  }
  if (!existsSync(spec)) throw new Error(`File not found: ${spec}`);

  let filePath = spec;
  let tempFrameDir: string | undefined;
  if (isVideoPath(spec)) {
    filePath = await extractVideoFrame(spec, frameAt ?? "last");
    tempFrameDir = join(filePath, "..");
  }

  try {
    const hash = sha256Short(filePath);
    const assetName = `ffm-${hash}${extname(filePath).toLowerCase() || ".png"}`;
    const sessionKey = `${projectId}:${assetName}`;

    if (verifiedUploads.has(sessionKey)) {
      return { assetName, cacheHit: true, hash };
    }

    const cached = uploadCache.get(projectId, hash);
    if (cached) {
      verifiedUploads.add(sessionKey);
      return { assetName: cached.assetName, cacheHit: true, hash };
    }

    // Check if an identical hash-named tile is already visible at top of the grid
    const alreadyInGrid = await page.evaluate((name) => {
      return Boolean(document.querySelector(`flow-grid-tile-container[aria-label="${CSS.escape(name)}"]:has([data-media-id])`));
    }, assetName);
    if (alreadyInGrid) {
      uploadCache.set(projectId, hash, { assetName, uploadedAt: new Date().toISOString() });
      verifiedUploads.add(sessionKey);
      return { assetName, cacheHit: true, hash };
    }

    // Upload once under deterministic hash filename
    const stageDir = mkdtempSync(join(tmpdir(), "ffm-up-"));
    const staged = join(stageDir, assetName);
    try {
      copyFileSync(filePath, staged);
      await scrollToTopFast(page);
      // Older layouts have an "Add media menu" button; now the upload button sits in the prompt box's media picker.
      const menu = page.getByRole("button", { name: "Add media menu" });
      const inMenu = await menu.isVisible().catch(() => false);
      await (inMenu ? menu : page.getByRole("button", { name: "Add ingredients to the prompt box" }).first()).click({ timeout: 5000 });
      const upload = inMenu
        ? page.getByRole("menuitem", { name: "Upload", exact: true })
        : page.locator(".cdk-overlay-pane").getByRole("button", { name: /Upload media/ });
      const chooserPromise = page.waitForEvent("filechooser", { timeout: 10_000 });
      await upload.click({ timeout: 5000 });
      await (await chooserPromise).setFiles(staged);

      // Wait for Flow to finish processing this exact upload (carries data-media-id)
      const tile = page.locator(`flow-grid-tile-container[aria-label="${assetName.replace(/"/g, '\\"')}"]:has([data-media-id])`).first();
      await tile.waitFor({ state: "attached", timeout: 90_000 }).catch(() => {
        throw new Error(`Flow did not finish processing upload "${assetName}" within 90s.`);
      });
      if (!inMenu && (await upload.isVisible().catch(() => false))) {
        // The picker stays open after an upload; its opener is a toggle, so close it for the attach step.
        await page.keyboard.press("Escape").catch(() => {});
        await upload.waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
      }
      const mediaId = await tile.locator("[data-media-id]").first().getAttribute("data-media-id").catch(() => undefined);
      uploadCache.set(projectId, hash, { assetName, mediaId: mediaId ?? undefined, uploadedAt: new Date().toISOString() });
      verifiedUploads.add(sessionKey);
      return { assetName, cacheHit: false, hash };
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  } finally {
    if (tempFrameDir) rmSync(tempFrameDir, { recursive: true, force: true });
  }
}

export function invalidateUploadCache(projectId: string, hash?: string, assetName?: string): void {
  if (hash) uploadCache.delete(projectId, hash);
  if (assetName) verifiedUploads.delete(`${projectId}:${assetName}`);
}

// Fast asset attachment via in-page JS option matching + DOM waits (zero 1000ms sleeps).
export async function attachAssetFast(page: Page, opener: Locator, assetName: string): Promise<void> {
  const list = page.getByRole("listbox", { name: "Asset list" });
  const allTab = page.getByRole("tab", { name: "All", exact: true });
  const shows = (l: Locator, ms: number) => l.waitFor({ state: "visible", timeout: ms }).then(() => true, () => false);

  let opened = false;
  for (let attempt = 0; attempt < 3 && !opened; attempt++) {
    if (attempt) {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(150);
    }
    await opener.click({ timeout: 5000 });
    opened = await Promise.race([shows(list, 3500), shows(allTab, 3500)]);
  }
  if (!opened) throw new Error(`Media picker did not open while attaching "${assetName}".`);

  if ((await allTab.isVisible().catch(() => false)) && (await allTab.getAttribute("aria-selected")) !== "true") {
    await allTab.click();
    await page.waitForFunction(
      () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim() === "All",
      null,
      { timeout: 3000 },
    ).catch(() => {});
  }

  await list.waitFor({ state: "visible", timeout: 8000 });

  const clickMatchingOption = async (): Promise<boolean> => {
    return page.evaluate((target) => {
      const lb = document.querySelector('[role="listbox"][aria-label="Asset list"]');
      if (!lb) return false;
      const needle = target.toLowerCase();
      const options = [...lb.querySelectorAll('[role="option"]')] as HTMLElement[];
      const match = options.find((opt) => {
        const aria = (opt.getAttribute("aria-label") ?? "").trim().toLowerCase();
        const text = (opt.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase();
        return aria.startsWith(needle) || text.startsWith(needle);
      });
      if (!match) return false;
      match.scrollIntoView({ block: "nearest" });
      match.click();
      return true;
    }, assetName);
  };

  let clicked = await clickMatchingOption();
  if (!clicked) {
    // Wait briefly in case options are still hydrating from network
    await page
      .waitForFunction(
        (target) => {
          const lb = document.querySelector('[role="listbox"][aria-label="Asset list"]');
          if (!lb) return false;
          const needle = target.toLowerCase();
          return [...lb.querySelectorAll('[role="option"]')].some((opt) => {
            const aria = (opt.getAttribute("aria-label") ?? "").trim().toLowerCase();
            const text = (opt.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase();
            return aria.startsWith(needle) || text.startsWith(needle);
          });
        },
        assetName,
        { timeout: 2000 },
      )
      .catch(() => {});
    clicked = await clickMatchingOption();
  }

  if (!clicked) {
    for (const tabName of ["Uploads", "Characters", "Avatars", "Voices"]) {
      const t = page.getByRole("tab", { name: tabName, exact: true });
      if (!(await t.isVisible().catch(() => false))) continue;
      await t.click();
      await page
        .waitForFunction(
          (name) => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim() === name,
          tabName,
          { timeout: 2000 },
        )
        .catch(() => {});
      await page.waitForTimeout(200);
      clicked = await clickMatchingOption();
      if (clicked) break;
    }
  }

  if (!clicked) {
    await page.keyboard.press("Escape").catch(() => {});
    throw new Error(`Asset "${assetName}" not found in Flow's media picker.`);
  }

  const add = page.getByRole("button", { name: "Add to prompt", exact: true });
  if (await add.waitFor({ state: "visible", timeout: 600 }).then(() => true, () => false)) {
    await add.click().catch(() => {});
  }
  await list.waitFor({ state: "hidden", timeout: 6000 }).catch(() => {});
}

// Single-call read of all currently mounted grid tiles.
export async function snapshotGrid(page: Page): Promise<TileSnapshot[]> {
  return page.evaluate(() => {
    const tiles = [...document.querySelectorAll("flow-grid-tile-container")];
    return tiles.map((t, index) => {
      const isCollection = Boolean(t.querySelector("flow-collection-tile"));
      const media = t.querySelector("img[data-media-id], video[data-media-id], img[src], video[src]");
      const mediaId =
        media?.getAttribute("data-media-id") ||
        media?.getAttribute("src")?.match(/[0-9a-f]{8}-[0-9a-f-]{27}/i)?.[0] ||
        undefined;
      const label = t.getAttribute("aria-label") ?? "";
      const id = isCollection ? `collection:${index}` : mediaId ?? (label ? `title:${label}` : `slot:${index}`);
      const kind = t.querySelector("flow-scene-tile")
        ? ("scene" as const)
        : t.querySelector("flow-video-tile")
          ? ("video" as const)
          : t.querySelector("flow-image-tile")
            ? ("image" as const)
            : ("other" as const);
      const text = (t as HTMLElement).innerText ?? "";
      const progress = text.match(/\d+%/)?.[0];
      const errEl = t.querySelector("flow-error-tile") as HTMLElement | null;
      const isError = Boolean(errEl);
      const errorText = errEl
        ? ((errEl.querySelector(".error-message-text") as HTMLElement | null)?.innerText || errEl.innerText)
            .replace(/\s+/g, " ")
            .trim()
        : undefined;
      const hasThumb = Boolean(t.querySelector('img[alt="Generated video thumbnail"], video, img[data-media-id]'));
      const busy = Boolean(progress) || (kind === "video" && !hasThumb && !isError);
      const isUpload = /^(fm|ffm)-/i.test(label);
      const taggedJobId = t.getAttribute("data-ffm-job") || undefined;
      return {
        index,
        id,
        mediaId,
        label,
        kind,
        busy,
        progress,
        isError,
        errorText,
        taggedJobId,
        isUpload,
        isCollection,
      };
    });
  });
}

// Tags a newly appearing top tile in the DOM with data-ffm-job so concurrent jobs stay unambiguously correlated.
export async function tagNewTopTile(
  page: Page,
  jobId: string,
  knownIds: Set<string>,
  variants: number,
  timeoutMs = 5000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  const knownArr = [...knownIds];
  while (Date.now() < deadline) {
    const tagged = await page.evaluate(
      ({ jobId, knownArr, variants }) => {
        const known = new Set(knownArr);
        const tiles = [...document.querySelectorAll("flow-grid-tile-container")];
        let count = 0;
        for (const t of tiles) {
          if (t.querySelector("flow-collection-tile")) continue;
          const existingTag = t.getAttribute("data-ffm-job");
          if (existingTag === jobId) {
            count++;
            continue;
          }
          if (existingTag) continue;
          const media = t.querySelector("img[data-media-id], video[data-media-id], img[src], video[src]");
          const mediaId =
            media?.getAttribute("data-media-id") ||
            media?.getAttribute("src")?.match(/[0-9a-f]{8}-[0-9a-f-]{27}/i)?.[0];
          const label = t.getAttribute("aria-label") ?? "";
          if (/^(fm|ffm)-/i.test(label)) continue;
          const id = mediaId ?? (label ? `title:${label}` : "");
          if (id && known.has(id)) break;
          // New tile above known baseline!
          t.setAttribute("data-ffm-job", jobId);
          count++;
          if (count >= variants) break;
        }
        return count;
      },
      { jobId, knownArr, variants },
    );
    if (tagged >= variants) return tagged;
    await page.waitForTimeout(150);
  }
  return 0;
}

export function locateTile(page: Page, idOrTitle: string): Locator {
  if (idOrTitle.startsWith("title:")) {
    const title = idOrTitle.slice(6).replace(/"/g, '\\"');
    return page.locator(`flow-grid-tile-container[aria-label="${title}"]`).first();
  }
  return page
    .locator(
      `flow-grid-tile-container:has([data-media-id="${idOrTitle}"]), flow-grid-tile-container:has([src*="${idOrTitle}"]), flow-grid-tile-container[aria-label="${idOrTitle.replace(/"/g, '\\"')}"]`,
    )
    .first();
}

async function hoverTileFast(page: Page, tile: Locator): Promise<void> {
  await tile.scrollIntoViewIfNeeded().catch(() => {});
  const box = await tile.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 2 });
  } else {
    await tile.hover();
  }
}

export async function renameTileFast(page: Page, idOrTitle: string, newTitle: string): Promise<boolean> {
  try {
    const tile = locateTile(page, idOrTitle);
    if (!(await tile.count())) return false;
    await hoverTileFast(page, tile);
    const more = tile.getByRole("button", { name: "More options" });
    if (await more.waitFor({ state: "visible", timeout: 2500 }).then(() => true, () => false)) {
      await more.click();
    } else {
      await tile.click({ button: "right" });
    }
    const renameItem = page.getByRole("menuitem", { name: "Rename", exact: true });
    if (!(await renameItem.waitFor({ state: "visible", timeout: 2500 }).then(() => true, () => false))) {
      await page.keyboard.press("Escape").catch(() => {});
      return false;
    }
    await renameItem.click();

    // Wait for inline rename input to take focus, then insertText instantaneously
    await page
      .waitForFunction(() => {
        const a = document.activeElement;
        return Boolean(a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || (a as HTMLElement).isContentEditable));
      }, null, { timeout: 3000 })
      .catch(() => {});

    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(newTitle);
    await page.keyboard.press("Enter");

    await page
      .waitForFunction(
        (expected) => Boolean(document.querySelector(`flow-grid-tile-container[aria-label="${CSS.escape(expected)}"]`)),
        newTitle,
        { timeout: 4000 },
      )
      .catch(() => {});
    return true;
  } catch {
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }
}

export async function retryErrorTileFast(page: Page, tileIndex?: number): Promise<boolean> {
  const tile =
    tileIndex !== undefined
      ? page.locator("flow-grid-tile-container").nth(tileIndex)
      : page.locator("flow-grid-tile-container:has(flow-error-tile)").first();
  if (!(await tile.count())) return false;
  await hoverTileFast(page, tile);
  const retryBtn = tile.getByRole("button", { name: "Retry" });
  if (!(await retryBtn.waitFor({ state: "visible", timeout: 2500 }).then(() => true, () => false))) return false;
  await retryBtn.click({ timeout: 5000 });
  await scrollToTopFast(page);
  return true;
}

function snapshotDownloadFolders(): Set<string> {
  const seen = new Set<string>();
  for (const dir of [DOWNLOAD_DIR, SYSTEM_DOWNLOADS]) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) seen.add(`${dir}/${f}`);
  }
  return seen;
}

async function pollFallbackDownload(before: Set<string>, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let stable: { path: string; size: number } | undefined;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    for (const dir of [DOWNLOAD_DIR, SYSTEM_DOWNLOADS]) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        if (before.has(`${dir}/${f}`) || f.endsWith(".crdownload") || f.startsWith(".")) continue;
        const full = join(dir, f);
        const size = statSync(full).size;
        if (stable?.path === full && stable.size === size && size > 0) return full;
        stable = { path: full, size };
      }
    }
  }
  throw new Error("Flow started the download but no file arrived.");
}

// Download GUIDs already owned by a waiter, so concurrent downloads never steal each other's file.
const claimedDownloads = new Set<string>();

// Event-driven download via CDP Browser.downloadWillBegin + Browser.downloadProgress.
// Calls `onStarted` as soon as the download begins so uiLock can be released while large files stream.
export async function downloadTileFast(
  page: Page,
  idOrTitle: string,
  targetStem: string,
  quality: DownloadQuality = "original",
  onStarted?: () => void,
): Promise<string[]> {
  // Shared browser-target session: (re)asserts allowAndName into DOWNLOAD_DIR and is never detached here,
  // so Chrome can never fall back to its own Save As dialog mid-download.
  const cdp = await getDownloadSession();
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      onStarted?.();
    }
  };

  let targetGuid: string | undefined;
  let armed = false;
  let resolveDone!: (filePath: string) => void;
  let rejectDone!: (err: Error) => void;
  const cdpDone = new Promise<string>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });
  const onWillBegin = (ev: { guid: string }) => {
    if (!armed || targetGuid || claimedDownloads.has(ev.guid)) return;
    targetGuid = ev.guid;
    claimedDownloads.add(ev.guid);
    releaseOnce();
  };
  const onProgress = (ev: { guid: string; state: string; filePath?: string }) => {
    if (!targetGuid || ev.guid !== targetGuid) return;
    if (ev.state === "completed") {
      resolveDone(ev.filePath || join(DOWNLOAD_DIR, ev.guid));
    } else if (ev.state === "canceled") {
      rejectDone(new Error("Chrome canceled the Flow download."));
    }
  };
  cdp.on("Browser.downloadWillBegin", onWillBegin);
  cdp.on("Browser.downloadProgress", onProgress);

  try {
    const beforeFiles = snapshotDownloadFolders();

    let lastErr: unknown;
    let menuTriggered = false;
    for (let attempt = 0; attempt < 3 && !menuTriggered; attempt++) {
      try {
        const tile = locateTile(page, idOrTitle);
        await tile.waitFor({ state: "visible", timeout: 12_000 });
        await hoverTileFast(page, tile);
        const more = tile.getByRole("button", { name: "More options" });
        if (await more.waitFor({ state: "visible", timeout: 2500 }).then(() => true, () => false)) {
          await more.click();
        } else {
          await tile.click({ button: "right" });
        }

        const dlItem = page.getByRole("menuitem", { name: "Download", exact: true });
        if (!(await dlItem.waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false))) {
          const offered = await page
            .locator('[role="menuitem"]')
            .evaluateAll((ms) => ms.map((m) => (m.textContent ?? "").replace(/\s+/g, " ").trim()));
          throw new Error(offered.length ? `Tile menu has no Download item (offered: ${offered.join(" | ")})` : "Tile menu did not open.");
        }
        armed = true;
        await dlItem.click({ timeout: 5000 });

        const original = page.getByRole("menuitem", { name: /original/i }).first();
        if (await original.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false)) {
          const enabledItems = page.locator('[role="menuitem"]:not([aria-disabled="true"]):not([disabled])');
          let wanted = original;
          if (quality === "4k") {
            const fourK = enabledItems.filter({ hasText: /\b4k\b/i }).first();
            const anyUpscaled = enabledItems.filter({ hasText: /upscaled/i }).last();
            if (await fourK.isVisible().catch(() => false)) wanted = fourK;
            else if (await anyUpscaled.isVisible().catch(() => false)) wanted = anyUpscaled;
          } else if (quality === "2k") {
            const twoK = enabledItems.filter({ hasText: /\b2k\b/i }).first();
            const anyUpscaled = enabledItems.filter({ hasText: /upscaled/i }).first();
            if (await twoK.isVisible().catch(() => false)) wanted = twoK;
            else if (await anyUpscaled.isVisible().catch(() => false)) wanted = anyUpscaled;
          } else if (quality === "upscaled") {
            const upscaled = enabledItems.filter({ hasText: /upscaled/i }).first();
            if (await upscaled.isVisible().catch(() => false)) wanted = upscaled;
          }
          await wanted.click();
        }
        menuTriggered = true;
      } catch (err) {
        lastErr = err;
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(300);
      }
    }
    if (!menuTriggered) throw lastErr;

    await page.keyboard.press("Escape").catch(() => {});
    await scrollToTopFast(page);

    const isUpscale = quality !== "original";
    const timeoutMs = isUpscale ? 600_000 : 180_000;
    // Wait up to 2s for downloadWillBegin so we can release uiLock immediately; if upscaling, release immediately too.
    if (isUpscale) {
      releaseOnce();
    } else {
      await Promise.race([
        new Promise<void>((r) => {
          const check = setInterval(() => {
            if (released) {
              clearInterval(check);
              r();
            }
          }, 50);
          setTimeout(() => {
            clearInterval(check);
            r();
          }, 2000);
        }),
      ]);
      releaseOnce();
    }

    const file = await Promise.race([
      cdpDone,
      pollFallbackDownload(beforeFiles, timeoutMs),
    ]);

    const ext = extensionOf(file);
    if (ext === ".zip") {
      return await unpackTakes(file, targetStem);
    }
    const target = `${targetStem}${ext}`;
    moveFile(file, target);
    return [target];
  } finally {
    releaseOnce();
    cdp.off("Browser.downloadWillBegin", onWillBegin);
    cdp.off("Browser.downloadProgress", onProgress);
    if (targetGuid) claimedDownloads.delete(targetGuid);
  }
}

// Fast grid scanner: walks virtualized .page-container with ~80ms step settle instead of 700ms.
export async function scanGridFast(page: Page, stopAt?: (assets: FlowAsset[]) => boolean): Promise<FlowAsset[]> {
  await ensureProjectGridFast(page);
  const seen = new Map<string, FlowAsset>();
  for (let step = 0; step < 200; step++) {
    const tiles = await snapshotGrid(page);
    for (const t of tiles) {
      if (!t.label || t.isCollection || t.isError) continue;
      if (t.kind === "other") continue;
      const existing = seen.get(t.label);
      const id = t.mediaId ?? (t.label ? `title:${t.label}` : undefined);
      if (!existing) seen.set(t.label, { name: t.label, kind: t.kind, id });
      else if (!existing.id && id) existing.id = id;
    }
    if (stopAt?.([...seen.values()])) break;

    const moved = await page.evaluate(() => {
      const el = document.querySelector(".page-container");
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop = before + el.clientHeight * 0.85;
      return el.scrollTop > before;
    });
    if (!moved) break;
    await page.waitForTimeout(100);
  }
  return [...seen.values()];
}

export async function createProjectFast(title?: string): Promise<{ id: string; url: string; title: string }> {
  const page = await getFlowPage();
  await page.goto(inEnglish("https://flow.google.com/"), { waitUntil: "domcontentloaded" });
  const btn = page.getByRole("button", { name: /new project/i }).first();
  // The home page opens on "Quick Flows"; "New project" may sit behind its "Projects" tab.
  const tab = page.getByRole("tab", { name: /projects/i }).first();
  await btn.or(tab).first().waitFor({ state: "visible", timeout: 25_000 }).catch(() => {});
  if (!(await btn.isVisible()) && (await tab.isVisible())) await tab.click();
  await btn.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {
    throw new Error('Flow home page has no "New project" button. Ensure the Flow window is signed in.');
  });
  await btn.click();
  await page.waitForURL(/\/project\/[0-9a-f-]{36}/i, { timeout: 25_000 });
  const id = projectIdFromUrl(page.url())!;
  const nameBox = page.getByRole("textbox", { name: "Editable text" }).first();
  await nameBox.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
  if (title?.trim()) {
    await nameBox.click().catch(() => {});
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(title.trim());
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
  }
  const shown = (await nameBox.inputValue().catch(() => "")) || title || "";
  return { id, url: `https://flow.google.com/project/${id}`, title: shown };
}
