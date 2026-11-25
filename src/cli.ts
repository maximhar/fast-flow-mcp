#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { closeBrowser, getFlowPage } from "./chrome.js";
import { FlowManager, type SceneInput } from "./queue.js";
import { runSetup } from "./setup.js";

const HELP = `fast-flow-mcp — Fast local MCP server & CLI for Google Flow

Usage:
  fast-flow-mcp                         Start MCP stdio server (default)
  fast-flow-mcp setup [options]         Guided first-time setup (Chrome login + MCP config)
    --check                             Diagnostics only (non-interactive)
    --install <client>                  Auto-register in: claude-desktop | cursor | antigravity
    --no-project                        Don't auto-create a starter Flow project
  fast-flow-mcp login                   Open the dedicated Flow Chrome window to sign in
  fast-flow-mcp status [--detailed]     Show Flow session, composer state, credits, and queue
  fast-flow-mcp assets [image|video|scene]
                                        List assets in the open Flow project
  fast-flow-mcp download <project> <title...>
                                        Download existing project assets (0 credits)
  fast-flow-mcp new-project [title]     Create and open a new Flow project
  fast-flow-mcp generate <project> '<scenes json>'
                                        Run one or more image/video scenes concurrently

Environment variables:
  FLOW_CONCURRENCY=3      Simultaneous renders in Flow (1-6)
  FLOW_PAUSE_MS=0         Delay between submissions in ms
  FLOW_CDP_PORT=9333      Chrome remote debugging port
  FLOW_PROFILE_DIR        Dedicated Chrome profile directory
  FLOW_OUTPUT_DIR         Output directory for downloaded media
`;

export async function runCli(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(HELP);
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    console.log("0.1.0");
    return;
  }
  if (cmd === "setup" || cmd === "init") {
    await runSetup(rest);
    return;
  }
  if (cmd === "login") {
    const page = await getFlowPage();
    console.log("Flow Chrome is open at:", page.url());
    console.log("Sign in to Google and open (or create) a project in the Flow Chrome window.");
    await closeBrowser();
    return;
  }

  const manager = new FlowManager();
  try {
    if (cmd === "status") {
      const detailed = rest.includes("--detailed");
      console.log(JSON.stringify(await manager.status(detailed), null, 2));
    } else if (cmd === "assets") {
      const kind = rest[0] as "image" | "video" | "scene" | undefined;
      console.log(JSON.stringify(await manager.listAssets(kind), null, 2));
    } else if (cmd === "download") {
      const [project, ...assets] = rest;
      if (!project || !assets.length) throw new Error("Usage: fast-flow-mcp download <project> <title1> [title2...]");
      console.log(JSON.stringify(await manager.downloadExisting(project, assets), null, 2));
    } else if (cmd === "new-project") {
      console.log(JSON.stringify(await manager.newProject(rest.join(" ") || undefined), null, 2));
    } else if (cmd === "generate") {
      const [project, scenesJson] = rest;
      if (!project || !scenesJson) throw new Error("Usage: fast-flow-mcp generate <project> '<scenes json>'");
      const rawScenes = JSON.parse(scenesJson) as Partial<SceneInput>[];
      const scenes: SceneInput[] = rawScenes.map((s) => ({
        prompt: s.prompt ?? "",
        type: s.type ?? "video",
        max_credits: s.max_credits ?? 25,
        ...s,
      }));
      const queued = manager.enqueue(project, scenes);
      console.log("QUEUED:", JSON.stringify(queued, null, 2));
      for (;;) {
        const res = await manager.wait(undefined, 10);
        const summary = res.jobs.map((j) => `${j.scene}:${j.status}${j.progress ? `(${j.progress})` : ""}`).join("  ");
        console.error(`[${new Date().toISOString().slice(11, 19)}] ${summary}`);
        if (res.finished) {
          console.log("RESULT:", JSON.stringify(res, null, 2));
          break;
        }
      }
    } else {
      console.error(`Unknown command: "${cmd}"\n`);
      console.log(HELP);
      process.exitCode = 1;
    }
  } finally {
    await closeBrowser();
  }
}

const isDirect = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirect) {
  await runCli(process.argv.slice(2));
}
