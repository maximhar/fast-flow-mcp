#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { runCli } from "./cli.js";
import { IMAGE_ASPECT_RATIOS, RESOLUTIONS, THINKING_LEVELS } from "./driver.js";
import { FlowManager } from "./queue.js";

// Unified entrypoint: subcommands run the CLI / setup wizard; no args starts the MCP stdio server.
const cliArgs = process.argv.slice(2);
if (cliArgs.length > 0 && cliArgs[0] !== "--stdio") {
  await runCli(cliArgs);
  process.exit(process.exitCode ?? 0);
}

const manager = new FlowManager();
const server = new McpServer({ name: "fast-flow-mcp", version: "0.1.0" });

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

async function reply(work: Promise<unknown> | unknown): Promise<ToolResult> {
  try {
    const data = await work;
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  } catch (err) {
    return {
      content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }, null, 2) }],
      isError: true,
    };
  }
}

const sceneSchema = z.object({
  prompt: z.string().min(1).describe("Full English prompt describing the shot, action, camera move, lighting, and style."),
  type: z.enum(["video", "image"]).default("video"),
  model: z
    .string()
    .optional()
    .describe("Flow model label, e.g. 'Omni 1.2 Flash', 'Veo 3.1 - Lite', 'Nano Banana 3', 'Nano Banana 2.1'. Images default to newest Nano Banana."),
  aspect_ratio: z
    .enum(IMAGE_ASPECT_RATIOS)
    .optional()
    .describe("Image supports 8:1, 4:1, 21:9, 16:9, 3:2, 4:3, 5:4, 1:8, 1:4, 9:16, 2:3, 3:4, 4:5, 1:1. Video supports 16:9 and 9:16 only."),
  duration: z.number().int().min(3).max(15).optional().describe("Video duration in seconds (Omni 1.2 Flash: 3-15s depending on mode)."),
  resolution: z
    .enum(RESOLUTIONS)
    .optional()
    .describe("Video resolution ('360p'/'720p' for Omni models) or native image resolution ('1k'/'2k' for Nano Banana 3)."),
  thinking_level: z
    .enum(THINKING_LEVELS)
    .optional()
    .describe("Image only (Nano Banana 3 / 2.1): reasoning depth ('low' = quick, 'medium' = balanced, 'high' = extra thorough)."),
  max_credits: z.number().int().min(0).default(25).describe("Hard credit cap: scene aborts before generating if Flow quotes higher."),
  variants: z.number().int().min(1).max(4).optional().describe("Outputs per prompt (default 1)."),
  first_frame: z
    .string()
    .optional()
    .describe("Opening frame: absolute image path (SHA-256 deduplicated), 'asset:<title>', or video path (.mp4/.webm/.mov) to use its last frame."),
  first_frame_at: z.number().min(0).optional().describe("When first_frame is a video, extract the frame at this timestamp (seconds) instead of its end."),
  last_frame: z
    .string()
    .optional()
    .describe("Closing frame: absolute image path (SHA-256 deduplicated), 'asset:<title>', or video path to match its opening frame."),
  reference_images: z
    .array(z.string())
    .max(3)
    .optional()
    .describe("Up to 3 reference images (local paths or 'asset:<title>'). Cannot be combined with first_frame/last_frame on video."),
  chain_previous: z.boolean().optional().describe("Start this video from the preceding scene's final frame (waits for preceding scene)."),
  reference_previous: z.boolean().optional().describe("Attach the preceding scene's output image as a reference."),
  download_quality: z
    .enum(["original", "upscaled", "2k", "4k"])
    .optional()
    .describe("'original' (default, fast), 'upscaled' (1080p video / 2K image), '2k' (2K image), or '4k' (4K upscaled image)."),
  retries: z.number().int().min(0).max(3).default(1).describe("Auto-retries if Flow reports a transient generation error."),
  on_screen_text: z.boolean().optional().describe("Video only: set true if text/signs should appear; default forbids accidental subtitles."),
  rename: z.boolean().default(true).describe("Rename finished tile in Flow to <project>-<scene-NN> (set false to save ~0.5s per clip)."),
});

server.registerTool(
  "flow_status",
  {
    title: "Flow session & queue status",
    description: "Check the Flow Chrome session (signed in, active project, composer settings, optional credit balance) and concurrent job queue.",
    inputSchema: {
      detailed: z.boolean().default(false).describe("true opens the Account panel briefly to read exact credits_remaining."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  ({ detailed }) => reply(manager.status(detailed)),
);

server.registerTool(
  "flow_generate",
  {
    title: "Queue fast concurrent Flow generations",
    description:
      "Queue 1-100 image or video generations. Runs up to FLOW_CONCURRENCY (default 3) concurrently in Flow with instant JS/CDP input, SHA-256 upload deduplication, zero artificial sleeps, and live max_credits protection. Returns job IDs immediately; poll with flow_wait.",
    inputSchema: {
      project: z.string().min(1).describe("Output folder name under FLOW_OUTPUT_DIR (default ~/fast-flow-out)."),
      scenes: z.array(sceneSchema).min(1).max(100),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ project, scenes }) => reply(manager.enqueue(project, scenes)),
);

server.registerTool(
  "flow_wait",
  {
    title: "Wait for Flow jobs",
    description: "Wait up to 40s for queued/active jobs to finish, returning status, file paths, and per-stage timings. Call again until finished is true.",
    inputSchema: {
      job_ids: z.array(z.string()).optional().describe("Specific job IDs to wait on (default: all jobs)."),
      timeout_seconds: z.number().int().min(1).max(40).default(40),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  ({ job_ids, timeout_seconds }) => reply(manager.wait(job_ids, timeout_seconds)),
);

server.registerTool(
  "flow_cancel",
  {
    title: "Cancel a queued Flow job",
    description: "Cancel a job that has not been submitted yet.",
    inputSchema: { job_id: z.string().min(1) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  ({ job_id }) => reply(manager.view(manager.cancel(job_id))),
);

server.registerTool(
  "flow_retry",
  {
    title: "Retry failed or cancelled jobs",
    description: "Re-queue failed or cancelled jobs with their original settings.",
    inputSchema: { job_ids: z.array(z.string()).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ job_ids }) => reply({ jobs: manager.retry(job_ids).map((j) => manager.view(j)) }),
);

server.registerTool(
  "flow_assets",
  {
    title: "List Flow project media",
    description: "Fast-scan the active Flow project grid and list images, videos, and scenes.",
    inputSchema: { kind: z.enum(["image", "video", "scene"]).optional() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  ({ kind }) => reply(manager.listAssets(kind)),
);

server.registerTool(
  "flow_download",
  {
    title: "Download existing Flow project media",
    description: "Download existing project assets by title prefix (0 credits) using CDP event-driven downloads.",
    inputSchema: {
      project: z.string().min(1).describe("Output folder name."),
      assets: z.array(z.string().min(1)).min(1).max(30).describe("Asset titles or prefixes from flow_assets."),
      quality: z.enum(["original", "upscaled", "2k", "4k"]).default("original"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  ({ project, assets, quality }) => reply(manager.downloadExisting(project, assets, quality)),
);

server.registerTool(
  "flow_new_project",
  {
    title: "Create a new Flow project",
    description: "Create and open a new Google Flow project with an optional title.",
    inputSchema: { title: z.string().max(80).optional() },
    annotations: { openWorldHint: true },
  },
  ({ title }) => reply(manager.newProject(title)),
);

await server.connect(new StdioServerTransport());
