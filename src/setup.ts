import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CDP_PORT, OUTPUT_ROOT, PROFILE_DIR, cdpUp, closeBrowser, findChromeExecutable, getFlowPage } from "./chrome.js";
import { createProjectFast, getFlowState } from "./driver.js";

const execFileAsync = promisify(execFile);

interface ClientTarget {
  id: string;
  label: string;
  configPath: string;
  key: "mcpServers";
}

function knownClients(): ClientTarget[] {
  const home = homedir();
  const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
  const claudeDesktop =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : process.platform === "win32"
        ? join(appData, "Claude", "claude_desktop_config.json")
        : join(home, ".config", "Claude", "claude_desktop_config.json");

  return [
    { id: "claude-desktop", label: "Claude Desktop", configPath: claudeDesktop, key: "mcpServers" },
    { id: "cursor", label: "Cursor", configPath: join(home, ".cursor", "mcp.json"), key: "mcpServers" },
    { id: "antigravity", label: "Antigravity / Gemini", configPath: join(home, ".gemini", "config", "mcp_config.json"), key: "mcpServers" },
  ];
}

function serverEntry(): { command: string; args: string[] } {
  const distIndex = resolve(dirname(fileURLToPath(import.meta.url)), "index.js").replace(/\\/g, "/");
  // When run from an npx temporary cache, point MCP clients to npx so the path stays valid after cache cleanup.
  if (/[/\\]_npx[/\\]/i.test(distIndex)) {
    return { command: "npx", args: ["-y", "github:maximhar/fast-flow-mcp"] };
  }
  return { command: "node", args: [distIndex] };
}

function installIntoJsonConfig(configPath: string, entry: { command: string; args: string[] }): void {
  mkdirSync(dirname(configPath), { recursive: true });
  let parsed: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8").trim();
    if (raw) parsed = JSON.parse(raw) as Record<string, unknown>;
  }
  const servers = (parsed.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {}) as Record<string, unknown>;
  servers["fast-flow"] = entry;
  parsed.mcpServers = servers;
  writeFileSync(configPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
}

async function hasFfmpeg(): Promise<boolean> {
  try {
    await execFileAsync("ffmpeg", ["-version"], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function runSetup(argv: string[]): Promise<void> {
  const checkOnly = argv.includes("--check");
  const installArgIdx = argv.indexOf("--install");
  const installTarget = installArgIdx >= 0 ? argv[installArgIdx + 1] : undefined;
  const autoProject = !argv.includes("--no-project");

  console.log("\n=== fast-flow-mcp setup ===\n");

  // 1. Node version
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  console.log(`[${nodeMajor >= 20 ? "OK" : "WARN"}] Node.js v${process.versions.node}${nodeMajor < 20 ? " (Node 20+ recommended)" : ""}`);

  // 2. Chrome
  const chrome = findChromeExecutable();
  if (!chrome) {
    console.error("[FAIL] Google Chrome not found. Install Chrome or set FLOW_CHROME_PATH.");
    process.exitCode = 1;
    return;
  }
  console.log(`[OK] Chrome: ${chrome}`);

  // 3. Optional ffmpeg
  const ffmpeg = await hasFfmpeg();
  console.log(
    ffmpeg
      ? "[OK] ffmpeg found (video-to-frame chaining enabled)"
      : "[INFO] ffmpeg not found (optional — only needed to pass .mp4 files as first_frame/last_frame)",
  );

  console.log(`[INFO] Chrome profile : ${PROFILE_DIR}`);
  console.log(`[INFO] Output folder  : ${OUTPUT_ROOT}`);
  console.log(`[INFO] CDP port       : ${CDP_PORT}`);

  // 4. Launch/attach Chrome & verify Flow login + project
  const alreadyRunning = await cdpUp();
  if (!alreadyRunning && checkOnly) {
    console.log(`[WARN] Flow Chrome is not running on port ${CDP_PORT}. Run \`fast-flow-mcp setup\` (without --check) to launch and sign in.`);
  } else {
    console.log(alreadyRunning ? "\nConnecting to running Flow Chrome..." : "\nLaunching dedicated Flow Chrome window...");
    await getFlowPage();
    let state = await getFlowState(false);

    if (!state.signedIn) {
      if (checkOnly) {
        console.log("[WARN] Not signed in to Google Flow yet. Run `fast-flow-mcp setup` to sign in.");
      } else {
        console.log("\n-> Sign in to Google in the Flow Chrome window that just opened.");
        console.log("   Waiting automatically for sign-in (press Ctrl+C to cancel)...");
        const deadline = Date.now() + 5 * 60_000;
        while (!state.signedIn && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1500));
          state = await getFlowState(false).catch(() => state);
        }
        if (!state.signedIn) {
          console.error("[FAIL] Timed out waiting for Google sign-in.");
          await closeBrowser();
          process.exitCode = 1;
          return;
        }
        console.log("[OK] Signed in to Google Flow!");
      }
    } else {
      console.log("[OK] Signed in to Google Flow");
    }

    if (state.signedIn && !state.inProject && !checkOnly && autoProject) {
      console.log("No Flow project is open yet — creating a starter project automatically...");
      try {
        const proj = await createProjectFast("Fast Flow");
        console.log(`[OK] Created & opened project "${proj.title}" (${proj.url})`);
        state = await getFlowState(false);
      } catch (err) {
        console.log(`[WARN] Could not auto-create project (${err instanceof Error ? err.message : err}). Open any project in the Flow Chrome window.`);
      }
    }

    if (state.inProject) {
      const detailed = await getFlowState(true).catch(() => state);
      console.log(`[OK] Active project : ${detailed.url}`);
      if (detailed.composer) console.log(`[OK] Composer       : ${detailed.composer}`);
      if (detailed.credits_remaining !== undefined) console.log(`[OK] Credits left   : ${detailed.credits_remaining}`);
    }
    await closeBrowser();
  }

  // 5. MCP client registration
  const entry = serverEntry();
  const clients = knownClients();

  if (installTarget) {
    const match = clients.find((c) => c.id === installTarget);
    if (!match) {
      console.error(`Unknown --install target "${installTarget}". Valid: ${clients.map((c) => c.id).join(", ")}`);
      process.exitCode = 1;
      return;
    }
    installIntoJsonConfig(match.configPath, entry);
    console.log(`\n[OK] Registered "fast-flow" in ${match.label}: ${match.configPath}`);
  } else if (!checkOnly && process.stdin.isTTY) {
    const detected = clients.filter((c) => existsSync(dirname(c.configPath)));
    if (detected.length) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        console.log("\nDetected MCP clients on this machine:");
        detected.forEach((c, i) => console.log(`  ${i + 1}. ${c.label} (${c.configPath})`));
        const ans = (await rl.question("Register fast-flow in these clients now? [y/N]: ")).trim().toLowerCase();
        if (ans === "y" || ans === "yes") {
          for (const c of detected) {
            installIntoJsonConfig(c.configPath, entry);
            console.log(`[OK] Updated ${c.label}: ${c.configPath}`);
          }
        }
      } finally {
        rl.close();
      }
    }
  }

  console.log("\n--- MCP Configuration Snippet ---");
  console.log(JSON.stringify({ mcpServers: { "fast-flow": entry } }, null, 2));
  console.log("\nClaude Code one-liner:");
  console.log(`  claude mcp add fast-flow -- ${entry.command} ${entry.args.join(" ")}`);
  console.log("\nSetup complete! Restart your AI client to pick up the `fast-flow` tools.\n");
}
