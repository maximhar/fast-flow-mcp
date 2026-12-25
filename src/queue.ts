import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Page } from "playwright-core";
import { OUTPUT_ROOT, getFlowPage } from "./chrome.js";
import {
  applySettingsFast,
  attachAssetFast,
  clearComposerFast,
  createProjectFast,
  downloadTileFast,
  ensureAgentOffFast,
  ensureDirectModeFast,
  ensureProjectGridFast,
  getFlowState,
  invalidateUploadCache,
  isPolicyError,
  renameTileFast,
  resolveOrUploadAsset,
  retryErrorTileFast,
  scanGridFast,
  setPromptFast,
  snapshotGrid,
  tagNewTopTile,
  type AspectRatio,
  type DownloadQuality,
  type FlowAsset,
  type MediaKind,
  type Resolution,
  type ThinkingLevel,
  type TileSnapshot,
} from "./driver.js";

export type JobStatus = "queued" | "submitting" | "rendering" | "downloading" | "done" | "failed" | "cancelled";

export interface SceneInput {
  prompt: string;
  type: MediaKind;
  max_credits: number;
  duration?: number;
  resolution?: Resolution;
  thinking_level?: ThinkingLevel;
  model?: string;
  aspect_ratio?: AspectRatio;
  variants?: number;
  first_frame?: string;
  first_frame_at?: number;
  last_frame?: string;
  reference_images?: string[];
  chain_previous?: boolean;
  reference_previous?: boolean;
  download_quality?: DownloadQuality;
  retries?: number;
  on_screen_text?: boolean;
  rename?: boolean;
}

export interface JobTimings {
  uiWaitMs?: number;
  submitMs?: number;
  renderMs?: number;
  downloadMs?: number;
  totalMs?: number;
}

export interface Job {
  id: string;
  status: JobStatus;
  project: string;
  outputDir: string;
  fileStem: string;
  params: SceneInput;
  dependsOn?: string;
  dependsMode?: "chain" | "reference";
  files: string[];
  credits?: number;
  progress?: string;
  note?: string;
  error?: string;
  attempts: number;
  timings: JobTimings;
  createdAt: string;
  finishedAt?: string;
}

interface ActiveRender {
  job: Job;
  kind: MediaKind;
  variants: number;
  retriesLeft: number;
  retrying?: boolean;
  deadline: number;
  renderStartedAt: number;
  promptSnippet: string;
  claimedIds: string[];
  // For id-less video tiles ("title:..."), require 2 ticks with the same title so Flow's auto-rename settles.
  settlingTitle?: { id: string; ticks: number };
}

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async acquire(): Promise<() => void> {
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => (release = r));
    await prev;
    let done = false;
    return () => {
      if (!done) {
        done = true;
        release();
      }
    };
  }
}

export const projectDir = (project: string) => resolve(OUTPUT_ROOT, project.replace(/[^\w.-]+/g, "_"));

const IMAGE_TIMEOUT_MS = 3 * 60_000;
const VIDEO_TIMEOUT_MS = 12 * 60_000;
const MONITOR_INTERVAL_MS = 800;

export class FlowManager {
  readonly concurrency: number;
  readonly pauseMs: number;
  private jobs = new Map<string, Job>();
  private active = new Map<string, ActiveRender>();
  private claimedGlobal = new Set<string>();
  private baselineIds = new Set<string>();
  private uiLock = new AsyncMutex();
  private pumping = false;
  private monitorTimer: NodeJS.Timeout | null = null;
  private lastSubmitAt = 0;

  constructor(opts?: { concurrency?: number; pauseMs?: number }) {
    this.concurrency = Math.max(1, Math.min(6, opts?.concurrency ?? Number(process.env.FLOW_CONCURRENCY ?? 3)));
    this.pauseMs = Math.max(0, opts?.pauseMs ?? Number(process.env.FLOW_PAUSE_MS ?? 0));
  }

  get activeCount(): number {
    return this.list().filter((j) => j.status === "submitting" || j.status === "rendering" || j.status === "downloading").length;
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  view(j: Job) {
    return {
      id: j.id,
      status: j.status,
      project: j.outputDir,
      scene: j.fileStem,
      type: j.params.type,
      credits: j.credits,
      progress: j.progress,
      files: j.files,
      note: j.note,
      error: j.error,
      timings: j.timings,
    };
  }

  async status(detailed = false) {
    const busy = this.activeCount > 0;
    const flow = await this.uiLock.run(() => getFlowState(detailed && !busy));
    return {
      flow,
      concurrency: this.concurrency,
      pause_ms: this.pauseMs,
      output_root: OUTPUT_ROOT,
      active_count: this.activeCount,
      jobs: this.list().map((j) => this.view(j)),
    };
  }

  enqueue(project: string, scenes: SceneInput[]): { output_dir: string; jobs: ReturnType<FlowManager["view"]>[] } {
    const badChain = scenes.findIndex((s, i) => s.chain_previous && (i === 0 || s.first_frame || s.type === "image"));
    if (badChain >= 0) {
      throw new Error(`Scene ${badChain + 1}: chain_previous requires a preceding video scene and cannot be combined with first_frame.`);
    }
    const badRef = scenes.findIndex((s, i) => s.reference_previous && i === 0);
    if (badRef >= 0) throw new Error("Scene 1 cannot use reference_previous.");

    const outDir = projectDir(project);
    const onDisk = existsSync(outDir) ? readdirSync(outDir).map((f) => Number(f.match(/^scene-(\d+)/)?.[1] ?? 0)) : [];
    const inQueue = this.list()
      .filter((j) => j.outputDir === outDir)
      .map((j) => Number(j.fileStem.match(/\d+/)?.[0] ?? 0));
    const offset = Math.max(0, ...onDisk, ...inQueue);

    const created: Job[] = [];
    for (const [i, raw] of scenes.entries()) {
      const noText = raw.type !== "image" && !raw.on_screen_text;
      const prompt = noText
        ? `NO SUBTITLES, NO CAPTIONS, NO TEXT OF ANY KIND ON SCREEN. ${raw.prompt.trim().replace(/\.?$/, ".")} NO TEXT ON SCREEN: never add subtitles, captions, titles, words or letters anywhere in the picture.`
        : raw.prompt.trim();

      const job: Job = {
        id: randomUUID().slice(0, 8),
        status: "queued",
        project,
        outputDir: outDir,
        fileStem: `scene-${String(offset + i + 1).padStart(2, "0")}`,
        params: { ...raw, prompt },
        dependsOn: raw.chain_previous ? created[i - 1].id : raw.reference_previous ? created[i - 1].id : undefined,
        dependsMode: raw.chain_previous ? "chain" : raw.reference_previous ? "reference" : undefined,
        files: [],
        attempts: 0,
        timings: {},
        createdAt: new Date().toISOString(),
      };
      this.jobs.set(job.id, job);
      created.push(job);
    }

    void this.pump();
    return { output_dir: outDir, jobs: created.map((j) => this.view(j)) };
  }

  cancel(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`No job with id "${id}".`);
    if (job.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
    }
    return job;
  }

  retry(ids?: string[]): Job[] {
    const targets = ids ?? this.list().filter((j) => j.status === "failed" || j.status === "cancelled").map((j) => j.id);
    const requeued: Job[] = [];
    for (const id of targets) {
      const job = this.jobs.get(id);
      if (job && (job.status === "failed" || job.status === "cancelled")) {
        job.status = "queued";
        job.error = undefined;
        job.finishedAt = undefined;
        job.progress = undefined;
        requeued.push(job);
      }
    }
    if (!requeued.length) throw new Error("No failed or cancelled jobs to retry.");
    void this.pump();
    return requeued;
  }

  async wait(jobIds?: string[], timeoutSeconds = 40) {
    const pick = () => (jobIds?.length ? jobIds.map((id) => this.jobs.get(id)).filter((j): j is Job => Boolean(j)) : this.list());
    const deadline = Date.now() + Math.min(timeoutSeconds, 40) * 1000;
    const isOpen = (j: Job) => j.status === "queued" || j.status === "submitting" || j.status === "rendering" || j.status === "downloading";

    while (Date.now() < deadline && pick().some(isOpen)) {
      await new Promise((r) => setTimeout(r, 500));
    }
    const jobs = pick();
    return {
      finished: jobs.every((j) => !isOpen(j)),
      active_count: this.activeCount,
      jobs: jobs.map((j) => this.view(j)),
    };
  }

  async listAssets(kind?: FlowAsset["kind"]): Promise<FlowAsset[]> {
    if (this.activeCount > 0) throw new Error("Generations are active; wait for them to finish before scanning the whole grid.");
    return this.uiLock.run(async () => {
      const page = await getFlowPage();
      const assets = await scanGridFast(page);
      return assets.filter((a) => !kind || a.kind === kind);
    });
  }

  async downloadExisting(project: string, names: string[], quality: DownloadQuality = "original"): Promise<{ dir: string; files: string[] }> {
    if (this.activeCount > 0) throw new Error("Generations are active; wait for them to finish before downloading existing assets.");
    const dir = projectDir(project);
    mkdirSync(dir, { recursive: true });
    let next = Math.max(0, ...readdirSync(dir).map((f) => Number(f.match(/^clip-(\d+)/)?.[1] ?? 0))) + 1;
    const files: string[] = [];

    for (const name of names) {
      const saved = await this.uiLock.run(async () => {
        const page = await getFlowPage();
        const matches = (a: FlowAsset) => a.name.toLowerCase().startsWith(name.toLowerCase());
        const found = (await scanGridFast(page, (arr) => arr.some(matches))).find(matches);
        if (!found) throw new Error(`No asset whose title starts with "${name}".`);
        const stem = join(dir, `clip-${String(next++).padStart(2, "0")}`);
        return downloadTileFast(page, found.id ?? `title:${found.name}`, stem, quality);
      });
      files.push(...saved);
    }
    return { dir, files };
  }

  async newProject(title?: string) {
    if (this.activeCount > 0) throw new Error("Generations are active; wait for them to finish before creating a project.");
    return this.uiLock.run(() => createProjectFast(title));
  }

  // Schedules ready jobs up to `concurrency` in parallel!
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const inFlight = this.list().filter((j) => j.status === "submitting" || j.status === "rendering" || j.status === "downloading").length;
        if (inFlight >= this.concurrency) break;

        // Fail any queued job whose dependency failed/cancelled
        for (const j of this.list()) {
          if (j.status !== "queued" || !j.dependsOn) continue;
          const dep = this.jobs.get(j.dependsOn);
          if (dep && (dep.status === "failed" || dep.status === "cancelled")) {
            j.status = "failed";
            j.error = `Skipped because preceding scene (${dep.fileStem}) ${dep.status}.`;
            j.finishedAt = new Date().toISOString();
          }
        }

        const next = this.list().find((j) => {
          if (j.status !== "queued") return false;
          if (!j.dependsOn) return true;
          const dep = this.jobs.get(j.dependsOn);
          return dep?.status === "done";
        });
        if (!next) break;

        if (this.pauseMs > 0 && this.lastSubmitAt > 0) {
          const wait = this.lastSubmitAt + this.pauseMs - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        }

        next.status = "submitting";
        next.attempts++;
        void this.submitOne(next);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async submitOne(job: Job): Promise<void> {
    const t0 = Date.now();
    try {
      // Resolve dependency inputs (chain_previous / reference_previous) before taking uiLock
      if (job.dependsOn) {
        const dep = this.jobs.get(job.dependsOn);
        if (job.dependsMode === "chain") {
          const clip = dep?.files.find((f) => /\.(mp4|webm|mov)$/i.test(f));
          if (!clip) throw new Error(`chain_previous: preceding scene (${dep?.fileStem}) produced no video.`);
          job.params.first_frame = clip;
        } else if (job.dependsMode === "reference") {
          const img = dep?.files.find((f) => /\.(jpe?g|png|webp)$/i.test(f));
          if (!img) throw new Error(`reference_previous: preceding scene (${dep?.fileStem}) produced no image.`);
          job.params.reference_images = [img, ...(job.params.reference_images ?? [])].slice(0, 3);
        }
      }

      await this.uiLock.run(async () => {
        const uiStart = Date.now();
        job.timings.uiWaitMs = uiStart - t0;
        const state = await getFlowState(false);
        if (!state.signedIn || !state.inProject) throw new Error(state.hint || "Flow is not ready.");
        const page = await getFlowPage();
        const projectId = await ensureProjectGridFast(page);
        await ensureAgentOffFast(page);
        await clearComposerFast(page);

        const s = job.params;
        const framesMode = s.type === "video" && Boolean(s.first_frame || s.last_frame);
        const variants = s.variants ?? 1;

        job.progress = "configuring";
        await ensureDirectModeFast(page, s.type, framesMode);
        const cost = await applySettingsFast(page, {
          type: s.type,
          model: s.model,
          aspect_ratio: s.aspect_ratio,
          duration: s.duration,
          resolution: s.resolution,
          thinking_level: s.thinking_level,
          variants,
          framesMode,
        });
        job.credits = cost;
        if (cost > s.max_credits) {
          throw new Error(
            `Flow quotes ${cost} credits, above max_credits=${s.max_credits}. Nothing was generated. Raise max_credits or pick a cheaper model/duration.`,
          );
        }

        // Helper: upload (deduplicated) + attach with automatic cache invalidation if trashed in Flow
        const attachWithRetry = async (openerName: string, exact: boolean, spec: string, frameAt?: "first" | "last" | number) => {
          const opener = page.getByRole("button", { name: openerName, exact });
          let resolved = await resolveOrUploadAsset(page, projectId, spec, frameAt);
          try {
            await attachAssetFast(page, opener, resolved.assetName);
          } catch (err) {
            if (resolved.cacheHit && resolved.hash) {
              // Asset may have been deleted in Flow; invalidate cache and re-upload once.
              invalidateUploadCache(projectId, resolved.hash, resolved.assetName);
              resolved = await resolveOrUploadAsset(page, projectId, spec, frameAt);
              await attachAssetFast(page, opener, resolved.assetName);
            } else {
              throw err;
            }
          }
        };

        if (s.first_frame) {
          job.progress = "attaching start frame";
          await attachWithRetry("Start", true, s.first_frame, s.first_frame_at ?? "last");
        }
        if (s.last_frame) {
          job.progress = "attaching end frame";
          await attachWithRetry("End", true, s.last_frame, "first");
        }

        if (framesMode && s.reference_images?.length) {
          job.note = `first/last frames set; skipped ${s.reference_images.length} reference image(s) (Flow composer allows one or the other)`;
        } else if (s.reference_images?.length) {
          for (const [k, ref] of s.reference_images.entries()) {
            job.progress = `attaching reference ${k + 1}/${s.reference_images.length}`;
            await attachWithRetry("Add ingredients to the prompt box", false, ref);
          }
        }

        job.progress = "submitting";
        await setPromptFast(page, s.prompt);

        // Snapshot existing tiles before clicking Start generation
        const beforeTiles = await snapshotGrid(page);
        if (this.active.size === 0) {
          this.baselineIds.clear();
          this.claimedGlobal.clear();
        }
        for (const t of beforeTiles) {
          if (!t.busy && !t.isUpload && !t.isCollection && !t.isError && t.id && !t.id.startsWith("slot:")) {
            this.baselineIds.add(t.id);
          }
        }
        const knownNow = new Set<string>([...this.baselineIds, ...this.claimedGlobal]);
        for (const t of beforeTiles) {
          if (t.id) knownNow.add(t.id);
        }

        await page.getByRole("button", { name: "Start generation" }).click();
        this.lastSubmitAt = Date.now();

        // Tag the new tile(s) as soon as Flow inserts them at the top of the grid
        await tagNewTopTile(page, job.id, knownNow, variants, 3500);
        job.timings.submitMs = Date.now() - (t0 + (job.timings.uiWaitMs ?? 0));
      });

      job.status = "rendering";
      job.progress = "0%";

      const variants = job.params.variants ?? 1;
      const timeoutMs = job.params.type === "image" ? IMAGE_TIMEOUT_MS : VIDEO_TIMEOUT_MS;
      this.active.set(job.id, {
        job,
        kind: job.params.type,
        variants,
        retriesLeft: job.params.retries ?? 1,
        deadline: Date.now() + timeoutMs,
        renderStartedAt: Date.now(),
        promptSnippet: job.params.prompt.toLowerCase().slice(0, 40),
        claimedIds: [],
      });

      this.ensureMonitor();
      void this.pump();
    } catch (err) {
      job.status = "failed";
      job.error = err instanceof Error ? err.message : String(err);
      job.finishedAt = new Date().toISOString();
      job.timings.totalMs = Date.now() - t0;
      void this.pump();
    }
  }

  private ensureMonitor(): void {
    if (this.monitorTimer || this.active.size === 0) return;
    this.monitorTimer = setTimeout(() => {
      this.monitorTimer = null;
      void this.monitorTick();
    }, MONITOR_INTERVAL_MS);
  }

  private async monitorTick(): Promise<void> {
    if (this.active.size === 0) return;
    try {
      const page = await getFlowPage();
      const tiles = await snapshotGrid(page);
      this.reconcileTiles(page, tiles);
    } catch {
      // Transient CDP glitch; next tick will retry
    } finally {
      if (this.active.size > 0) this.ensureMonitor();
    }
  }

  private reconcileTiles(page: Page, tiles: TileSnapshot[]): void {
    const now = Date.now();
    const activeList = [...this.active.values()];

    // 1. Update progress percentages from busy tiles
    for (const ar of activeList) {
      const taggedBusy = tiles.filter((t) => t.taggedJobId === ar.job.id && t.busy);
      if (taggedBusy.length) {
        ar.job.progress = taggedBusy.map((t) => t.progress ?? "rendering").join(", ");
      } else {
        const kindBusy = tiles.filter((t) => t.busy && (t.kind === ar.kind || t.kind === "other"));
        if (kindBusy.length) {
          ar.job.progress = kindBusy.map((t) => t.progress ?? "rendering").slice(0, ar.variants).join(", ");
        }
      }
    }

    // 2. Match newly completed tiles (not busy, not error, not upload, not baseline, not already claimed)
    const freshFinished = tiles.filter(
      (t) =>
        !t.busy &&
        !t.isError &&
        !t.isUpload &&
        !t.isCollection &&
        t.id &&
        !t.id.startsWith("slot:") &&
        !this.baselineIds.has(t.id) &&
        !this.claimedGlobal.has(t.id),
    );

    for (const tile of freshFinished) {
      const owner = this.findOwnerForTile(tile, activeList);
      if (!owner) continue;

      // Video tiles without mediaId are tracked by title; wait 2 ticks (~1.6s) so Flow's post-finish title stabilizes
      if (tile.id.startsWith("title:")) {
        if (owner.settlingTitle?.id === tile.id) {
          owner.settlingTitle.ticks++;
        } else {
          owner.settlingTitle = { id: tile.id, ticks: 1 };
        }
        if (owner.settlingTitle.ticks < 2) {
          owner.job.progress = "finishing";
          continue;
        }
        owner.settlingTitle = undefined;
      }

      this.claimedGlobal.add(tile.id);
      owner.claimedIds.push(tile.id);

      if (owner.claimedIds.length >= owner.variants) {
        this.active.delete(owner.job.id);
        owner.job.timings.renderMs = now - owner.renderStartedAt;
        owner.job.status = "downloading";
        owner.job.progress = "downloading";
        void this.finalizeDownload(owner.job, owner.claimedIds);
      }
    }

    // 3. Detect new error tiles above baseline
    const newErrors: TileSnapshot[] = [];
    for (const t of tiles) {
      if (!t.isUpload && !t.isCollection && t.id && this.baselineIds.has(t.id)) break;
      if (t.isError) newErrors.push(t);
    }
    if (newErrors.length) {
      for (const errTile of newErrors) {
        const owner =
          activeList.find((a) => errTile.taggedJobId && a.job.id === errTile.taggedJobId) ??
          activeList.find((a) => !tiles.some((t) => t.taggedJobId === a.job.id && t.busy));
        if (!owner) continue;
        if (owner.retrying) continue;
        const reason = errTile.errorText || "Flow reported a generation failure.";
        if (isPolicyError(reason)) {
          this.active.delete(owner.job.id);
          owner.job.status = "failed";
          owner.job.error = `Policy refusal: "${reason}" (nothing charged).`;
          owner.job.finishedAt = new Date().toISOString();
          void this.pump();
        } else if (owner.retriesLeft > 0) {
          owner.retriesLeft--;
          owner.retrying = true;
          owner.job.progress = "retrying failed tile";
          void this.uiLock
            .run(() => retryErrorTileFast(page, errTile.index))
            .finally(() => {
              owner.retrying = false;
            });
        } else {
          this.active.delete(owner.job.id);
          owner.job.status = "failed";
          owner.job.error = `Flow failed: "${reason}" (nothing charged).`;
          owner.job.finishedAt = new Date().toISOString();
          void this.pump();
        }
      }
    }

    // 4. Timeouts
    for (const ar of [...this.active.values()]) {
      if (now > ar.deadline) {
        this.active.delete(ar.job.id);
        ar.job.status = "failed";
        ar.job.error = `Timed out waiting for Flow to finish rendering.`;
        ar.job.finishedAt = new Date().toISOString();
        void this.pump();
      }
    }
  }

  private findOwnerForTile(tile: TileSnapshot, activeList: ActiveRender[]): ActiveRender | undefined {
    const eligible = activeList.filter((a) => a.claimedIds.length < a.variants && a.kind === tile.kind);
    if (!eligible.length) return undefined;

    // 1. Exact DOM tag match from submission
    if (tile.taggedJobId) {
      const byTag = eligible.find((a) => a.job.id === tile.taggedJobId);
      if (byTag) return byTag;
    }

    // 2. Prompt prefix match (Flow labels new tiles with the prompt text)
    const lowerLabel = tile.label.toLowerCase();
    if (lowerLabel.length >= 8) {
      const byPrompt = eligible.find((a) => a.promptSnippet.startsWith(lowerLabel.slice(0, 20)) || lowerLabel.startsWith(a.promptSnippet.slice(0, 20)));
      if (byPrompt) return byPrompt;
    }

    // 3. Only one active job of this kind
    if (eligible.length === 1) return eligible[0];

    // 4. Oldest active job of this kind (FIFO fallback)
    return eligible.sort((a, b) => a.renderStartedAt - b.renderStartedAt)[0];
  }

  private async finalizeDownload(job: Job, tileIds: string[]): Promise<void> {
    const dlStart = Date.now();
    try {
      mkdirSync(job.outputDir, { recursive: true });
      const savedAll: string[] = [];
      const shouldRename = job.params.rename !== false;

      for (const [i, id] of tileIds.entries()) {
        const label = tileIds.length > 1 ? `${job.fileStem}-v${i + 1}` : job.fileStem;
        const stem = join(job.outputDir, label);
        const newTitle = `${basename(job.outputDir)}-${label}`;

        const release = await this.uiLock.acquire();
        let handle = id;
        try {
          const page = await getFlowPage();
          if (shouldRename) {
            const renamed = await renameTileFast(page, id, newTitle);
            if (renamed) {
              handle = id.startsWith("title:") ? `title:${newTitle}` : id;
              job.note = [job.note, `renamed to ${newTitle}`].filter(Boolean).join(" · ");
            }
          }
          // Releases uiLock as soon as Browser.downloadWillBegin fires!
          const saved = await downloadTileFast(page, handle, stem, job.params.download_quality ?? "original", release);
          savedAll.push(...saved);
        } finally {
          release();
        }
      }

      job.files = savedAll;
      job.status = "done";
      job.progress = undefined;
      job.finishedAt = new Date().toISOString();
      job.timings.downloadMs = Date.now() - dlStart;
      job.timings.totalMs = Date.now() - new Date(job.createdAt).getTime();
    } catch (err) {
      job.status = "failed";
      job.error = err instanceof Error ? err.message : String(err);
      job.progress = undefined;
      job.finishedAt = new Date().toISOString();
    } finally {
      void this.pump();
    }
  }
}
