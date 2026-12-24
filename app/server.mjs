#!/usr/bin/env node
/**
 * Model Collab Studio — Local zero-dependency multi-AI chat & projects web app server.
 * Drives your local `claude`, `codex`, and `agy` CLIs on your existing subscriptions.
 * Defaults: Gemini = Carbon (Default Director), ChatGPT = GPT-6.3 Astra, Claude = Fable 5.2.
 * Saves all projects and chats in app/chats.json (viewable, movable, and deletable).
 */

import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const CLOUD_MODE = process.env.CLOUD_MODE === "1" || process.env.CLOUD_MODE === "true";
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
const UPLOADS_DIR = process.env.DATA_DIR ? path.join(DATA_DIR, "uploads") : path.join(ROOT_DIR, "uploads");
const GENERATED_DIR = path.join(UPLOADS_DIR, "generated");
const STORE_PATH = path.join(DATA_DIR, "chats.json");
const GUEST_CHATS_DIR = path.join(DATA_DIR, "guest_chats");
const SHARED_PDFS_DIR = path.join(DATA_DIR, "shared_pdfs");
const SETTINGS_PATH = path.join(DATA_DIR, "settings.json");
const USERS_PATH = path.join(DATA_DIR, "users.json");
const INDEX_HTML_PATH = path.join(__dirname, "index.html");
const PORT = Number(process.env.PORT || 3847);
const HOST_EMAIL = (process.env.HOST_EMAIL || "").trim().toLowerCase();
const DEFAULT_HOST_API_DAILY_LIMIT = Number.isFinite(Number(process.env.DEFAULT_HOST_API_DAILY_LIMIT))
  ? Number(process.env.DEFAULT_HOST_API_DAILY_LIMIT)
  : 25;
const APP_VERSION = "4.4.3";

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

const EXTRA_PATHS = IS_WIN
  ? [
      process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : "",
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "nodejs") : "",
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "nodejs") : "C:\\Program Files\\nodejs",
      path.join(os.homedir(), ".local", "bin"),
      path.join(os.homedir(), ".claude", "local"),
      path.join(os.homedir(), ".claude", "bin"),
      path.join(os.homedir(), ".antigravity", "bin"),
    ]
  : [
      path.join(os.homedir(), ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      path.join(os.homedir(), ".claude", "local"),
      path.join(os.homedir(), ".antigravity", "bin"),
    ];
const CURRENT_ENV_PATH = process.env.PATH || process.env.Path || "";
const MERGED_PATH = [...EXTRA_PATHS, CURRENT_ENV_PATH].filter(Boolean).join(path.delimiter);
const CLI_ENV = (() => {
  const envCopy = { ...process.env, PATH: MERGED_PATH };
  if (IS_WIN) {
    for (const k of Object.keys(envCopy)) {
      if (k.toLowerCase() === "path" && k !== "PATH") delete envCopy[k];
    }
  }
  return envCopy;
})();

function resolveCliSpawnSpec(cmd, args = [], promptForFallback = "") {
  if (!IS_WIN) {
    return { file: cmd, args, shell: false, pipePromptViaStdin: false };
  }
  const pathDirs = MERGED_PATH.split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  // 1. Prefer native .exe binary directly (shell: false, zero cmd.exe length limits)
  for (const dir of pathDirs) {
    const exeCand = path.join(dir, `${cmd}.exe`);
    try {
      if (fs.existsSync(exeCand)) {
        return { file: exeCand, args, shell: false, pipePromptViaStdin: false };
      }
    } catch {}
  }
  // 2. Check npm .cmd / .bat shims and unwrap the underlying Node .js script if possible
  for (const ext of [".cmd", ".bat"]) {
    for (const dir of pathDirs) {
      const shimPath = path.join(dir, `${cmd}${ext}`);
      try {
        if (!fs.existsSync(shimPath)) continue;
        const shimText = fs.readFileSync(shimPath, "utf8");
        const m = shimText.match(/"(?:%~dp0|%dp0%)\\?([^"\r\n]+?\.(?:m|c)?js)"/i);
        if (m && m[1]) {
          const jsEntry = path.resolve(dir, m[1].replace(/\\/g, path.sep));
          if (fs.existsSync(jsEntry)) {
            return { file: process.execPath, args: [jsEntry, ...args], shell: false, pipePromptViaStdin: false };
          }
        }
        // Fallback to .cmd via shell; if prompt arg is huge (>6000 chars), pipe prompt via stdin instead of cmdline
        if (promptForFallback && promptForFallback.length > 6000) {
          const filteredArgs = args.filter((a) => a !== promptForFallback);
          return { file: shimPath, args: filteredArgs, shell: true, pipePromptViaStdin: true };
        }
        return { file: shimPath, args, shell: true, pipePromptViaStdin: false };
      } catch {}
    }
  }
  return { file: cmd, args, shell: true, pipePromptViaStdin: Boolean(promptForFallback && promptForFallback.length > 6000) };
}

function terminateCliProcess(child, force = false) {
  if (!child) return;
  if (IS_WIN && child.pid) {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).unref();
      return;
    } catch {}
  }
  try {
    child.kill(force ? "SIGKILL" : "SIGTERM");
  } catch {}
}

for (const dir of [DATA_DIR, UPLOADS_DIR, GENERATED_DIR, GUEST_CHATS_DIR, SHARED_PDFS_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function loadOrCreateSessionSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) {
    return process.env.SESSION_SECRET.trim();
  }
  const secretFile = path.join(DATA_DIR, ".session_secret");
  try {
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, "utf8").trim();
      if (existing.length >= 16) return existing;
    }
    const generated = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(secretFile, generated, { encoding: "utf8", mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(32).toString("hex");
  }
}
const SESSION_SECRET = loadOrCreateSessionSecret();

const SUBMODELS = {
  gemini: {
    "orchestrator-carbon": { cliArg: "Orchestrator (Carbon)", openrouterId: "google/gemini-4-carbon", label: "Carbon" },
    "orchestrator-neon": { cliArg: "Orchestrator (Neon)", openrouterId: "google/gemini-4-neon", label: "Neon" },
    "orchestrator-argon": { cliArg: "Orchestrator (Argon)", openrouterId: "google/gemini-4-argon", label: "Argon" },
    "gemini-helium": { cliArg: "gemini-helium", openrouterId: "google/gemini-helium", label: "Helium" },
    "gemini-4-carbon": { cliArg: "gemini-4-carbon", openrouterId: "google/gemini-4-carbon", label: "Gemini 4 Carbon" },
    "gemini-4-neon": { cliArg: "gemini-4-neon", openrouterId: "google/gemini-4-neon", label: "Gemini 4 Neon" },
    "gemini-4-hydrogen": { cliArg: "gemini-4-hydrogen", openrouterId: "google/gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  },
  claude: {
    "fable-5-2": { cliArg: "claude-fable-5-2", openrouterId: "anthropic/claude-fable-5.2", label: "Fable 5.2" },
    "opus-5-6": { cliArg: "claude-opus-5-6", openrouterId: "anthropic/claude-opus-5.6", label: "Opus 5.6" },
    "opus-5-5": { cliArg: "claude-opus-5-5", openrouterId: "anthropic/claude-opus-5.5", label: "Opus 5.5" },
    "sonnet-5-6": { cliArg: "claude-sonnet-5-6", openrouterId: "anthropic/claude-sonnet-5.6", label: "Sonnet 5.6" },
    "sonnet-5-5": { cliArg: "claude-sonnet-5-5", openrouterId: "anthropic/claude-sonnet-5.5", label: "Sonnet 5.5" },
    "haiku-5-5": { cliArg: "claude-haiku-5-5", openrouterId: "anthropic/claude-haiku-5.5", label: "Haiku 5.5" },
  },
  codex: {
    "gpt-6.3-astra": { cliArg: "gpt-6.3-astra", openrouterId: "openai/gpt-6.3-astra", label: "6.3 Astra" },
    "gpt-6.2-astra": { cliArg: "gpt-6.2-astra", openrouterId: "openai/gpt-6.2-astra", label: "6.2 Astra" },
    "gpt-6.2-sol": { cliArg: "gpt-6.2-sol", openrouterId: "openai/gpt-6.2-sol", label: "6.2 Sol" },
    "gpt-6.1-terra": { cliArg: "gpt-6.1-terra", openrouterId: "openai/gpt-6.1-terra", label: "6.1 Terra" },
    "gpt-5.4-mini": { cliArg: "gpt-5.4-mini", openrouterId: "openai/gpt-5.4-mini", label: "5.4 Mini" },
  },
  mistral: {
    "large-4": { cliArg: "mistral-large-4-0", openrouterId: "mistralai/mistral-large-4-0", label: "Large 4" },
    "5-flash": { cliArg: "mistral-5-flash", openrouterId: "mistralai/mistral-5-flash", label: "5 Flash" },
  },
  deepseek: {
    "v4-pro-0813": { cliArg: "deepseek-v4-pro-0813", openrouterId: "deepseek/deepseek-v4-pro-0813", label: "V4 Pro 0813" },
    "v4-pro": { cliArg: "deepseek-v4-pro", openrouterId: "deepseek/deepseek-v4-pro", label: "V4 Pro" },
    "v4-flash": { cliArg: "deepseek-flash", openrouterId: "deepseek/deepseek-v4.1-flash", label: "V4.1 Flash" },
  },
  grok: {
    "grok-4.7": { cliArg: "grok-4.7", openrouterId: "x-ai/grok-4.7", label: "4.7" },
    "grok-4.6": { cliArg: "grok-4.6", openrouterId: "x-ai/grok-4.6", label: "4.6" },
    "grok-4.3": { cliArg: "grok-4.3", openrouterId: "x-ai/grok-4.3", label: "4.3" },
  },
  perplexity: {
    "sonar-pro-search": { cliArg: "sonar-pro-search", openrouterId: "perplexity/sonar-pro-search", label: "Sonar Pro Search" },
    "sonar-reasoning-pro": { cliArg: "sonar-reasoning-pro", openrouterId: "perplexity/sonar-reasoning-pro", label: "Sonar Reasoning Pro" },
    "sonar": { cliArg: "sonar", openrouterId: "perplexity/sonar", label: "Sonar" },
  },
  kimi: {
    "k3.1-pro": { cliArg: "kimi-k3.1-pro", openrouterId: "moonshotai/kimi-k3.1-pro", label: "K3.1 Pro" },
    "k3": { cliArg: "kimi-k3", openrouterId: "moonshotai/kimi-k3", label: "K3" },
  },
  ergo: {
    "ergo-1.0": { cliArg: "ergo-1.0", openrouterId: "amazon/ergo-1.0", label: "1.0" },
  },
};

const DEFAULT_SUBMODELS = {
  gemini: "orchestrator-carbon",
  claude: "fable-5-2",
  codex: "gpt-6.3-astra",
  mistral: "large-4",
  deepseek: "v4-pro-0813",
  grok: "grok-4.7",
  perplexity: "sonar-pro-search",
  kimi: "k3.1-pro",
  ergo: "ergo-1.0",
};

const PRIMARY_MODEL_KEYS = new Set(["gemini", "codex", "claude"]);
const PRIMARY_MID_STREAM_STALL_SECONDS = 180; // If partial text is already streaming, allow up to 3m silence before keeping partial
const MIN_PARTIAL_RESPONSE_CHARS = 40;

function formatDurationShort(totalSeconds) {
  const sec = Math.max(1, Math.round(Number(totalSeconds) || 0));
  if (sec < 60) return `${sec}s`;
  const mins = Math.round((sec / 60) * 10) / 10;
  return Number.isInteger(mins) ? `${mins}m` : `${mins}m`;
}

function measurePayloadChars(payload, imageCount = 0) {
  let chars = 0;
  if (typeof payload === "string") {
    chars = payload.length;
  } else if (Array.isArray(payload)) {
    for (const item of payload) {
      if (!item) continue;
      if (typeof item === "string") chars += item.length;
      else if (typeof item.text === "string") chars += item.text.length;
      else if (typeof item.content === "string") chars += item.content.length;
      else if (Array.isArray(item.content)) chars += measurePayloadChars(item.content, 0);
    }
  }
  return chars + Math.max(0, Number(imageCount) || 0) * 12000;
}

function computeDynamicPrimaryZeroResponseSeconds(inputPayload, imageCount = 0, runOpts = {}) {
  const depth = String(runOpts?.depth || "auto").toLowerCase();
  // Exhaustive: NO app-mandated time limits of any kind (0 = unlimited, as before)
  if (depth === "exhaustive") {
    return 0;
  }

  const textAndImgChars = measurePayloadChars(inputPayload, imageCount);
  const rawAttachedBytes = Math.max(0, Number(runOpts?.attachedBytes) || 0);
  // Ensure large attached PDFs/files scale the dynamic budget even if raw text extraction is compact
  const byteEquivChars = Math.min(750000, Math.floor(rawAttachedBytes * 0.85));
  const effectiveChars = Math.max(textAndImgChars, byteEquivChars + Math.max(0, Number(imageCount) || 0) * 12000);

  if (depth === "brief") {
    // 90s for short Brief prompts, scaling up to 240s (4m) when ingesting a full book manuscript
    const extraBriefSec = Math.floor(effectiveChars / 50000) * 18;
    return Math.min(240, 90 + extraBriefSec);
  }

  // Auto: Dynamic data-volume curve with a 6-minute (360s) floor for deep-reasoning models (e.g. ChatGPT 6.3 Astra):
  //   <= 4,000 chars (~650 words, short prompt):          360s (6m)
  //   4k - 100k chars (~650 - 16.5k words, article/ch):   scales 360s (6m) -> 540s (9m)
  //   100k - 350k chars (~16.5k - 58k words, novella):    scales 540s (9m) -> 750s (12.5m)
  //   350k - 850k+ chars (~58k - 140k+ words, full book): scales 750s (12.5m) -> 900s (15m)
  let baseSec = 360;
  if (effectiveChars > 4000) {
    const band1 = Math.min(effectiveChars, 100000) - 4000;
    baseSec += (band1 / 96000) * 180;
  }
  if (effectiveChars > 100000) {
    const band2 = Math.min(effectiveChars, 350000) - 100000;
    baseSec += (band2 / 250000) * 210;
  }
  if (effectiveChars > 350000) {
    const band3 = Math.min(effectiveChars, 850000) - 350000;
    baseSec += (band3 / 500000) * 150;
  }

  return Math.min(900, Math.round(baseSec));
}

function formatPartialPreservedText(rawText) {
  const clean = String(rawText || "").trim();
  if (!clean) return "";
  if (/Partial response preserved/i.test(clean)) return clean;
  return `${clean}\n\n*(Partial response preserved — model stopped responding before finishing.)*`;
}

const BUILTIN_SECONDARY_KEYS = ["mistral", "deepseek", "grok", "perplexity", "kimi", "ergo"];
const BUILTIN_SECONDARY_META = {
  mistral: { key: "mistral", label: "Mistral", roleTag: "Continental European Historical, Literary & Philosophical Specialist", desc: "Continental European historical, literary, philosophical, and multilingual lens" },
  deepseek: { key: "deepseek", label: "DeepSeek", roleTag: "Independent Deep-Reasoning & Analytical Specialist", desc: "Independent deep reasoning, structural nuance, and analytical perspective" },
  grok: { key: "grok", label: "Grok", roleTag: "Candid Analytical & Public-Discourse Specialist", desc: "Unvarnished analytical judgment and live public-discourse insight" },
  perplexity: { key: "perplexity", label: "Perplexity", roleTag: "Live Web Fact-Check & Citation Scout", desc: "Multi-step live web search, primary-source verification, and citations" },
  kimi: { key: "kimi", label: "Kimi", roleTag: "Long-Manuscript & Coding Specialist", desc: "Long-document structural synthesis and technical depth" },
  ergo: { key: "ergo", label: "Ergo", roleTag: "Systems Engineering & Deep Reasoning Specialist", desc: "Systems architecture and formal logical verification" },
};

const TIER_SCHEMA_VERSION = 4;
const TIER_SCHEMA_MIGRATION_TS = "2026-12-23T18:30:00.000Z";
const DEFAULT_SECONDARY_ORDER = ["custom_qwen", "kimi", "perplexity"];
const DEFAULT_TERTIARY_ORDER = ["grok", "mistral", "custom_muse", "custom_minimax", "deepseek", "custom_glm"];
const DEFAULT_SEEDED_CUSTOM_FAMILIES = [
  { key: "custom_qwen", familyId: "qwen", familyLabel: "Qwen", variantLabel: "4 Max", label: "Qwen · 4 Max", modelId: "qwen/qwen4-max", note: "Alibaba's 1M-context reasoning family (4 Max, 4 35B A3B, 3.7 Plus, 3.8 Flash)" },
  { key: "custom_muse", familyId: "muse", familyLabel: "Muse", variantLabel: "Wonder", label: "Muse · Wonder", modelId: "meta/muse-wonder", note: "Meta's 1M-context frontier reasoning family (Wonder, Glimmer 1.5, Spark Open)" },
  { key: "custom_minimax", familyId: "minimax", familyLabel: "MiniMax", variantLabel: "M4", label: "MiniMax · M4", modelId: "minimax/minimax-m4", note: "1M-context native multimodal & agentic reasoning family (M4, M3, M3.1 Flash)" },
  { key: "custom_glm", familyId: "glm", familyLabel: "GLM", variantLabel: "5.3", label: "GLM · 5.3", modelId: "z-ai/glm-5.3", note: "Z.ai's 1M-context deep-reasoning family (5.3, 5.3 Flash)" },
];

const SECONDARY_FAMILY_SPECS = {
  qwen: {
    familyId: "qwen",
    familyLabel: "Qwen",
    matchRe: /^qwen\//i,
    variantScanRe: /^qwen\/qwen(?:4|3\.[6-9]|[5-9])[a-z0-9._-]*$/i,
    variants: [
      { modelId: "qwen/qwen4-max", variantLabel: "4 Max" },
      { modelId: "qwen/qwen4-35b-a3b", variantLabel: "4 35B A3B" },
      { modelId: "qwen/qwen3.7-plus", variantLabel: "3.7 Plus" },
      { modelId: "qwen/qwen3.6-plus", variantLabel: "3.6 Plus" },
      { modelId: "qwen/qwen3.8-flash-next", variantLabel: "3.8 Flash Next" },
    ],
  },
  muse: {
    familyId: "muse",
    familyLabel: "Muse",
    matchRe: /^meta\/muse-/i,
    variantScanRe: /^meta\/muse-(?:wonder|glimmer|spark|ember)[a-z0-9._-]*$/i,
    variants: [
      { modelId: "meta/muse-wonder", variantLabel: "Wonder" },
      { modelId: "meta/muse-glimmer-1.5", variantLabel: "Glimmer 1.5" },
      { modelId: "meta/muse-spark-open", variantLabel: "Spark Open" },
      { modelId: "meta/muse-ember-1.1", variantLabel: "Ember 1.1" },
    ],
  },
  gemma: {
    familyId: "gemma",
    familyLabel: "Gemma",
    matchRe: /^google\/gemma-/i,
    variantScanRe: /^google\/gemma-(?:[4-9]|\d{2,})-[a-z0-9._-]*$/i,
    variants: [
      { modelId: "google/gemma-4-31b-it", variantLabel: "4 31B" },
      { modelId: "google/gemma-4-26b-a4b-it", variantLabel: "4 26B A4B" },
    ],
  },
  nemotron: {
    familyId: "nemotron",
    familyLabel: "Nemotron",
    matchRe: /^nvidia\/.*nemotron/i,
    variantScanRe: /^nvidia\/nemotron-(?:3(?:\.\d+)?|[4-9](?:\.\d+)?)-(?:ultra|super|lightning)[a-z0-9._-]*$/i,
    variants: [
      { modelId: "nvidia/nemotron-3-ultra-550b-a55b", variantLabel: "3 Ultra 550B" },
      { modelId: "nvidia/nemotron-3.5-super-vl", variantLabel: "3.5 Super" },
      { modelId: "nvidia/nemotron-3.5-lightning", variantLabel: "3.5 Lightning" },
    ],
  },
  cohere: {
    familyId: "cohere",
    familyLabel: "Cohere",
    matchRe: /^cohere\/command/i,
    variantScanRe: /^cohere\/command-(?:a|b|c)[a-z0-9._-]*$/i,
    variants: [
      { modelId: "cohere/command-a-plus", variantLabel: "Command A+" },
      { modelId: "cohere/command-a", variantLabel: "Command A" },
    ],
  },
  glm: {
    familyId: "glm",
    familyLabel: "GLM",
    matchRe: /^z-ai\/glm/i,
    variantScanRe: /^z-ai\/glm-(?:[5-9](?:\.\d+)?)[a-z0-9._-]*$/i,
    variants: [
      { modelId: "z-ai/glm-5.3", variantLabel: "5.3" },
      { modelId: "z-ai/glm-5.3-flash", variantLabel: "5.3 Flash" },
    ],
  },
  minimax: {
    familyId: "minimax",
    familyLabel: "MiniMax",
    matchRe: /^minimax\//i,
    variantScanRe: /^minimax\/minimax-m(?:[3-9](?:\.\d+)?)[a-z0-9._-]*$/i,
    variants: [
      { modelId: "minimax/minimax-m4", variantLabel: "M4" },
      { modelId: "minimax/minimax-m3", variantLabel: "M3" },
      { modelId: "minimax/minimax-m3.1-flash", variantLabel: "M3.1 Flash" },
    ],
  },
  nova: {
    familyId: "nova",
    familyLabel: "Nova",
    matchRe: /^amazon\/nova/i,
    variantScanRe: /^amazon\/nova-(?:[2-9]|premier|pro)[a-z0-9._-]*$/i,
    variants: [
      { modelId: "amazon/nova-2-lite-v1", variantLabel: "2 Lite" },
      { modelId: "amazon/nova-premier-v1", variantLabel: "Premier 1.0" },
      { modelId: "amazon/nova-pro-v1", variantLabel: "Pro 1.0" },
    ],
  },
  llama: {
    familyId: "llama",
    familyLabel: "Llama",
    matchRe: /^meta-llama\/llama/i,
    variantScanRe: /^meta-llama\/llama-(?:[4-9]|3\.3)[a-z0-9._-]*$/i,
    variants: [
      { modelId: "meta-llama/llama-4-maverick", variantLabel: "4 Maverick" },
      { modelId: "meta-llama/llama-4-scout", variantLabel: "4 Scout" },
    ],
  },
};

function parseSecondaryModelParts(modelIdRaw, rawLabel = "") {
  const modelId = String(modelIdRaw || "").trim().toLowerCase();
  const slug = modelId.split("/")[1] || modelId;
  for (const spec of Object.values(SECONDARY_FAMILY_SPECS)) {
    if (spec.matchRe.test(modelId)) {
      const known = spec.variants.find((v) => v.modelId.toLowerCase() === modelId);
      if (known) {
        return {
          familyId: spec.familyId,
          familyLabel: spec.familyLabel,
          variantLabel: known.variantLabel,
          fullLabel: `${spec.familyLabel} · ${known.variantLabel}`,
        };
      }
      let rest = String(rawLabel || "").trim();
      rest = rest
        .replace(/^(?:Alibaba|Meta|Google|NVIDIA|Nvidia|Cohere|Z\.ai|MiniMax|Amazon|Microsoft|AI21)\s*:?\s*/i, "")
        .replace(new RegExp(`^${spec.familyLabel}\\s*[-·:]?\\s*`, "i"), "")
        .trim();
      if (!rest || rest.toLowerCase() === spec.familyLabel.toLowerCase()) {
        rest = slug
          .replace(new RegExp(`^(?:meta-)?${spec.familyId}[-_.]?`, "i"), "")
          .replace(/-(?:it|vl|v1)$/i, "")
          .replace(/[-_]+/g, " ")
          .replace(/\b([a-z])/g, (m) => m.toUpperCase())
          .replace(/\b(\d+)b\b/gi, "$1B")
          .replace(/\ba(\d+)b\b/gi, "A$1B")
          .trim();
      }
      const variantLabel = (rest || "Default").slice(0, 34);
      return {
        familyId: spec.familyId,
        familyLabel: spec.familyLabel,
        variantLabel,
        fullLabel: `${spec.familyLabel} · ${variantLabel}`,
      };
    }
  }
  const cleaned = String(rawLabel || "")
    .replace(/^[^:]+:\s*/, "")
    .replace(/^(?:Alibaba|Meta|Google|NVIDIA|Nvidia|Z\.ai|Microsoft|AI21|Amazon|Nous|NousResearch|AllenAI)\s+/i, "")
    .trim();
  const slugParts = slug.replace(/[-_]+/g, " ").trim().split(/\s+/).filter(Boolean);
  const rawWords = (cleaned || slugParts.join(" ")).split(/\s+/).filter(Boolean);
  let baseWord = (rawWords[0] || slugParts[0] || "Model").replace(/[0-9.]+$/g, "").replace(/[^A-Za-z]/g, "");
  if (!baseWord || baseWord.length < 2) {
    baseWord = (modelId.split("/")[0] || "Model").replace(/[^A-Za-z]/g, "");
  }
  const familyLabel = (baseWord.length <= 3 ? baseWord.toUpperCase() : (baseWord.charAt(0).toUpperCase() + baseWord.slice(1))).slice(0, 18);
  const familyId = familyLabel.toLowerCase().replace(/[^a-z0-9]+/g, "_") || "model";
  let remainder = (cleaned || slug.replace(/[-_]+/g, " "))
    .replace(new RegExp(`^${baseWord}\\s*[-·:]?\\s*`, "i"), "")
    .replace(/-(?:it|vl|v1)$/i, "")
    .trim();
  if (!remainder) remainder = slug.replace(/[-_]+/g, " ").trim();
  const variantLabel = (remainder || "Default").slice(0, 34);
  return {
    familyId,
    familyLabel,
    variantLabel,
    fullLabel: `${familyLabel} · ${variantLabel}`,
  };
}

const APPROVED_SECONDARY_CATALOG = [
  { familyId: "qwen", familyLabel: "Qwen", variantLabel: "4 Max", modelId: "qwen/qwen4-max", label: "Qwen", note: "Alibaba's 1M-context reasoning family (4 Max, 4 35B A3B, 3.7 Plus, 3.8 Flash)", familyRe: /^qwen\/qwen\d+(?:\.\d+)?-max$/i, minCreatedSec: 1794787200 },
  { familyId: "muse", familyLabel: "Muse", variantLabel: "Wonder", modelId: "meta/muse-wonder", label: "Muse", note: "Meta's 1M-context frontier reasoning family (Wonder, Glimmer 1.5, Spark Open)", familyRe: /^meta\/muse-(?:wonder|apex|ultra|pro)(?:-[0-9.]+)?$/i, minCreatedSec: 1791763200 },
  { familyId: "gemma", familyLabel: "Gemma", variantLabel: "4 31B", modelId: "google/gemma-4-31b-it", label: "Gemma", note: "Google DeepMind's open-weight multimodal & reasoning family (4 31B, 4 26B A4B)", familyRe: /^google\/gemma-(?:[4-9]|\d{2,})-(?:27b|3[0-9]b|[4-9][0-9]b)-it$/i, minCreatedSec: 1775088000 },
  { familyId: "nemotron", familyLabel: "Nemotron", variantLabel: "3 Ultra 550B", modelId: "nvidia/nemotron-3-ultra-550b-a55b", label: "Nemotron", note: "NVIDIA's 550B frontier reasoning MoE family (3 Ultra 550B, 3.5 Super, 3.5 Lightning)", familyRe: /^nvidia\/nemotron-(?:3(?:\.[5-9])?|[4-9](?:\.\d+)?)-ultra[a-z0-9._-]*$/i, minCreatedSec: 1780531200 },
  { familyId: "cohere", familyLabel: "Cohere", variantLabel: "Command A+", modelId: "cohere/command-a-plus", label: "Cohere", note: "Enterprise reasoning, editorial clarity & grounded research (Command A+, Command A)", familyRe: /^cohere\/command-(?:a-plus|[b-z](?:-plus|-pro)?)$/i, minCreatedSec: 1790035200 },
  { familyId: "glm", familyLabel: "GLM", variantLabel: "5.3", modelId: "z-ai/glm-5.3", label: "GLM", note: "Z.ai's 1M-context deep-reasoning family (5.3, 5.3 Flash)", familyRe: /^z-ai\/glm-(?:5\.[3-9]|[6-9](?:\.\d+)?)$/i, minCreatedSec: 1787011200 },
  { familyId: "minimax", familyLabel: "MiniMax", variantLabel: "M4", modelId: "minimax/minimax-m4", label: "MiniMax", note: "1M-context native multimodal & agentic reasoning family (M4, M3, M3.1 Flash)", familyRe: /^minimax\/minimax-m(?:[4-9](?:\.\d+)?)$/i, minCreatedSec: 1796256000 },
  { familyId: "nova", familyLabel: "Nova", variantLabel: "2 Lite", modelId: "amazon/nova-2-lite-v1", label: "Nova", note: "Amazon's 1M-context multimodal reasoning & comparative analysis family", familyRe: /^amazon\/nova-(?:[2-9]-(?:pro|premier)|[3-9])[a-z0-9._-]*$/i, minCreatedSec: 1795000000 },
  { familyId: "llama", familyLabel: "Llama", variantLabel: "4 Maverick", modelId: "meta-llama/llama-4-maverick", label: "Llama", note: "Meta's open-weights Llama family (4 Maverick, 4 Scout)", familyRe: /^meta-llama\/llama-[4-9]-(?:behemoth|maverick|ultra)[a-z0-9._-]*$/i, minCreatedSec: 1743811200 },
];

const LEGACY_QUICK_ADD_UPGRADES = {
  "qwen/qwen3-235b-a22b": { modelId: "qwen/qwen4-max", label: "Qwen", note: "Alibaba's 1M-context reasoning family (4 Max, 4 35B A3B, 3.7 Plus, 3.8 Flash)" },
  "google/gemma-3-27b-it": { modelId: "google/gemma-4-31b-it", label: "Gemma", note: "Google DeepMind's open-weight multimodal & reasoning family (4 31B, 4 26B A4B)" },
  "cohere/command-a": { modelId: "cohere/command-a-plus", label: "Cohere", note: "Enterprise reasoning, editorial clarity & grounded research (Command A+, Command A)" },
  "nvidia/llama-3.1-nemotron-ultra-253b-v1": { modelId: "nvidia/nemotron-3-ultra-550b-a55b", label: "Nemotron", note: "NVIDIA's 550B frontier reasoning MoE family (3 Ultra 550B, 3.5 Super, 3.5 Lightning)" },
  "amazon/nova-pro-v1": { modelId: "amazon/nova-2-lite-v1", label: "Nova", note: "Amazon's 1M-context multimodal reasoning & comparative analysis family" },
  "ai21/jamba-large-1.7": { modelId: "z-ai/glm-5.3", label: "GLM", note: "Z.ai's 1M-context deep-reasoning family (5.3, 5.3 Flash)" },
  "microsoft/phi-4": { modelId: "minimax/minimax-m4", label: "MiniMax", note: "1M-context native multimodal & agentic reasoning family (M4, M3, M3.1 Flash)" },
};

let dynamicSecondaryCatalogOverrides = {};
let dynamicSecondaryFamilyVariants = {};

function getDynamicApprovedSecondaryCatalog() {
  return APPROVED_SECONDARY_CATALOG.map((slot) => {
    const ov = dynamicSecondaryCatalogOverrides[slot.modelId];
    const activeId = (ov && ov.modelId) || slot.modelId;
    const parts = parseSecondaryModelParts(activeId, (ov && ov.label) || slot.variantLabel);
    return {
      familyId: slot.familyId,
      familyLabel: slot.familyLabel,
      variantLabel: parts.variantLabel || slot.variantLabel,
      modelId: activeId,
      label: slot.familyLabel,
      note: slot.note,
    };
  });
}

function updateDynamicSecondaryCatalogFromOpenRouter(catalog) {
  if (!Array.isArray(catalog) || !catalog.length) return;
  const nextOverrides = {};
  for (const slot of APPROVED_SECONDARY_CATALOG) {
    if (!slot.familyRe) continue;
    let best = null;
    let bestCreated = Number(slot.minCreatedSec || 0);
    for (const m of catalog) {
      if (!m || typeof m.id !== "string") continue;
      const id = m.id.trim().toLowerCase();
      if (id.includes(":")) continue;
      if (!slot.familyRe.test(id)) continue;
      if (typeof isEligibleChatModel === "function" && !isEligibleChatModel(m)) continue;
      const created = Number(m.created || 0);
      if (created > bestCreated) {
        bestCreated = created;
        best = m;
      }
    }
    if (best && best.id.trim().toLowerCase() !== slot.modelId) {
      const cleanLbl = String(best.name || "").replace(/^[^:]+:\s*/, "").trim().slice(0, 40) || slot.variantLabel;
      nextOverrides[slot.modelId] = { modelId: best.id.trim().toLowerCase(), label: cleanLbl };
    }
  }
function scoreSecondaryVariantPower(modelIdRaw, variantLabelRaw = "") {
  const s = `${modelIdRaw || ""} ${variantLabelRaw || ""}`.toLowerCase();
  let score = 0;
  if (/\b(?:max|ultra|wonder|premier|apex|behemoth)\b/.test(s)) score += 420;
  else if (/\b(?:large|pro|maverick|a-plus|a\+|super)\b/.test(s)) score += 260;
  else if (/\b(?:plus|glimmer)\b/.test(s)) score += 140;
  const bMatch = s.match(/\b(\d{2,4})b\b/);
  if (bMatch) score += Math.min(350, Number(bMatch[1]) || 0);
  if (/\b(?:flash|lightning|lite|mini|nano|micro|tiny|small|haiku|instant|spark|ember|scout)\b/.test(s)) {
    score -= 320;
  }
  return score;
}

  const nextFamVars = {};
  for (const [famId, spec] of Object.entries(SECONDARY_FAMILY_SPECS)) {
    if (!spec.variantScanRe) continue;
    const found = [];
    for (const m of catalog) {
      if (!m || typeof m.id !== "string") continue;
      const id = m.id.trim().toLowerCase();
      if (id.includes(":")) continue;
      if (!spec.variantScanRe.test(id)) continue;
      if (/(?:embed|rerank|transcribe|tts|asr|voice|audio|image|video|guard|decider|moderation)/i.test(id)) continue;
      if (typeof isEligibleChatModel === "function" && !isEligibleChatModel(m)) continue;
      const parts = parseSecondaryModelParts(id, m.name || "");
      found.push({
        modelId: id,
        variantLabel: parts.variantLabel,
        power: scoreSecondaryVariantPower(id, parts.variantLabel),
        created: Number(m.created || 0),
      });
    }
    found.sort((a, b) => (b.power - a.power) || (b.created - a.created));
    if (found.length) nextFamVars[famId] = found.slice(0, 8).map(({ modelId, variantLabel }) => ({ modelId, variantLabel }));
  }
  dynamicSecondaryCatalogOverrides = nextOverrides;
  dynamicSecondaryFamilyVariants = nextFamVars;
}

const OPENROUTER_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,40}\/[a-z0-9][a-z0-9._:-]{1,80}$/i;

function makeCustomSecondaryKey(modelIdOrFamily) {
  const raw = String(modelIdOrFamily || "").trim().toLowerCase();
  if (raw.includes("/")) {
    const parts = parseSecondaryModelParts(raw);
    const fSlug = String(parts.familyId || "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
    if (fSlug) return `custom_${fSlug}`;
  }
  const slug = raw.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
  return `custom_${slug || "model"}`;
}

function sanitizeUserSecondaryConfig(raw) {
  const prevSchemaVer = Number(raw?.tierSchemaVersion || 0);
  const needsInitialTierSeed = !raw || typeof raw !== "object" || prevSchemaVer < 2;
  const needsActiveTertiaryMigration = !raw || typeof raw !== "object" || prevSchemaVer < 3;
  const needsPowerDefaultMigration = !raw || typeof raw !== "object" || prevSchemaVer < 4;
  const needsTierMigration = !raw || typeof raw !== "object" || prevSchemaVer < TIER_SCHEMA_VERSION;
  const hiddenBuiltin = [];
  const seenHidden = new Set();
  const rawHiddenSource = needsInitialTierSeed
    ? Array.from(new Set([...(Array.isArray(raw?.hiddenBuiltin) ? raw.hiddenBuiltin : []), "ergo"]))
    : (Array.isArray(raw?.hiddenBuiltin) ? raw.hiddenBuiltin : []);
  for (const k of rawHiddenSource) {
    if (typeof k === "string" && BUILTIN_SECONDARY_KEYS.includes(k) && !seenHidden.has(k)) {
      seenHidden.add(k);
      hiddenBuiltin.push(k);
    }
  }
  const keyUpgradeMap = {};
  const extraCollapsedVariants = [];
  const byFamilyKey = new Map();
  const rawCustomList = Array.isArray(raw?.custom) ? [...raw.custom] : [];
  if (needsInitialTierSeed) {
    for (const seed of DEFAULT_SEEDED_CUSTOM_FAMILIES) {
      if (!rawCustomList.some((c) => c && (c.key === seed.key || String(c.familyId || "").toLowerCase() === seed.familyId || String(c.modelId || "").toLowerCase().startsWith(seed.modelId.split("/")[0] + "/")))) {
        rawCustomList.push({ ...seed, addedAt: TIER_SCHEMA_MIGRATION_TS });
      }
    }
  }
  for (const item of rawCustomList) {
    if (!item || typeof item !== "object") continue;
    let rawModelId = String(item.modelId || "").trim().toLowerCase();
    if (!OPENROUTER_MODEL_ID_RE.test(rawModelId)) continue;
    if (needsInitialTierSeed && rawModelId === "minimax/minimax-m3") rawModelId = "minimax/minimax-m4";
    const legacyUpgrade = LEGACY_QUICK_ADD_UPGRADES[rawModelId] || null;
    let modelId = legacyUpgrade ? legacyUpgrade.modelId : rawModelId;
    let parts = parseSecondaryModelParts(modelId, legacyUpgrade ? "" : (item.variantLabel || item.label || ""));
    if (needsPowerDefaultMigration) {
      const famSpec = SECONDARY_FAMILY_SPECS[parts.familyId];
      if (famSpec && Array.isArray(famSpec.variants) && famSpec.variants[0]?.modelId) {
        const topId = famSpec.variants[0].modelId.toLowerCase();
        if (modelId !== topId) {
          extraCollapsedVariants.push({ modelId, label: parts.fullLabel, note: String(item.note || "") });
          modelId = topId;
          parts = parseSecondaryModelParts(modelId, "");
        }
      }
    }
    const key = `custom_${String(parts.familyId || "model").replace(/[^a-z0-9_]+/g, "_").slice(0, 44)}`;
    const oldKey = typeof item.key === "string" ? item.key.trim() : "";
    if (oldKey && oldKey !== key) keyUpgradeMap[oldKey] = key;
    const catSlot = APPROVED_SECONDARY_CATALOG.find((s) => s.familyId === parts.familyId);
    const note = (legacyUpgrade ? legacyUpgrade.note : (String(item.note || "").trim() || (catSlot ? catSlot.note : ""))).slice(0, 160);
    const addedAt = typeof item.addedAt === "string" && item.addedAt.trim() ? item.addedAt.trim() : TIER_SCHEMA_MIGRATION_TS;
    const entry = {
      key,
      familyId: parts.familyId,
      familyLabel: parts.familyLabel,
      variantLabel: parts.variantLabel,
      label: parts.fullLabel,
      modelId,
      note,
      ...(addedAt ? { addedAt } : {}),
    };
    if (!byFamilyKey.has(key)) {
      if (byFamilyKey.size < 500) byFamilyKey.set(key, entry);
    } else {
      const prev = byFamilyKey.get(key);
      extraCollapsedVariants.push({ modelId: prev.modelId, label: prev.label, note: prev.note });
      extraCollapsedVariants.push({ modelId: entry.modelId, label: entry.label, note: entry.note });
      const prevMs = Date.parse(prev.addedAt || "") || 0;
      const nextMs = Date.parse(entry.addedAt || "") || 0;
      if (nextMs > prevMs) byFamilyKey.set(key, entry);
    }
  }
  const custom = Array.from(byFamilyKey.values());
  const activeBuiltinCatalog = getDynamicApprovedSecondaryCatalog();
  const builtinCatalogIds = new Set([
    ...APPROVED_SECONDARY_CATALOG.map((x) => String(x.modelId || "").toLowerCase()),
    ...activeBuiltinCatalog.map((x) => String(x.modelId || "").toLowerCase()),
    ...Object.keys(LEGACY_QUICK_ADD_UPGRADES),
  ]);
  const savedCatalog = [];
  const seenCatalogIds = new Set(builtinCatalogIds);
  const pushCatalogCandidate = (item) => {
    if (!item || typeof item !== "object") return;
    const modelId = String(item.modelId || "").trim().toLowerCase();
    if (!OPENROUTER_MODEL_ID_RE.test(modelId) || seenCatalogIds.has(modelId)) return;
    const parts = parseSecondaryModelParts(modelId, item.label || "");
    const note = String(item.note || "").trim().slice(0, 160);
    seenCatalogIds.add(modelId);
    if (savedCatalog.length < 600) {
      savedCatalog.push({
        familyId: parts.familyId,
        familyLabel: parts.familyLabel,
        variantLabel: parts.variantLabel,
        modelId,
        label: parts.familyLabel,
        note,
      });
    }
  };
  if (Array.isArray(raw?.savedCatalog)) {
    for (const item of raw.savedCatalog) pushCatalogCandidate(item);
  }
  for (const item of extraCollapsedVariants) pushCatalogCandidate(item);
  for (const item of custom) pushCatalogCandidate(item);

  const seededIds = new Set(DEFAULT_SEEDED_CUSTOM_FAMILIES.flatMap((s) => [s.modelId, `family:${s.familyId}`]));
  const removedCustomAt = {};
  if (raw?.removedCustomAt && typeof raw.removedCustomAt === "object") {
    for (const [mId, ts] of Object.entries(raw.removedCustomAt)) {
      const rawId = String(mId || "").trim().toLowerCase();
      const cleanId = LEGACY_QUICK_ADD_UPGRADES[rawId] ? LEGACY_QUICK_ADD_UPGRADES[rawId].modelId : rawId;
      if (needsInitialTierSeed && seededIds.has(cleanId)) continue;
      if ((OPENROUTER_MODEL_ID_RE.test(cleanId) || /^family:[a-z0-9_]+$/.test(cleanId)) && typeof ts === "string" && ts.trim()) {
        removedCustomAt[cleanId] = ts.trim();
      }
    }
  }

  const activeNonPrimarySet = new Set([
    ...BUILTIN_SECONDARY_KEYS.filter((k) => !seenHidden.has(k)),
    ...custom.map((c) => c.key),
  ]);
  const secondaryOrder = [];
  const tertiaryOrder = [];
  const placedTierKeys = new Set();
  const rawSecOrder = needsInitialTierSeed ? DEFAULT_SECONDARY_ORDER : (Array.isArray(raw?.secondaryOrder) ? raw.secondaryOrder : DEFAULT_SECONDARY_ORDER);
  const rawTertOrder = needsInitialTierSeed ? DEFAULT_TERTIARY_ORDER : (Array.isArray(raw?.tertiaryOrder) ? raw.tertiaryOrder : DEFAULT_TERTIARY_ORDER);
  for (const rk of rawSecOrder) {
    const k = keyUpgradeMap[String(rk || "").trim()] || String(rk || "").trim();
    if (k && activeNonPrimarySet.has(k) && !placedTierKeys.has(k)) {
      placedTierKeys.add(k);
      secondaryOrder.push(k);
    }
  }
  for (const rk of rawTertOrder) {
    const k = keyUpgradeMap[String(rk || "").trim()] || String(rk || "").trim();
    if (k && activeNonPrimarySet.has(k) && !placedTierKeys.has(k)) {
      placedTierKeys.add(k);
      tertiaryOrder.push(k);
    }
  }
  for (const k of activeNonPrimarySet) {
    if (!placedTierKeys.has(k)) {
      placedTierKeys.add(k);
      if (DEFAULT_TERTIARY_ORDER.includes(k) && !DEFAULT_SECONDARY_ORDER.includes(k)) {
        tertiaryOrder.push(k);
      } else {
        secondaryOrder.push(k);
      }
    }
  }

  const disabledModels = [];
  const seenDisabled = new Set();
  const rawDisabledList = needsActiveTertiaryMigration
    ? (Array.isArray(raw?.disabledModels) ? raw.disabledModels.filter((k) => PRIMARY_MODEL_KEYS.has(String(k || "").trim())) : [])
    : (Array.isArray(raw?.disabledModels) ? raw.disabledModels : []);
  for (const k of rawDisabledList) {
    if (typeof k !== "string") continue;
    const rawK = k.trim();
    const cleanK = keyUpgradeMap[rawK] || rawK;
    if (!cleanK || seenDisabled.has(cleanK)) continue;
    if (BUILTIN_MODEL_KEYS.has(cleanK) || /^custom_[a-z0-9_]{1,52}$/.test(cleanK)) {
      seenDisabled.add(cleanK);
      disabledModels.push(cleanK);
    }
  }
  const legacySubKeyMap = {
    "deepseek-v4-pro-0813": "v4-pro-0813",
    "claude-opus-5.6": "opus-5-6",
    "claude-sonnet-5.6": "sonnet-5-6",
  };
  const selectedSubmodels = {};
  if (raw?.selectedSubmodels && typeof raw.selectedSubmodels === "object") {
    for (const [pKey, subVal] of Object.entries(raw.selectedSubmodels)) {
      if (BUILTIN_MODEL_KEYS.has(pKey) && typeof subVal === "string" && subVal.trim()) {
        const cleanVal = legacySubKeyMap[subVal.trim()] || subVal.trim();
        if (needsActiveTertiaryMigration && (cleanVal === "disabled" && !PRIMARY_MODEL_KEYS.has(pKey))) continue;
        if (needsPowerDefaultMigration && cleanVal !== "disabled") {
          selectedSubmodels[pKey] = DEFAULT_SUBMODELS[pKey];
          continue;
        }
        selectedSubmodels[pKey] = cleanVal.slice(0, 80);
      }
    }
  }
  if (needsPowerDefaultMigration) {
    for (const pKey of BUILTIN_MODEL_KEYS) {
      if (!seenDisabled.has(pKey) && selectedSubmodels[pKey] !== "disabled") {
        selectedSubmodels[pKey] = DEFAULT_SUBMODELS[pKey];
      }
    }
  }
  let prefsUpdatedAt = typeof raw?.prefsUpdatedAt === "string" ? raw.prefsUpdatedAt.trim() : "";
  if (needsTierMigration && (!prefsUpdatedAt || (Date.parse(prefsUpdatedAt) || 0) < Date.parse(TIER_SCHEMA_MIGRATION_TS))) {
    prefsUpdatedAt = TIER_SCHEMA_MIGRATION_TS;
  }
  return {
    tierSchemaVersion: TIER_SCHEMA_VERSION,
    secondaryOrder,
    tertiaryOrder,
    hiddenBuiltin,
    custom,
    savedCatalog,
    removedCustomAt,
    disabledModels,
    selectedSubmodels,
    prefsUpdatedAt,
  };
}

function validateCustomSecondaryInput(modelIdRaw, labelRaw, noteRaw) {
  const modelId = String(modelIdRaw || "").trim().toLowerCase();
  if (!modelId) return { ok: false, error: "Please enter an OpenRouter model ID (for example: qwen/qwen4-max)." };
  if (!OPENROUTER_MODEL_ID_RE.test(modelId)) {
    return { ok: false, error: "Enter a valid OpenRouter model ID in provider/model format (e.g. qwen/qwen4-max)." };
  }
  const upgraded = LEGACY_QUICK_ADD_UPGRADES[modelId] || null;
  const finalId = upgraded ? upgraded.modelId : modelId;
  const parts = parseSecondaryModelParts(finalId, upgraded ? "" : labelRaw);
  const catSlot = APPROVED_SECONDARY_CATALOG.find((s) => s.familyId === parts.familyId);
  const note = (String(noteRaw || "").trim() || (upgraded ? upgraded.note : (catSlot ? catSlot.note : ""))).slice(0, 160);
  return {
    ok: true,
    item: {
      key: `custom_${String(parts.familyId || "model").replace(/[^a-z0-9_]+/g, "_").slice(0, 44)}`,
      familyId: parts.familyId,
      familyLabel: parts.familyLabel,
      variantLabel: parts.variantLabel,
      label: parts.fullLabel,
      modelId: finalId,
      note,
      addedAt: new Date().toISOString(),
    },
  };
}

function loadSettings() {
  const envOR = (process.env.OPENROUTER_API_KEY || "").trim();
  const envDS = CLOUD_MODE ? "" : (process.env.DEEPSEEK_API_KEY || "").trim();
  const envGK = CLOUD_MODE ? "" : (process.env.GROK_API_KEY || "").trim();
  const defaults = {
    openrouterApiKey: envOR,
    mistralEnabled: false,
    deepseekApiKey: envDS,
    deepseekEnabled: false,
    grokApiKey: envGK,
    grokEnabled: false,
    perplexityEnabled: false,
    kimiEnabled: false,
    ergoEnabled: false,
    customSubmodels: {},
    removedSubmodelsAt: {},
    defaultSubmodels: {},
    defaultsUpdatedAt: "",
    providerFlagsUpdatedAt: "",
    openrouterUpdatedAt: "",
    dismissedModelUpdateIds: [],
    secondaryModels: sanitizeUserSecondaryConfig(null),
    cloudSync: sanitizeCloudSync(null),
    resend: null,
    googleOAuth: null,
  };
  try {
    if (!fs.existsSync(SETTINGS_PATH)) return defaults;
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
    const cleanRemovedSubs = {};
    if (parsed.removedSubmodelsAt && typeof parsed.removedSubmodelsAt === "object") {
      for (const [rk, ts] of Object.entries(parsed.removedSubmodelsAt)) {
        if (typeof rk === "string" && rk.includes(":") && typeof ts === "string" && ts.trim()) {
          cleanRemovedSubs[rk] = ts.trim();
        }
      }
    }
    const effOrKey = (typeof parsed.openrouterApiKey === "string" && parsed.openrouterApiKey.trim()) || envOR;
    const hadOldTierSchema = !parsed.secondaryModels || Number(parsed.secondaryModels.tierSchemaVersion || 0) < TIER_SCHEMA_VERSION;
    const migratedSec = sanitizeUserSecondaryConfig(parsed.secondaryModels);
    const loadedObj = {
      openrouterApiKey: effOrKey,
      openrouterUpdatedAt: typeof parsed.openrouterUpdatedAt === "string" ? parsed.openrouterUpdatedAt : "",
      mistralEnabled: hadOldTierSchema && effOrKey ? true : Boolean(parsed.mistralEnabled),
      deepseekApiKey: CLOUD_MODE ? "" : ((typeof parsed.deepseekApiKey === "string" && parsed.deepseekApiKey.trim()) || envDS),
      deepseekEnabled: hadOldTierSchema && (effOrKey || parsed.deepseekApiKey || envDS) ? true : Boolean(parsed.deepseekEnabled),
      grokApiKey: CLOUD_MODE ? "" : ((typeof parsed.grokApiKey === "string" && parsed.grokApiKey.trim()) || envGK),
      grokEnabled: hadOldTierSchema && (effOrKey || parsed.grokApiKey || envGK) ? true : Boolean(parsed.grokEnabled),
      perplexityEnabled: hadOldTierSchema && effOrKey ? true : Boolean(parsed.perplexityEnabled),
      kimiEnabled: hadOldTierSchema && effOrKey ? true : Boolean(parsed.kimiEnabled),
      ergoEnabled: Boolean(parsed.ergoEnabled),
      providerFlagsUpdatedAt: typeof parsed.providerFlagsUpdatedAt === "string" ? parsed.providerFlagsUpdatedAt : "",
      customSubmodels: sanitizeCustomSubmodels(parsed.customSubmodels),
      removedSubmodelsAt: cleanRemovedSubs,
      defaultSubmodels: sanitizeDefaultSubmodels(parsed.defaultSubmodels, parsed.customSubmodels),
      defaultsUpdatedAt: typeof parsed.defaultsUpdatedAt === "string" ? parsed.defaultsUpdatedAt : "",
      dismissedModelUpdateIds: Array.isArray(parsed.dismissedModelUpdateIds) ? parsed.dismissedModelUpdateIds.filter((x) => typeof x === "string") : [],
      secondaryModels: migratedSec,
      cloudSync: sanitizeCloudSync(parsed.cloudSync),
      resend: (parsed.resend && typeof parsed.resend === "object" && typeof parsed.resend.apiKey === "string" && parsed.resend.apiKey.trim())
        ? {
            apiKey: parsed.resend.apiKey.trim(),
            from: (typeof parsed.resend.from === "string" && parsed.resend.from.trim()) ? parsed.resend.from.trim() : (process.env.RESEND_FROM || "onboarding@resend.dev"),
            updatedAt: typeof parsed.resend.updatedAt === "string" ? parsed.resend.updatedAt : "",
          }
        : null,
      googleOAuth: (parsed.googleOAuth && typeof parsed.googleOAuth === "object" && typeof parsed.googleOAuth.clientId === "string" && parsed.googleOAuth.clientId.trim())
        ? {
            clientId: parsed.googleOAuth.clientId.trim(),
            clientSecret: typeof parsed.googleOAuth.clientSecret === "string" ? parsed.googleOAuth.clientSecret.trim() : "",
            updatedAt: typeof parsed.googleOAuth.updatedAt === "string" ? parsed.googleOAuth.updatedAt : "",
          }
        : null,
    };
    if (hadOldTierSchema) {
      try { saveSettings(loadedObj); } catch {}
    }
    return loadedObj;
  } catch {
    return defaults;
  }
}

function saveSettings(settings) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), { encoding: "utf8", mode: 0o600 });
}

function getEffectiveSubmodels(settings = loadSettings()) {
  const merged = {};
  for (const provider of Object.keys(SUBMODELS)) {
    merged[provider] = { ...SUBMODELS[provider] };
    const builtinOrIds = new Set(
      Object.values(SUBMODELS[provider])
        .map((m) => String(m?.openrouterId || "").trim().toLowerCase())
        .filter(Boolean)
    );
    const custom = settings?.customSubmodels?.[provider];
    if (custom && typeof custom === "object") {
      for (const [k, v] of Object.entries(custom)) {
        if (v && typeof v === "object" && typeof v.openrouterId === "string" && typeof v.label === "string") {
          const orIdLower = v.openrouterId.trim().toLowerCase();
          if (merged[provider][k] || builtinOrIds.has(orIdLower)) continue;
          merged[provider][k] = {
            cliArg: typeof v.cliArg === "string" && v.cliArg ? v.cliArg : (v.openrouterId.split("/")[1] || v.openrouterId),
            openrouterId: v.openrouterId,
            label: v.label,
          };
        }
      }
    }
  }
  return merged;
}

function getEffectiveDefaults(settings = loadSettings()) {
  const allSubs = getEffectiveSubmodels(settings);
  const out = { ...DEFAULT_SUBMODELS };
  const overrides = settings?.defaultSubmodels || {};
  for (const provider of Object.keys(DEFAULT_SUBMODELS)) {
    const chosen = overrides[provider];
    if (typeof chosen === "string" && allSubs[provider] && allSubs[provider][chosen]) {
      out[provider] = chosen;
    }
  }
  return out;
}

function resolveSubmodel(provider, requestedKey) {
  const settings = loadSettings();
  const allSubs = getEffectiveSubmodels(settings);
  const allDefs = getEffectiveDefaults(settings);
  const table = allSubs[provider];
  const legacyMap = {
    "deepseek-v4-pro-0813": "v4-pro-0813",
    "claude-opus-5.6": "opus-5-6",
    "claude-sonnet-5.6": "sonnet-5-6",
  };
  const mappedReq = legacyMap[requestedKey] || requestedKey;
  const key = table && table[mappedReq] ? mappedReq : allDefs[provider];
  return { key, ...table[key] };
}

const SUBMODEL_FALLBACK_ORDER = {
  codex: ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-5.4-mini"],
  claude: ["fable-5-2", "opus-5-6", "opus-5-5", "sonnet-5-6", "sonnet-5-5", "haiku-5-5"],
  gemini: ["orchestrator-carbon", "orchestrator-neon", "orchestrator-argon", "gemini-helium", "gemini-4-hydrogen"],
  deepseek: ["v4-pro-0813", "v4-pro", "v4-flash"],
  grok: ["grok-4.7", "grok-4.6", "grok-4.3"],
  perplexity: ["sonar-pro-search", "sonar-reasoning-pro", "sonar"],
  kimi: ["k3.1-pro", "k3"],
  mistral: ["large-4", "5-flash"],
  ergo: ["ergo-1.0"],
};

function getSubmodelFallbackChain(provider, requestedKey, { viaOpenRouter = false } = {}) {
  const settings = loadSettings();
  const allSubs = getEffectiveSubmodels(settings);
  const table = allSubs[provider];
  if (!table || typeof table !== "object") return [];
  const initial = resolveSubmodel(provider, requestedKey);
  const baseOrder = (SUBMODEL_FALLBACK_ORDER[provider] || Object.keys(table)).filter((k) => Boolean(table[k]));
  const customKeys = Object.keys(table).filter((k) => !baseOrder.includes(k));
  const startIdx = baseOrder.indexOf(initial.key);
  const orderedKeys = startIdx >= 0
    ? [initial.key, ...baseOrder.slice(startIdx + 1), ...customKeys]
    : [initial.key, ...baseOrder, ...customKeys];

  const chain = [];
  const seenKeys = new Set();
  const seenEndpoints = new Set();
  for (const k of orderedKeys) {
    if (!k || seenKeys.has(k) || !table[k]) continue;
    seenKeys.add(k);
    const entry = table[k];
    const endpointSig = viaOpenRouter
      ? String(entry.openrouterId || entry.cliArg || k).trim().toLowerCase()
      : String(entry.cliArg || entry.openrouterId || k).trim().toLowerCase();
    if (endpointSig && seenEndpoints.has(endpointSig)) continue;
    if (endpointSig) seenEndpoints.add(endpointSig);
    chain.push({ key: k, ...entry });
  }
  return chain.length ? chain : [initial];
}

function computeSubmodelAttemptZeroRespSeconds(baseZeroRespSec, attemptIdx, chainLen, runOpts = {}) {
  const depth = String(runOpts?.depth || "auto").toLowerCase();
  if (depth === "exhaustive" || !(Number(baseZeroRespSec) > 0)) return 0;
  const base = Number(baseZeroRespSec);
  if (chainLen <= 1) return base;
  if (String(runOpts?.role || "").toLowerCase() === "router" || base <= 45) {
    return Math.max(15, Math.round(base * 0.5));
  }
  if (depth === "brief") {
    if (attemptIdx === 0) return Math.max(45, Math.round(base * 0.50));
    if (attemptIdx === 1) return Math.max(35, Math.round(base * 0.38));
    return Math.max(30, Math.round(base * 0.28));
  }
  // Auto mode: close an unresponsive submodel promptly and step down the ladder instead of burning the entire prompt window on one broken model
  if (attemptIdx === 0) return Math.min(300, Math.max(150, Math.round(base * 0.42)));
  if (attemptIdx === 1) return Math.min(240, Math.max(120, Math.round(base * 0.34)));
  if (attemptIdx === 2) return Math.min(180, Math.max(90, Math.round(base * 0.25)));
  return Math.min(135, Math.max(75, Math.round(base * 0.20)));
}

function isNonCascadableModelFailure(resObj) {
  if (!resObj) return false;
  if (resObj.creditsExhausted || resObj.openrouterLimit) return true;
  const txt = String(resObj.text || "");
  if (/needs an OpenRouter API key|API key not set yet|returned an error \(401\)|invalid api key|incorrect api key/i.test(txt)) {
    return true;
  }
  if (/ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ERR_INTERNET_DISCONNECTED/i.test(txt)) {
    return true;
  }
  return false;
}

const MODEL_UPDATE_PROVIDERS = [
  { provider: "gemini", prefix: "google/", company: "Google (Gemini)" },
  { provider: "codex", prefix: "openai/", company: "OpenAI (ChatGPT)" },
  { provider: "claude", prefix: "anthropic/", company: "Anthropic (Claude)" },
  { provider: "mistral", prefix: "mistralai/", company: "Mistral" },
  { provider: "deepseek", prefix: "deepseek/", company: "DeepSeek" },
  { provider: "grok", prefix: "x-ai/", company: "xAI (Grok)" },
  { provider: "perplexity", prefix: "perplexity/", company: "Perplexity" },
  { provider: "kimi", prefix: "moonshotai/", company: "Moonshot AI (Kimi)" },
  { provider: "ergo", prefix: "amazon/", company: "Amazon (Ergo)" },
];

const MODEL_UPDATES_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let modelUpdatesCache = { checkedAt: 0, payload: null };

function cleanModelShortLabel(rawName, openrouterId) {
  let s = String(rawName || "").trim();
  if (!s) s = String(openrouterId || "").split("/")[1] || String(openrouterId || "Model");
  s = s.replace(/^(Google|Anthropic|OpenAI|Mistral|Mistral AI|DeepSeek|xAI|Perplexity|MoonshotAI|Moonshot AI|Amazon):\s*/i, "").trim();
  return s.slice(0, 48) || "Latest Model";
}

function slugifyModelKey(openrouterId) {
  const slug = String(openrouterId || "").split("/")[1] || String(openrouterId || "");
  return slug.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "custom-model";
}

const DISALLOWED_MODEL_PATTERN = /(nano[-_ ]?banana|banana|image|imagen|pixtral|flux|dall[-_ ]?e|sora|veo|lyria|audio|speech|tts|whisper|embed|rerank|moderation|guard|safeguard|ocr|transcribe|realtime|live|computer[-_ ]?use|nova[-_ ]?reel|nova[-_ ]?canvas|music|video|learnlm|gemma|palm|bison|davinci|babbage|curie|codestral|devstral|mathstral|ministral|nemo|saba|voxtral|prover|codex[-_ ]?mini|\bflash\b|\bmini\b|\bnano\b|\blite\b|\bmicro\b|\btiny\b|\bsmall\b|\bhaiku\b|\binstant\b|distill)/i;

const PROVIDER_FLAGSHIP_PATTERNS = {
  gemini: /^google\/gemini-/i,
  claude: /^anthropic\/claude-/i,
  codex: /^openai\/(gpt-|o[3-9])/i,
  mistral: /^mistralai\/(mistral-large|magistral)/i,
  deepseek: /^deepseek\/deepseek-/i,
  grok: /^x-ai\/grok-/i,
  perplexity: /^perplexity\/sonar/i,
  kimi: /^moonshotai\/kimi-/i,
  ergo: /^amazon\/(ergo|nova-pro|nova-premier)/i,
};

function isDisallowedModelIdOrLabel(id, label = "") {
  const s = `${id || ""} ${label || ""}`.toLowerCase();
  if (!id || /:(free|beta|extended|nitro|floor|online|batch)/i.test(id)) return true;
  return DISALLOWED_MODEL_PATTERN.test(s);
}

function sanitizeCustomSubmodels(raw) {
  if (!raw || typeof raw !== "object") return {};
  const clean = {};
  for (const [provider, table] of Object.entries(raw)) {
    if (!table || typeof table !== "object") continue;
    const builtinOrIds = new Set(
      Object.values(SUBMODELS[provider] || {})
        .map((m) => String(m?.openrouterId || "").trim().toLowerCase())
        .filter(Boolean)
    );
    const kept = {};
    for (const [k, v] of Object.entries(table)) {
      if (!v || typeof v !== "object") continue;
      const orIdLower = String(v.openrouterId || "").trim().toLowerCase();
      if (orIdLower && builtinOrIds.has(orIdLower)) continue;
      if (SUBMODELS[provider] && SUBMODELS[provider][k]) continue;
      if (isDisallowedModelIdOrLabel(v.openrouterId || k, v.label || "")) continue;
      const strippedLabel = String(v.label || "")
        .replace(/^(?:Gemini|ChatGPT|GPT|Claude|Mistral|DeepSeek|Grok|Perplexity|Kimi|Amazon\s+Ergo|Ergo)\s+/i, "")
        .trim() || String(v.label || k);
      kept[k] = { ...v, label: strippedLabel };
    }
    if (Object.keys(kept).length > 0) clean[provider] = kept;
  }
  return clean;
}

function sanitizeDefaultSubmodels(rawDefaults, rawCustom) {
  if (!rawDefaults || typeof rawDefaults !== "object") return {};
  const cleanCustom = sanitizeCustomSubmodels(rawCustom);
  const legacyKeyMap = {
    "deepseek-v4-pro-0813": "v4-pro-0813",
    "claude-opus-5.6": "opus-5-6",
    "claude-sonnet-5.6": "sonnet-5-6",
  };
  const out = {};
  for (const [provider, rawKey] of Object.entries(rawDefaults)) {
    if (typeof rawKey !== "string") continue;
    const key = legacyKeyMap[rawKey] || rawKey;
    const builtin = SUBMODELS[provider]?.[key];
    const custom = cleanCustom[provider]?.[key];
    if (builtin || (custom && !isDisallowedModelIdOrLabel(custom.openrouterId || key, custom.label || ""))) {
      if (key !== DEFAULT_SUBMODELS[provider]) {
        out[provider] = key;
      }
    }
  }
  return out;
}

function isEligibleChatModel(modelObj, provider = "") {
  const id = typeof modelObj === "string" ? modelObj : String(modelObj?.id || "");
  const name = typeof modelObj === "object" && modelObj ? String(modelObj.name || "") : "";
  const desc = typeof modelObj === "object" && modelObj ? String(modelObj.description || "") : "";
  const arch = typeof modelObj === "object" && modelObj ? modelObj.architecture : null;

  if (isDisallowedModelIdOrLabel(id, name)) return false;
  if (provider && PROVIDER_FLAGSHIP_PATTERNS[provider] && !PROVIDER_FLAGSHIP_PATTERNS[provider].test(id)) {
    return false;
  }
  if (arch && Array.isArray(arch.output_modalities)) {
    const outs = arch.output_modalities.map((x) => String(x || "").toLowerCase());
    if (!outs.includes("text") || outs.some((x) => x !== "text")) return false;
  }
  if (arch && typeof arch.modality === "string" && arch.modality.includes("->")) {
    const outSide = arch.modality.split("->")[1].toLowerCase();
    if (/(image|audio|video)/.test(outSide)) return false;
  }
  if (/(image generation|generate images|text-to-image|image editing model|speech synthesis|audio generation)/i.test(desc)) {
    return false;
  }
  return true;
}

async function checkProviderModelUpdates(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && modelUpdatesCache.payload && now - modelUpdatesCache.checkedAt < MODEL_UPDATES_CACHE_TTL_MS) {
    return modelUpdatesCache.payload;
  }
  const settings = loadSettings();
  const headers = {};
  if (settings.openrouterApiKey) headers.Authorization = `Bearer ${settings.openrouterApiKey}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10000);
  let catalog = [];
  try {
    const r = await fetch("https://openrouter.ai/api/v1/models", { headers, signal: ac.signal });
    if (!r.ok) throw new Error(`OpenRouter catalog returned HTTP ${r.status}`);
    const j = await r.json();
    catalog = Array.isArray(j?.data) ? j.data : [];
    updateDynamicSecondaryCatalogFromOpenRouter(catalog);
  } finally {
    clearTimeout(timer);
  }

  const allSubs = getEffectiveSubmodels(settings);
  const allDefs = getEffectiveDefaults(settings);
  const dismissedSet = new Set(settings.dismissedModelUpdateIds || []);
  const updates = [];
  let unseenCount = 0;
  let totalNewCount = 0;

  for (const cfg of MODEL_UPDATE_PROVIDERS) {
    const builtinTable = SUBMODELS[cfg.provider] || {};
    const customTable = settings?.customSubmodels?.[cfg.provider] || {};
    const providerTable = allSubs[cfg.provider] || {};
    const builtInDefaultKey = DEFAULT_SUBMODELS[cfg.provider] || Object.keys(builtinTable)[0] || "";
    const builtInDefaultLabel = providerTable[builtInDefaultKey]?.label || builtinTable[builtInDefaultKey]?.label || builtInDefaultKey || "Default";
    const currentDefaultKey = allDefs[cfg.provider];
    const currentDefaultLabel = providerTable[currentDefaultKey]?.label || currentDefaultKey || "Default";
    const currentDefaultOrId = String(providerTable[currentDefaultKey]?.openrouterId || "").toLowerCase();

    const builtinIds = new Set(
      Object.values(builtinTable).map((m) => String(m?.openrouterId || "").toLowerCase()).filter(Boolean)
    );
    const lineupById = new Map();
    for (const [subKey, subVal] of Object.entries(providerTable)) {
      const orIdLower = String(subVal?.openrouterId || "").toLowerCase();
      if (!orIdLower) continue;
      const isCustom = Boolean(customTable && customTable[subKey] && !builtinTable[subKey]);
      if (!lineupById.has(orIdLower) || subKey === currentDefaultKey) {
        lineupById.set(orIdLower, { key: subKey, label: subVal?.label || subKey, isCustom });
      }
    }

    const vendorModels = catalog
      .filter((m) => m && typeof m.id === "string" && m.id.toLowerCase().startsWith(cfg.prefix) && isEligibleChatModel(m, cfg.provider))
      .sort((a, b) => Number(b.created || 0) - Number(a.created || 0));

    let maxBuiltinCreated = 0;
    for (const m of vendorModels) {
      if (builtinIds.has(m.id.toLowerCase())) {
        const c = Number(m.created || 0);
        if (c > maxBuiltinCreated) maxBuiltinCreated = c;
      }
    }
    if (maxBuiltinCreated === 0) {
      for (const m of vendorModels) {
        if (lineupById.has(m.id.toLowerCase())) {
          const c = Number(m.created || 0);
          if (c > maxBuiltinCreated) maxBuiltinCreated = c;
        }
      }
    }

    const unaddedCandidates = maxBuiltinCreated > 0
      ? vendorModels.filter((m) => !lineupById.has(m.id.toLowerCase()) && Number(m.created || 0) > maxBuiltinCreated).slice(0, 3)
      : [];

    const customAddedModels = [];
    const seenIdsLower = new Set(unaddedCandidates.map((m) => m.id.toLowerCase()));
    for (const [subKey, customVal] of Object.entries(customTable)) {
      if (!customVal || typeof customVal !== "object" || builtinTable[subKey]) continue;
      const orId = String(customVal.openrouterId || "").trim();
      if (!orId) continue;
      const orLower = orId.toLowerCase();
      if (seenIdsLower.has(orLower) || builtinIds.has(orLower)) continue;
      seenIdsLower.add(orLower);
      const liveMatch = vendorModels.find((vm) => vm.id.toLowerCase() === orLower);
      customAddedModels.push(liveMatch || {
        id: orId,
        name: customVal.label || orId,
        created: 0,
        context_length: 0,
      });
    }

    const combinedModels = [...unaddedCandidates, ...customAddedModels].sort(
      (a, b) => Number(b.created || 0) - Number(a.created || 0)
    );

    const newerModels = combinedModels.map((m) => {
      const idLower = String(m.id || "").toLowerCase();
      const lineupEntry = lineupById.get(idLower) || null;
      const inLineup = Boolean(lineupEntry);
      const isCustom = Boolean(lineupEntry?.isCustom);
      const submodelKey = lineupEntry ? lineupEntry.key : slugifyModelKey(m.id);
      const isDefault = Boolean(inLineup && (currentDefaultKey === submodelKey || (currentDefaultOrId && currentDefaultOrId === idLower)));
      const dismissed = !inLineup && dismissedSet.has(m.id);
      if (!inLineup) {
        if (!dismissed) unseenCount += 1;
        totalNewCount += 1;
      }
      return {
        id: m.id,
        name: String(m.name || m.id),
        shortLabel: lineupEntry?.label || cleanModelShortLabel(m.name, m.id),
        created: Number(m.created || 0),
        contextLength: Number(m.context_length || 0),
        inLineup,
        isCustom,
        submodelKey,
        isDefault,
        dismissed,
      };
    });

    if (newerModels.length > 0) {
      updates.push({
        provider: cfg.provider,
        company: cfg.company,
        builtInDefaultKey,
        builtInDefaultLabel,
        currentDefaultKey,
        currentDefaultLabel,
        newerModels,
      });
    }
  }

  const payload = {
    ok: true,
    checkedAt: new Date(now).toISOString(),
    updates,
    unseenCount,
    totalNewCount,
  };
  modelUpdatesCache = { checkedAt: now, payload };
  return payload;
}

function getTodayKey() {
  return new Date().toISOString().slice(0, 10);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, keyHex] = stored.split(":");
  if (!salt || !keyHex) return false;
  try {
    const derived = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(keyHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function parseCookies(req) {
  const header = String(req.headers.cookie || "");
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function createSessionToken(payload) {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [data, sig] = token.split(".");
  if (!data || !sig) return null;
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function makeSessionCookie(req, token, clear = false) {
  const isHttps = String(req.headers["x-forwarded-proto"] || "").includes("https");
  const parts = [
    `mc_session=${clear ? "" : encodeURIComponent(token)}`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    clear ? "Max-Age=0" : "Max-Age=2592000",
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function normSyncEmail(v) {
  return String(v || "").trim().toLowerCase();
}

function normSyncTextKey(v) {
  return String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function toSyncEpochMs(iso) {
  if (!iso) return 0;
  const ms = Date.parse(String(iso));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function maxSyncIso(a, b) {
  const ma = toSyncEpochMs(a);
  const mb = toSyncEpochMs(b);
  if (!ma && !mb) return null;
  return ma >= mb ? String(a) : String(b);
}

function minSyncIso(a, b) {
  const ma = toSyncEpochMs(a);
  const mb = toSyncEpochMs(b);
  if (ma && mb) return ma <= mb ? String(a) : String(b);
  return ma ? String(a) : (mb ? String(b) : null);
}

function normalizeDeletedUsersSync(raw) {
  const cutoffMs = Date.now() - 180 * 86400 * 1000;
  const cleanMap = (obj) => {
    const out = {};
    if (!obj || typeof obj !== "object") return out;
    for (const [k, v] of Object.entries(obj)) {
      const key = String(k || "").trim().toLowerCase();
      const ms = toSyncEpochMs(v);
      if (key && ms >= cutoffMs) out[key] = new Date(ms).toISOString();
    }
    return out;
  };
  return {
    guests: cleanMap(raw?.guests),
    inviteRequests: cleanMap(raw?.inviteRequests),
    welcomeInvites: cleanMap(raw?.welcomeInvites),
  };
}

function ensureDeletedUsersSync(users) {
  users.deletedUsersSync = normalizeDeletedUsersSync(users?.deletedUsersSync);
  return users.deletedUsersSync;
}

function loadUsers() {
  const empty = {
    host: null,
    guests: [],
    inviteRequests: [],
    welcomeInvites: [],
    deletedUsersSync: { guests: {}, inviteRequests: {}, welcomeInvites: {} },
  };
  try {
    if (!fs.existsSync(USERS_PATH)) return empty;
    const parsed = JSON.parse(fs.readFileSync(USERS_PATH, "utf8"));
    return {
      host: parsed && typeof parsed.host === "object" ? parsed.host : null,
      guests: Array.isArray(parsed?.guests) ? parsed.guests : [],
      inviteRequests: Array.isArray(parsed?.inviteRequests) ? parsed.inviteRequests : [],
      welcomeInvites: Array.isArray(parsed?.welcomeInvites) ? parsed.welcomeInvites : [],
      deletedUsersSync: normalizeDeletedUsersSync(parsed?.deletedUsersSync),
    };
  } catch {
    return empty;
  }
}

function saveUsers(users, opts = {}) {
  ensureDeletedUsersSync(users);
  if (!Array.isArray(users.welcomeInvites)) users.welcomeInvites = [];
  if (!Array.isArray(users.inviteRequests)) users.inviteRequests = [];
  if (!Array.isArray(users.guests)) users.guests = [];
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2), { encoding: "utf8", mode: 0o600 });
  if (!CLOUD_MODE && !opts.skipSyncTrigger) {
    scheduleLocalCloudSync("users", 1200);
  }
}

const inviteRequestRateMap = new Map();

function summarizeInviteRequest(r) {
  return {
    id: String(r?.id || ""),
    email: String(r?.email || ""),
    name: String(r?.name || ""),
    note: String(r?.note || ""),
    createdAt: r?.createdAt || null,
    updatedAt: r?.updatedAt || r?.createdAt || null,
  };
}

function getWelcomeInviteSenderScope(w) {
  const role = w && w.invitedByRole === "guest" ? "guest" : "host";
  if (role === "guest") {
    const em = normSyncEmail(w?.invitedByEmail);
    return em ? `guest:${em}` : `guest_id:${String(w?.invitedByGuestId || "")}`;
  }
  return "host";
}

function getWelcomeInviteKey(w, overrideScope = "") {
  const scope = overrideScope || getWelcomeInviteSenderScope(w);
  const em = normSyncEmail(w?.email);
  if (em) return `${scope}|email:${em}`;
  const nm = normSyncTextKey(w?.name);
  if (nm) return `${scope}|name:${nm}`;
  return `${scope}|id:${String(w?.id || "").trim().toLowerCase()}`;
}

function summarizeWelcomeInvite(w) {
  return {
    id: String(w?.id || ""),
    email: normSyncEmail(w?.email),
    name: String(w?.name || "").trim(),
    note: String(w?.note || "").trim(),
    via: ["email", "share", "copy"].includes(w?.via) ? w.via : "email",
    sentAt: w?.sentAt || w?.updatedAt || null,
    firstSentAt: w?.firstSentAt || w?.sentAt || null,
    updatedAt: w?.updatedAt || w?.sentAt || null,
    sendCount: Math.max(1, Math.floor(Number(w?.sendCount || 1))),
    invitedByRole: w?.invitedByRole === "guest" ? "guest" : "host",
    invitedByEmail: normSyncEmail(w?.invitedByEmail),
    invitedByGuestId: w?.invitedByGuestId || null,
  };
}

function doesWelcomeInviteBelongToUser(w, users, reqUser) {
  if (!w || typeof w !== "object") return false;
  if (!reqUser || reqUser.role === "host") {
    return w.invitedByRole !== "guest";
  }
  if (w.invitedByRole !== "guest") return false;
  const uEmail = normSyncEmail(reqUser.email);
  const wEmail = normSyncEmail(w.invitedByEmail);
  if (reqUser.id && w.invitedByGuestId && w.invitedByGuestId === reqUser.id) return true;
  if (uEmail && wEmail && uEmail === wEmail) return true;
  return false;
}

function listWelcomeInvitesForUser(users, reqUser) {
  const arr = Array.isArray(users?.welcomeInvites) ? users.welcomeInvites : [];
  return arr
    .filter((w) => doesWelcomeInviteBelongToUser(w, users, reqUser))
    .slice()
    .sort((a, b) => toSyncEpochMs(b?.sentAt || b?.updatedAt) - toSyncEpochMs(a?.sentAt || a?.updatedAt))
    .map(summarizeWelcomeInvite);
}

function recordWelcomeInvites(users, reqUser, { emails = [], name = "", note = "", via = "email" } = {}) {
  if (!Array.isArray(users.welcomeInvites)) users.welcomeInvites = [];
  const del = ensureDeletedUsersSync(users);
  const cleanEmails = (Array.isArray(emails) ? emails : [emails])
    .flatMap((x) => String(x || "").split(/[,;]+/))
    .map((x) => normSyncEmail(x))
    .filter((x) => x && x.includes("@"));
  const cleanName = String(name || "").trim().slice(0, 80);
  const cleanNote = String(note || "").trim().slice(0, 500);
  const cleanVia = ["email", "share", "copy"].includes(via) ? via : "email";
  const isGuestSender = Boolean(reqUser && reqUser.role === "guest");
  const senderRole = isGuestSender ? "guest" : "host";
  const senderEmail = isGuestSender
    ? normSyncEmail(reqUser.email)
    : normSyncEmail(resolveHostSignedInEmail(users));
  const senderGuestId = isGuestSender ? (reqUser.id || null) : null;
  const targets = cleanEmails.length > 0
    ? cleanEmails.map((em) => ({ email: em, name: cleanEmails.length === 1 ? cleanName : "" }))
    : (cleanName ? [{ email: "", name: cleanName }] : []);
  if (targets.length === 0) return [];
  const nowIso = new Date().toISOString();
  const touched = [];
  for (const t of targets) {
    const probe = {
      email: t.email,
      name: t.name,
      invitedByRole: senderRole,
      invitedByEmail: senderEmail,
      invitedByGuestId: senderGuestId,
    };
    const key = getWelcomeInviteKey(probe);
    delete del.welcomeInvites[key];
    let item = users.welcomeInvites.find((w) => getWelcomeInviteKey(w) === key);
    if (item) {
      if (t.email) item.email = t.email;
      if (t.name) item.name = t.name;
      if (cleanNote) item.note = cleanNote;
      item.via = cleanVia;
      item.sentAt = nowIso;
      item.updatedAt = nowIso;
      item.sendCount = Math.max(1, Math.floor(Number(item.sendCount || 1))) + 1;
      item.invitedByRole = senderRole;
      if (senderEmail && senderEmail !== "local@host") item.invitedByEmail = senderEmail;
      if (senderGuestId) item.invitedByGuestId = senderGuestId;
    } else {
      item = {
        id: "wi_" + crypto.randomBytes(6).toString("hex"),
        email: t.email,
        name: t.name,
        note: cleanNote,
        via: cleanVia,
        sentAt: nowIso,
        firstSentAt: nowIso,
        updatedAt: nowIso,
        sendCount: 1,
        invitedByRole: senderRole,
        invitedByEmail: senderEmail,
        invitedByGuestId: senderGuestId,
      };
      users.welcomeInvites.unshift(item);
    }
    touched.push(summarizeWelcomeInvite(item));
  }
  if (users.welcomeInvites.length > 500) users.welcomeInvites.length = 500;
  return touched;
}

function sanitizeGuestForSyncWire(g) {
  const u = ensureGuestUsageShape(g);
  return {
    id: String(g?.id || ""),
    email: normSyncEmail(g?.email),
    name: String(g?.name || "").trim().slice(0, 80),
    role: getGuestRole(g),
    hasPassword: Boolean(g?.passwordHash || g?.remoteActivated),
    hasGuestApiKey: Boolean(g?.guestOpenrouterApiKey || g?.remoteHasGuestApiKey),
    apiMode: g?.apiMode === "guest" ? "guest" : "host",
    hostApiDailyLimit: Number.isFinite(Number(g?.hostApiDailyLimit)) ? Math.max(-1, Math.floor(Number(g.hostApiDailyLimit))) : DEFAULT_HOST_API_DAILY_LIMIT,
    donatedHostCredits: Math.max(0, Math.floor(Number(g?.donatedHostCredits || 0))),
    creditDonationsDaily: g?.creditDonationsDaily && typeof g.creditDonationsDaily === "object" ? g.creditDonationsDaily : {},
    totalCreditsDonated: Math.max(0, Math.floor(Number(g?.totalCreditsDonated || 0))),
    grantHostWorkAccess: Boolean(g?.grantHostWorkAccess),
    inviteMessage: String(g?.inviteMessage || "").slice(0, 1000),
    invitedByGuestId: g?.invitedByGuestId || null,
    invitedByName: String(g?.invitedByName || ""),
    invitedByEmail: normSyncEmail(g?.invitedByEmail),
    usage: JSON.parse(JSON.stringify(u)),
    invitedAt: g?.invitedAt || null,
    inviteEmailSentAt: g?.inviteEmailSentAt || null,
    lastActiveAt: g?.lastActiveAt || null,
    activatedAt: g?.activatedAt || null,
    updatedAt: g?.updatedAt || g?.inviteEmailSentAt || g?.invitedAt || null,
  };
}

function mergeUsageBucketsSync(curUsage, inUsage) {
  const target = { usage: curUsage ? JSON.parse(JSON.stringify(curUsage)) : {} };
  const dst = ensureGuestUsageShape(target);
  const srcHolder = { usage: inUsage && typeof inUsage === "object" ? JSON.parse(JSON.stringify(inUsage)) : {} };
  const src = ensureGuestUsageShape(srcHolder);
  for (const bucketKey of ["hostApi", "guestApi"]) {
    const dB = dst[bucketKey];
    const sB = src[bucketKey];
    const allDays = new Set([...Object.keys(dB.daily || {}), ...Object.keys(sB.daily || {})]);
    let sumPrompts = 0;
    let sumModels = 0;
    let sumElapsed = 0;
    let sumCost = 0;
    for (const day of allDays) {
      const a = dB.daily[day] || {};
      const b = sB.daily[day] || {};
      const mergedDay = {
        prompts: Math.max(Number(a.prompts || 0), Number(b.prompts || 0)),
        models: Math.max(Number(a.models || 0), Number(b.models || 0)),
        elapsedMs: Math.max(Number(a.elapsedMs || 0), Number(b.elapsedMs || 0)),
        costUsd: Math.max(Number(a.costUsd || 0), Number(b.costUsd || 0)),
      };
      dB.daily[day] = mergedDay;
      sumPrompts += mergedDay.prompts;
      sumModels += mergedDay.models;
      sumElapsed += mergedDay.elapsedMs;
      sumCost += mergedDay.costUsd;
    }
    dB.totalPrompts = Math.max(Number(dB.totalPrompts || 0), Number(sB.totalPrompts || 0), sumPrompts);
    dB.totalModels = Math.max(Number(dB.totalModels || 0), Number(sB.totalModels || 0), sumModels);
    dB.totalElapsedMs = Math.max(Number(dB.totalElapsedMs || 0), Number(sB.totalElapsedMs || 0), sumElapsed);
    dB.totalCostUsd = Math.max(Number(dB.totalCostUsd || 0), Number(sB.totalCostUsd || 0), sumCost);
    const allModels = new Set([...Object.keys(dB.modelCounts || {}), ...Object.keys(sB.modelCounts || {})]);
    for (const mk of allModels) {
      dB.modelCounts[mk] = Math.max(Number(dB.modelCounts[mk] || 0), Number(sB.modelCounts[mk] || 0));
    }
  }
  return dst;
}

function buildInvitesSyncPayload(users, syncActor) {
  const role = syncActor && syncActor.role === "guest" ? "guest" : "host";
  const actorEmail = normSyncEmail(syncActor?.email);
  const del = normalizeDeletedUsersSync(users?.deletedUsersSync);
  if (role === "guest") {
    const subguests = (users?.guests || [])
      .filter((g) => {
        if (!g || !normSyncEmail(g.email)) return false;
        if (syncActor.isLocalPeer) return true;
        return g.role === "subguest" && (
          (syncActor.id && g.invitedByGuestId === syncActor.id) ||
          (actorEmail && normSyncEmail(g.invitedByEmail) === actorEmail)
        );
      })
      .map((g) => {
        const s = sanitizeGuestForSyncWire(g);
        s.role = "subguest";
        if (actorEmail) s.invitedByEmail = actorEmail;
        return s;
      });
    const welcomeInvites = (users?.welcomeInvites || [])
      .filter((w) => {
        if (!w) return false;
        if (syncActor.isLocalPeer && w.invitedByRole !== "guest") return true;
        return w.invitedByRole === "guest" && (
          (syncActor.id && w.invitedByGuestId === syncActor.id) ||
          (actorEmail && normSyncEmail(w.invitedByEmail) === actorEmail)
        );
      })
      .map((w) => {
        const sw = summarizeWelcomeInvite(w);
        sw.invitedByRole = "guest";
        if (actorEmail) sw.invitedByEmail = actorEmail;
        return sw;
      });
    const scopedWelcomeTombstones = {};
    const guestPrefix = actorEmail ? `guest:${actorEmail}|` : "";
    for (const [k, ts] of Object.entries(del.welcomeInvites || {})) {
      if ((guestPrefix && k.startsWith(guestPrefix)) || (syncActor.isLocalPeer && k.startsWith("host|"))) {
        const normalizedKey = guestPrefix && k.startsWith("host|") ? `${guestPrefix}${k.slice(5)}` : k;
        scopedWelcomeTombstones[normalizedKey] = ts;
      }
    }
    return {
      scope: "guest",
      email: actorEmail,
      guests: subguests,
      inviteRequests: [],
      welcomeInvites,
      deletedUsersSync: {
        guests: del.guests,
        inviteRequests: {},
        welcomeInvites: scopedWelcomeTombstones,
      },
    };
  }
  const guests = (users?.guests || [])
    .filter((g) => g && normSyncEmail(g.email))
    .map(sanitizeGuestForSyncWire);
  const inviteRequests = (users?.inviteRequests || [])
    .filter((r) => r && normSyncEmail(r.email))
    .map(summarizeInviteRequest);
  const welcomeInvites = (users?.welcomeInvites || [])
    .filter((w) => w && w.invitedByRole !== "guest" && (normSyncEmail(w.email) || normSyncTextKey(w.name)))
    .map((w) => {
      const sw = summarizeWelcomeInvite(w);
      sw.invitedByRole = "host";
      if (actorEmail && (!sw.invitedByEmail || sw.invitedByEmail === "local@host")) {
        sw.invitedByEmail = actorEmail;
      }
      return sw;
    });
  return {
    scope: "host",
    email: actorEmail,
    guests,
    inviteRequests,
    welcomeInvites,
    deletedUsersSync: del,
  };
}

function mergeInvitesSyncIntoUsers(users, incomingSync, syncActor) {
  if (!incomingSync || typeof incomingSync !== "object") return false;
  const beforeJson = JSON.stringify(users);
  const isGuestScope = Boolean(syncActor && syncActor.role === "guest");
  const actorEmail = normSyncEmail(syncActor?.email);
  const del = ensureDeletedUsersSync(users);
  const inDel = normalizeDeletedUsersSync(incomingSync.deletedUsersSync);

  if (!isGuestScope && syncActor?.isLocalPeer && actorEmail && users.host && (!users.host.email || users.host.email === "local@host")) {
    users.host.email = actorEmail;
  }

  // 1. Merge tombstones
  for (const [k, ts] of Object.entries(inDel.guests || {})) {
    if (isGuestScope) {
      const existingOther = (users.guests || []).find((g) => normSyncEmail(g?.email) === k);
      if (existingOther && !syncActor.isLocalPeer && !(existingOther.role === "subguest" && (existingOther.invitedByGuestId === syncActor.id || normSyncEmail(existingOther.invitedByEmail) === actorEmail))) {
        continue;
      }
    }
    del.guests[k] = maxSyncIso(del.guests[k], ts) || ts;
  }
  if (!isGuestScope) {
    for (const [k, ts] of Object.entries(inDel.inviteRequests || {})) {
      del.inviteRequests[k] = maxSyncIso(del.inviteRequests[k], ts) || ts;
    }
  }
  for (const [rawKey, ts] of Object.entries(inDel.welcomeInvites || {})) {
    let k = rawKey;
    if (isGuestScope && syncActor.isLocalPeer && actorEmail && k.startsWith(`guest:${actorEmail}|`)) {
      k = `host|${k.slice((`guest:${actorEmail}|`).length)}`;
    }
    if (isGuestScope && !syncActor.isLocalPeer && actorEmail && !k.startsWith(`guest:${actorEmail}|`)) {
      continue;
    }
    if (!isGuestScope && !k.startsWith("host|")) continue;
    del.welcomeInvites[k] = maxSyncIso(del.welcomeInvites[k], ts) || ts;
  }

  // 2. Merge guests / subguests
  const hostEmail = normSyncEmail(users?.host?.email || (!isGuestScope ? actorEmail : ""));
  const inGuests = Array.isArray(incomingSync.guests) ? incomingSync.guests : [];
  for (const rawIn of inGuests) {
    const em = normSyncEmail(rawIn?.email);
    if (!em || !em.includes("@")) continue;
    if (hostEmail && em === hostEmail) continue;
    const inItemMs = toSyncEpochMs(rawIn?.updatedAt || rawIn?.inviteEmailSentAt || rawIn?.invitedAt);
    const delMs = toSyncEpochMs(del.guests[em]);
    if (delMs > 0 && delMs >= inItemMs) continue;
    if (delMs > 0 && inItemMs > delMs) delete del.guests[em];

    const existing = users.guests.find((g) => normSyncEmail(g?.email) === em);
    if (existing) {
      if (isGuestScope && !syncActor.isLocalPeer) {
        const ownedByActor = existing.role === "subguest" && (
          (syncActor.id && existing.invitedByGuestId === syncActor.id) ||
          (actorEmail && normSyncEmail(existing.invitedByEmail) === actorEmail)
        );
        if (!ownedByActor) continue;
      }
      const curMs = toSyncEpochMs(existing.updatedAt || existing.inviteEmailSentAt || existing.invitedAt);
      const incomingNewer = inItemMs > curMs;
      if (incomingNewer) {
        if (rawIn.name) existing.name = String(rawIn.name).trim().slice(0, 80);
        if (!isGuestScope) {
          existing.role = rawIn.role === "subguest" ? "subguest" : "guest";
          if (Number.isFinite(Number(rawIn.hostApiDailyLimit))) {
            existing.hostApiDailyLimit = Math.max(-1, Math.floor(Number(rawIn.hostApiDailyLimit)));
          }
        }
        if (typeof rawIn.inviteMessage === "string") existing.inviteMessage = rawIn.inviteMessage.slice(0, 1000);
        if (typeof rawIn.grantHostWorkAccess === "boolean") existing.grantHostWorkAccess = rawIn.grantHostWorkAccess;
        if (rawIn.apiMode === "guest" || rawIn.apiMode === "host") existing.apiMode = rawIn.apiMode;
        if (Number.isFinite(Number(rawIn.donatedHostCredits))) {
          existing.donatedHostCredits = Math.max(0, Math.floor(Number(rawIn.donatedHostCredits)));
        }
      } else if (!existing.name && rawIn.name) {
        existing.name = String(rawIn.name).trim().slice(0, 80);
      }
      if (rawIn.hasPassword && !existing.passwordHash) existing.remoteActivated = true;
      if (rawIn.hasGuestApiKey && !existing.guestOpenrouterApiKey) existing.remoteHasGuestApiKey = true;
      existing.invitedAt = minSyncIso(existing.invitedAt, rawIn.invitedAt) || existing.invitedAt || rawIn.invitedAt || new Date().toISOString();
      existing.inviteEmailSentAt = maxSyncIso(existing.inviteEmailSentAt, rawIn.inviteEmailSentAt);
      existing.lastActiveAt = maxSyncIso(existing.lastActiveAt, rawIn.lastActiveAt);
      existing.activatedAt = minSyncIso(existing.activatedAt, rawIn.activatedAt);
      existing.updatedAt = maxSyncIso(existing.updatedAt, rawIn.updatedAt) || existing.inviteEmailSentAt || existing.invitedAt;
      if (rawIn.creditDonationsDaily && typeof rawIn.creditDonationsDaily === "object") {
        if (!existing.creditDonationsDaily || typeof existing.creditDonationsDaily !== "object") existing.creditDonationsDaily = {};
        for (const [dKey, amt] of Object.entries(rawIn.creditDonationsDaily)) {
          existing.creditDonationsDaily[dKey] = Math.max(Number(existing.creditDonationsDaily[dKey] || 0), Number(amt || 0));
        }
      }
      existing.totalCreditsDonated = Math.max(Number(existing.totalCreditsDonated || 0), Number(rawIn.totalCreditsDonated || 0));
      existing.usage = mergeUsageBucketsSync(existing.usage, rawIn.usage);
      if (isGuestScope && !syncActor.isLocalPeer && syncActor.id) {
        existing.role = "subguest";
        existing.invitedByGuestId = syncActor.id;
        existing.invitedByEmail = actorEmail;
        if (syncActor.name) existing.invitedByName = syncActor.name;
      } else if (!isGuestScope && existing.role === "subguest" && !existing.invitedByGuestId && rawIn.invitedByEmail) {
        const parentG = users.guests.find((pg) => normSyncEmail(pg?.email) === normSyncEmail(rawIn.invitedByEmail));
        if (parentG) existing.invitedByGuestId = parentG.id;
        existing.invitedByEmail = normSyncEmail(rawIn.invitedByEmail);
        if (rawIn.invitedByName) existing.invitedByName = String(rawIn.invitedByName);
      }
    } else {
      const role = isGuestScope && !syncActor.isLocalPeer ? "subguest" : (rawIn.role === "subguest" ? "subguest" : "guest");
      let invitedByGuestId = rawIn.invitedByGuestId || null;
      let invitedByEmail = normSyncEmail(rawIn.invitedByEmail);
      let invitedByName = String(rawIn.invitedByName || "");
      if (isGuestScope && !syncActor.isLocalPeer) {
        invitedByGuestId = syncActor.id || null;
        invitedByEmail = actorEmail;
        invitedByName = syncActor.name || actorEmail;
      } else if (role === "subguest" && invitedByEmail) {
        const parentG = users.guests.find((pg) => normSyncEmail(pg?.email) === invitedByEmail);
        if (parentG) invitedByGuestId = parentG.id;
      }
      const created = {
        id: String(rawIn.id || "").trim() || (role === "subguest" ? "sub_" + crypto.randomBytes(6).toString("hex") : crypto.randomUUID()),
        email: em,
        name: String(rawIn.name || em.split("@")[0]).trim().slice(0, 80),
        role,
        passwordHash: "",
        remoteActivated: Boolean(rawIn.hasPassword),
        apiMode: role === "subguest" ? (Number(rawIn.donatedHostCredits || 0) > 0 ? "host" : "guest") : (rawIn.apiMode === "guest" ? "guest" : "host"),
        guestOpenrouterApiKey: "",
        remoteHasGuestApiKey: Boolean(rawIn.hasGuestApiKey),
        hostApiDailyLimit: role === "subguest" ? 0 : (Number.isFinite(Number(rawIn.hostApiDailyLimit)) ? Math.max(-1, Math.floor(Number(rawIn.hostApiDailyLimit))) : DEFAULT_HOST_API_DAILY_LIMIT),
        donatedHostCredits: Math.max(0, Math.floor(Number(rawIn.donatedHostCredits || 0))),
        creditDonationsDaily: rawIn.creditDonationsDaily && typeof rawIn.creditDonationsDaily === "object" ? rawIn.creditDonationsDaily : {},
        totalCreditsDonated: Math.max(0, Math.floor(Number(rawIn.totalCreditsDonated || 0))),
        grantHostWorkAccess: Boolean(rawIn.grantHostWorkAccess),
        inviteMessage: String(rawIn.inviteMessage || "").slice(0, 1000),
        ...(role === "subguest" ? { invitedByGuestId, invitedByName, invitedByEmail } : {}),
        usage: mergeUsageBucketsSync(null, rawIn.usage),
        invitedAt: rawIn.invitedAt || new Date().toISOString(),
        inviteEmailSentAt: rawIn.inviteEmailSentAt || null,
        lastActiveAt: rawIn.lastActiveAt || null,
        activatedAt: rawIn.activatedAt || null,
        updatedAt: rawIn.updatedAt || rawIn.inviteEmailSentAt || rawIn.invitedAt || new Date().toISOString(),
      };
      users.guests.push(created);
    }
  }

  // Apply guest tombstones to local list
  users.guests = (users.guests || []).filter((g) => {
    const em = normSyncEmail(g?.email);
    if (!em) return false;
    if (isGuestScope && !syncActor.isLocalPeer) {
      const owned = g.role === "subguest" && ((syncActor.id && g.invitedByGuestId === syncActor.id) || (actorEmail && normSyncEmail(g.invitedByEmail) === actorEmail));
      if (!owned) return true;
    }
    const itemMs = toSyncEpochMs(g.updatedAt || g.inviteEmailSentAt || g.invitedAt);
    const delMs = toSyncEpochMs(del.guests[em]);
    return !(delMs > 0 && delMs >= itemMs);
  });
  users.guests.sort((a, b) => toSyncEpochMs(b?.invitedAt || b?.updatedAt) - toSyncEpochMs(a?.invitedAt || a?.updatedAt));

  // 3. Merge inviteRequests (Host scope only)
  if (!isGuestScope) {
    const guestEmailSet = new Set((users.guests || []).map((g) => normSyncEmail(g?.email)).filter(Boolean));
    const inReqs = Array.isArray(incomingSync.inviteRequests) ? incomingSync.inviteRequests : [];
    for (const rawR of inReqs) {
      const em = normSyncEmail(rawR?.email);
      if (!em || !em.includes("@") || guestEmailSet.has(em) || (hostEmail && em === hostEmail)) continue;
      const rMs = toSyncEpochMs(rawR?.updatedAt || rawR?.createdAt);
      const delMs = toSyncEpochMs(del.inviteRequests[em]);
      if (delMs > 0 && delMs >= rMs) continue;
      if (delMs > 0 && rMs > delMs) delete del.inviteRequests[em];
      const existingR = (users.inviteRequests || []).find((r) => normSyncEmail(r?.email) === em);
      if (existingR) {
        const curMs = toSyncEpochMs(existingR.updatedAt || existingR.createdAt);
        if (rMs > curMs) {
          if (rawR.name) existingR.name = String(rawR.name).trim().slice(0, 80);
          if (rawR.note) existingR.note = String(rawR.note).trim().slice(0, 800);
          existingR.updatedAt = rawR.updatedAt || rawR.createdAt;
        }
        existingR.createdAt = minSyncIso(existingR.createdAt, rawR.createdAt) || existingR.createdAt;
      } else {
        users.inviteRequests.push({
          id: String(rawR.id || "").trim() || crypto.randomUUID(),
          email: em,
          name: String(rawR.name || "").trim().slice(0, 80),
          note: String(rawR.note || "").trim().slice(0, 800),
          createdAt: rawR.createdAt || new Date().toISOString(),
          updatedAt: rawR.updatedAt || rawR.createdAt || new Date().toISOString(),
        });
      }
    }
    users.inviteRequests = (users.inviteRequests || []).filter((r) => {
      const em = normSyncEmail(r?.email);
      if (!em || guestEmailSet.has(em)) return false;
      const rMs = toSyncEpochMs(r.updatedAt || r.createdAt);
      const delMs = toSyncEpochMs(del.inviteRequests[em]);
      return !(delMs > 0 && delMs >= rMs);
    });
    users.inviteRequests.sort((a, b) => toSyncEpochMs(b?.updatedAt || b?.createdAt) - toSyncEpochMs(a?.updatedAt || a?.createdAt));
  }

  // 4. Merge welcomeInvites
  if (!Array.isArray(users.welcomeInvites)) users.welcomeInvites = [];
  const targetWelcomeRole = (isGuestScope && !syncActor.isLocalPeer) ? "guest" : "host";
  const targetWelcomeScope = targetWelcomeRole === "guest" ? `guest:${actorEmail}` : "host";
  const inWelcome = Array.isArray(incomingSync.welcomeInvites) ? incomingSync.welcomeInvites : [];
  for (const rawW of inWelcome) {
    const em = normSyncEmail(rawW?.email);
    const nm = String(rawW?.name || "").trim().slice(0, 80);
    if (!em && !nm) continue;
    const normalizedIn = {
      id: String(rawW?.id || "").trim() || ("wi_" + crypto.randomBytes(6).toString("hex")),
      email: em,
      name: nm,
      note: String(rawW?.note || "").trim().slice(0, 500),
      via: ["email", "share", "copy"].includes(rawW?.via) ? rawW.via : "email",
      sentAt: rawW?.sentAt || rawW?.updatedAt || new Date().toISOString(),
      firstSentAt: rawW?.firstSentAt || rawW?.sentAt || new Date().toISOString(),
      updatedAt: rawW?.updatedAt || rawW?.sentAt || new Date().toISOString(),
      sendCount: Math.max(1, Math.floor(Number(rawW?.sendCount || 1))),
      invitedByRole: targetWelcomeRole,
      invitedByEmail: actorEmail || normSyncEmail(rawW?.invitedByEmail),
      invitedByGuestId: targetWelcomeRole === "guest" ? (syncActor?.id || rawW?.invitedByGuestId || null) : null,
    };
    const key = getWelcomeInviteKey(normalizedIn, targetWelcomeScope);
    const wMs = toSyncEpochMs(normalizedIn.updatedAt || normalizedIn.sentAt);
    const delMs = toSyncEpochMs(del.welcomeInvites[key]);
    if (delMs > 0 && delMs >= wMs) continue;
    if (delMs > 0 && wMs > delMs) delete del.welcomeInvites[key];

    const existingW = users.welcomeInvites.find((w) => getWelcomeInviteKey(w) === key);
    if (existingW) {
      const curMs = toSyncEpochMs(existingW.updatedAt || existingW.sentAt);
      if (wMs > curMs) {
        if (normalizedIn.name) existingW.name = normalizedIn.name;
        if (normalizedIn.note) existingW.note = normalizedIn.note;
        existingW.via = normalizedIn.via;
        existingW.sentAt = maxSyncIso(existingW.sentAt, normalizedIn.sentAt) || normalizedIn.sentAt;
        existingW.updatedAt = normalizedIn.updatedAt;
      } else {
        if (!existingW.name && normalizedIn.name) existingW.name = normalizedIn.name;
        if (!existingW.note && normalizedIn.note) existingW.note = normalizedIn.note;
      }
      existingW.firstSentAt = minSyncIso(existingW.firstSentAt, normalizedIn.firstSentAt) || existingW.sentAt;
      existingW.sendCount = Math.max(Number(existingW.sendCount || 1), Number(normalizedIn.sendCount || 1));
      if (actorEmail && (!existingW.invitedByEmail || existingW.invitedByEmail === "local@host")) {
        existingW.invitedByEmail = actorEmail;
      }
      if (targetWelcomeRole === "guest" && syncActor?.id) existingW.invitedByGuestId = syncActor.id;
    } else {
      users.welcomeInvites.push(normalizedIn);
    }
  }
  users.welcomeInvites = users.welcomeInvites.filter((w) => {
    if (!w) return false;
    const scope = getWelcomeInviteSenderScope(w);
    if (scope !== targetWelcomeScope) return true;
    const key = getWelcomeInviteKey(w, targetWelcomeScope);
    const wMs = toSyncEpochMs(w.updatedAt || w.sentAt);
    const delMs = toSyncEpochMs(del.welcomeInvites[key]);
    return !(delMs > 0 && delMs >= wMs);
  });
  users.welcomeInvites.sort((a, b) => toSyncEpochMs(b?.sentAt || b?.updatedAt) - toSyncEpochMs(a?.sentAt || a?.updatedAt));

  return beforeJson !== JSON.stringify(users);
}

function ensureGuestUsageShape(guest) {
  if (!guest.usage || typeof guest.usage !== "object") guest.usage = {};
  for (const key of ["hostApi", "guestApi"]) {
    if (!guest.usage[key] || typeof guest.usage[key] !== "object") {
      guest.usage[key] = { totalPrompts: 0, totalModels: 0, totalElapsedMs: 0, modelCounts: {}, daily: {} };
    }
    if (!guest.usage[key].daily || typeof guest.usage[key].daily !== "object") {
      guest.usage[key].daily = {};
    }
    if (!guest.usage[key].modelCounts || typeof guest.usage[key].modelCounts !== "object") {
      guest.usage[key].modelCounts = {};
    }
  }
  return guest.usage;
}

function getGuestTodayStats(guest) {
  const u = ensureGuestUsageShape(guest);
  const today = getTodayKey();
  const hDay = u.hostApi.daily[today] || { prompts: 0, models: 0, elapsedMs: 0, costUsd: 0 };
  const gDay = u.guestApi.daily[today] || { prompts: 0, models: 0, elapsedMs: 0, costUsd: 0 };
  const donatedToday = Math.max(0, Math.floor(Number(guest?.creditDonationsDaily?.[today] || 0)));
  const donatedPool = Math.max(0, Math.floor(Number(guest?.donatedHostCredits || 0)));
  const combinedModelCounts = {};
  for (const src of [u.hostApi.modelCounts, u.guestApi.modelCounts]) {
    for (const [m, cnt] of Object.entries(src || {})) {
      combinedModelCounts[m] = (combinedModelCounts[m] || 0) + Number(cnt || 0);
    }
  }
  return {
    today,
    hostApiTodayPrompts: Number(hDay.prompts || 0),
    hostCreditsDonatedToday: donatedToday,
    donatedHostCredits: donatedPool,
    hostApiTodayModels: Number(hDay.models || 0),
    hostApiTodayElapsedMs: Number(hDay.elapsedMs || 0),
    hostApiTodayCostUsd: Number(hDay.costUsd || 0),
    hostApiTotalPrompts: Number(u.hostApi.totalPrompts || 0),
    hostApiTotalModels: Number(u.hostApi.totalModels || 0),
    hostApiTotalElapsedMs: Number(u.hostApi.totalElapsedMs || 0),
    hostApiTotalCostUsd: Number(u.hostApi.totalCostUsd || 0),
    hostApiModelCounts: u.hostApi.modelCounts || {},
    guestApiTodayPrompts: Number(gDay.prompts || 0),
    guestApiTodayModels: Number(gDay.models || 0),
    guestApiTodayElapsedMs: Number(gDay.elapsedMs || 0),
    guestApiTodayCostUsd: Number(gDay.costUsd || 0),
    guestApiTotalPrompts: Number(u.guestApi.totalPrompts || 0),
    guestApiTotalModels: Number(u.guestApi.totalModels || 0),
    guestApiTotalElapsedMs: Number(u.guestApi.totalElapsedMs || 0),
    guestApiTotalCostUsd: Number(u.guestApi.totalCostUsd || 0),
    guestApiModelCounts: u.guestApi.modelCounts || {},
    modelCounts: combinedModelCounts,
  };
}

function recordGuestUsage(guestId, billingSource, modelKeys = [], elapsedMs = 0, costUsd = 0) {
  const users = loadUsers();
  const guest = users.guests.find((g) => g.id === guestId);
  if (!guest) return;
  const u = ensureGuestUsageShape(guest);
  const bucket = billingSource === "guest" ? u.guestApi : u.hostApi;
  const today = getTodayKey();
  if (!bucket.daily[today]) bucket.daily[today] = { prompts: 0, models: 0, elapsedMs: 0, costUsd: 0 };
  const keys = Array.isArray(modelKeys) ? modelKeys.filter(Boolean) : [];
  const modelCount = Math.max(1, keys.length);
  const ms = Math.max(0, Number(elapsedMs) || 0);
  const cost = Number.isFinite(Number(costUsd)) && Number(costUsd) > 0 ? Number(costUsd) : 0;
  bucket.daily[today].prompts += 1;
  bucket.daily[today].models += modelCount;
  bucket.daily[today].elapsedMs = Number(bucket.daily[today].elapsedMs || 0) + ms;
  bucket.daily[today].costUsd = Number(bucket.daily[today].costUsd || 0) + cost;
  bucket.totalPrompts = Number(bucket.totalPrompts || 0) + 1;
  bucket.totalModels = Number(bucket.totalModels || 0) + modelCount;
  bucket.totalElapsedMs = Number(bucket.totalElapsedMs || 0) + ms;
  bucket.totalCostUsd = Number(bucket.totalCostUsd || 0) + cost;
  for (const mk of keys) {
    bucket.modelCounts[mk] = (bucket.modelCounts[mk] || 0) + 1;
  }
  if (isSubGuest(guest) && billingSource === "host") {
    guest.donatedHostCredits = Math.max(0, Math.floor(Number(guest.donatedHostCredits || 0)) - 1);
    if (guest.donatedHostCredits === 0 && guest.guestOpenrouterApiKey) {
      guest.apiMode = "guest";
    }
  }
  guest.lastActiveAt = new Date().toISOString();
  saveUsers(users);
}

function isGuestLike(user) {
  return Boolean(user && (user.role === "guest" || user.role === "subguest"));
}

function isSubGuest(user) {
  return Boolean(user && user.role === "subguest");
}

function getGuestRole(g) {
  return g && g.role === "subguest" ? "subguest" : "guest";
}

function getStorePathForUser(user) {
  if (isGuestLike(user) && user.id) {
    const safeId = String(user.id).replace(/[^a-zA-Z0-9_-]/g, "");
    return path.join(GUEST_CHATS_DIR, `${safeId}.json`);
  }
  return STORE_PATH;
}

function getGuestChatCount(guestId) {
  try {
    const p = getStorePathForUser({ role: "guest", id: guestId });
    if (!fs.existsSync(p)) return 0;
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return Array.isArray(parsed?.chats) ? parsed.chats.length : 0;
  } catch {
    return 0;
  }
}

function summarizeGuestForHost(g) {
  const stats = getGuestTodayStats(g);
  const sub = isSubGuest(g);
  const donatedCredits = Math.max(0, Math.floor(Number(g.donatedHostCredits || 0)));
  const effectiveApiMode = sub
    ? ((g.apiMode === "host" || !g.guestOpenrouterApiKey) && donatedCredits > 0 ? "host" : "guest")
    : (g.apiMode === "guest" ? "guest" : "host");
  return {
    id: g.id,
    email: g.email,
    name: g.name || g.email.split("@")[0],
    role: getGuestRole(g),
    status: (g.passwordHash || g.remoteActivated) ? "active" : (g.inviteEmailSentAt ? "invited" : "pending_email"),
    apiMode: effectiveApiMode,
    hasGuestApiKey: Boolean(g.guestOpenrouterApiKey || g.remoteHasGuestApiKey),
    hostApiDailyLimit: sub ? 0 : (Number.isFinite(Number(g.hostApiDailyLimit)) ? Number(g.hostApiDailyLimit) : DEFAULT_HOST_API_DAILY_LIMIT),
    donatedHostCredits: sub ? donatedCredits : 0,
    hostCreditsDonatedToday: sub ? 0 : stats.hostCreditsDonatedToday,
    grantHostWorkAccess: Boolean(g.grantHostWorkAccess),
    inviteMessage: g.inviteMessage || "",
    invitedByGuestId: g.invitedByGuestId || null,
    invitedByName: g.invitedByName || "",
    invitedByEmail: g.invitedByEmail || "",
    chatCount: getGuestChatCount(g.id),
    invitedAt: g.invitedAt || null,
    inviteEmailSentAt: g.inviteEmailSentAt || null,
    lastActiveAt: g.lastActiveAt || null,
    usage: stats,
  };
}

function inferSmtpProvider(email) {
  const domain = String(email || "").trim().toLowerCase().split("@")[1] || "";
  if (domain === "icloud.com" || domain === "me.com" || domain === "mac.com") {
    return { host: "smtp.mail.me.com", port: 587, secure: false, label: "iCloud Mail" };
  }
  if (domain === "outlook.com" || domain === "hotmail.com" || domain === "live.com" || domain === "msn.com") {
    return { host: "smtp-mail.outlook.com", port: 587, secure: false, label: "Outlook" };
  }
  if (domain === "yahoo.com" || domain === "ymail.com") {
    return { host: "smtp.mail.yahoo.com", port: 465, secure: true, label: "Yahoo Mail" };
  }
  if (domain === "fastmail.com" || domain === "fastmail.fm") {
    return { host: "smtp.fastmail.com", port: 465, secure: true, label: "Fastmail" };
  }
  return { host: "smtp.gmail.com", port: 465, secure: true, label: "Gmail" };
}

const gmailOAuthStates = new Map();

function getGoogleOAuthConfig() {
  const envId = String(process.env.GOOGLE_OAUTH_CLIENT_ID || "").trim();
  const envSecret = String(process.env.GOOGLE_OAUTH_CLIENT_SECRET || "").trim();
  if (envId && envSecret) return { clientId: envId, clientSecret: envSecret, source: "env" };
  try {
    const g = loadSettings()?.googleOAuth;
    if (g && g.clientId && g.clientSecret) {
      return { clientId: String(g.clientId).trim(), clientSecret: String(g.clientSecret).trim(), source: "settings" };
    }
  } catch {}
  return null;
}

function getRequestOrigin(req) {
  const xfProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const xfHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const host = xfHost || String(req.headers.host || `127.0.0.1:${PORT}`).trim();
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = xfProto || (isLocal ? "http" : "https");
  return `${proto}://${host}`;
}

async function refreshGmailAccessToken(targetRecord, users) {
  const g = targetRecord && targetRecord.gmailOAuth;
  if (!g) throw new Error("Gmail is not connected.");
  const now = Date.now();
  if (g.accessToken && g.expiresAt && (g.expiresAt - now > 60000)) {
    return g.accessToken;
  }
  if (!g.refreshToken) {
    throw new Error("Gmail session expired. Click Connect Gmail to reconnect.");
  }
  const oauth = getGoogleOAuthConfig();
  if (!oauth) throw new Error("Google OAuth is not configured on this server.");
  const body = new URLSearchParams({
    client_id: oauth.clientId,
    client_secret: oauth.clientSecret,
    refresh_token: g.refreshToken,
    grant_type: "refresh_token",
  });
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(15000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || "Could not refresh Gmail authorization. Reconnect Gmail.");
  }
  g.accessToken = data.access_token;
  g.expiresAt = Date.now() + (Number(data.expires_in) || 3500) * 1000;
  g.updatedAt = new Date().toISOString();
  saveUsers(users);
  return g.accessToken;
}

async function sendGmailApiMail(cfg, { senderName, toList, subject, text, attachment }) {
  const users = loadUsers();
  const targetRecord = cfg.role === "host"
    ? users.host
    : users.guests.find((x) => x.id === cfg.userId);
  if (!targetRecord || !targetRecord.gmailOAuth) {
    throw new Error("Gmail is not connected. Click Connect Gmail first.");
  }
  const accessToken = await refreshGmailAccessToken(targetRecord, users);
  const fromAddr = String(targetRecord.gmailOAuth.email || cfg.fromAddress || "").trim();
  const fromHeader = senderName ? `${encodeMimeHeader(senderName)} <${fromAddr}>` : fromAddr;
  const rawMime = buildMimeMessage({
    fromHeader,
    toHeader: toList.join(", "),
    replyTo: "",
    subject,
    text,
    attachment,
  });
  const rawB64Url = Buffer.from(rawMime, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const resp = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ raw: rawB64Url }),
    signal: AbortSignal.timeout(25000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = (data && data.error && data.error.message) || `Gmail API error (${resp.status})`;
    throw new Error(msg);
  }
  return { sentFrom: fromAddr };
}

function resolveHostSignedInEmail(users) {
  const direct = (users && users.host && users.host.email) || HOST_EMAIL || "";
  if (direct && direct !== "local@host") return direct.trim().toLowerCase();
  try {
    const csEmail = loadSettings()?.cloudSync?.email || "";
    if (csEmail && csEmail.includes("@")) return csEmail.trim().toLowerCase();
  } catch {}
  return direct || "local@host";
}

function getEmailSendConfigForUser(user) {
  if (!user) return null;
  const users = loadUsers();
  const record = user.role === "host"
    ? users.host
    : users.guests.find((g) => g.id === user.id);
  const signedEmail = (user.role === "host" ? resolveHostSignedInEmail(users) : String(user.email || "").trim().toLowerCase());
  const settingsResend = (() => { try { return loadSettings()?.resend || null; } catch { return null; } })();
  const resendKey = String(process.env.RESEND_API_KEY || (settingsResend && settingsResend.apiKey) || "").trim();
  if (resendKey) {
    const candidates = [
      process.env.RESEND_FROM,
      settingsResend && settingsResend.from,
      "Model Collab Studio <onboarding@resend.dev>",
    ];
    let fromHeader = "Model Collab Studio <onboarding@resend.dev>";
    let fromAddress = "onboarding@resend.dev";
    for (const raw of candidates) {
      const s = String(raw || "").trim();
      if (!s) continue;
      const m = s.match(/<([^<>]+)>/);
      const addr = (m ? m[1] : s).trim();
      if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(addr)) {
        fromAddress = addr;
        fromHeader = m ? s : `Model Collab Studio <${addr}>`;
        break;
      }
    }
    return {
      mode: "resend",
      apiKey: resendKey,
      fromHeader,
      fromAddress,
      replyTo: signedEmail.includes("@") && signedEmail !== "local@host" ? signedEmail : "",
    };
  }
  const gAuth = record && record.gmailOAuth && typeof record.gmailOAuth === "object" ? record.gmailOAuth : null;
  if (gAuth && (gAuth.refreshToken || gAuth.accessToken) && getGoogleOAuthConfig()) {
    const gEmail = String(gAuth.email || signedEmail || "").trim().toLowerCase();
    return { mode: "gmail_oauth", role: user.role, userId: user.role === "host" ? "host" : user.id, fromAddress: gEmail };
  }
  const cfg = record && record.emailConfig && typeof record.emailConfig === "object" ? record.emailConfig : null;
  if (cfg && cfg.pass) {
    const smtpUser = String(cfg.user || signedEmail || "").trim().toLowerCase();
    if (smtpUser && smtpUser.includes("@") && smtpUser !== "local@host") {
      const inferred = inferSmtpProvider(smtpUser);
      const host = String(cfg.host || inferred.host).trim();
      const port = Number(cfg.port) || inferred.port;
      const secure = typeof cfg.secure === "boolean" ? cfg.secure : (port === 465);
      return { mode: "user_smtp", host, port, secure, user: smtpUser, pass: String(cfg.pass), fromAddress: smtpUser };
    }
  }
  const envUser = String(process.env.SMTP_USER || "").trim();
  const envPass = String(process.env.SMTP_PASS || "").trim();
  if (envUser && envPass) {
    const inferred = inferSmtpProvider(envUser);
    const host = String(process.env.SMTP_HOST || inferred.host).trim();
    const port = Number(process.env.SMTP_PORT) || inferred.port;
    const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "true" : (port === 465);
    return { mode: "host_smtp", host, port, secure, user: envUser, pass: envPass, fromAddress: envUser, replyTo: signedEmail.includes("@") && signedEmail !== "local@host" ? signedEmail : "" };
  }
  return null;
}

function wrapBase64(b64) {
  return b64.replace(/.{1,76}/g, "$&\r\n").replace(/\r\n$/, "");
}

function encodeMimeHeader(str) {
  const s = String(str || "").replace(/[\r\n]+/g, " ").trim();
  if (/^[\x20-\x7E]*$/.test(s)) return s;
  return `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;
}

function buildMimeMessage({ fromHeader, toHeader, replyTo, subject, text, attachment }) {
  const boundary = `mc_${crypto.randomBytes(12).toString("hex")}`;
  const msgId = `<${crypto.randomBytes(12).toString("hex")}@modelcollabstudio.com>`;
  const headers = [
    `From: ${fromHeader}`,
    `To: ${toHeader}`,
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${encodeMimeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${msgId}`,
    `MIME-Version: 1.0`,
  ];
  const textB64 = wrapBase64(Buffer.from(String(text || ""), "utf8").toString("base64"));
  if (!attachment || !attachment.buffer) {
    headers.push(`Content-Type: text/plain; charset="UTF-8"`, `Content-Transfer-Encoding: base64`);
    return `${headers.join("\r\n")}\r\n\r\n${textB64}\r\n`;
  }
  const safeName = String(attachment.filename || "Model-Collab.pdf").replace(/["\r\n]/g, "_");
  const attB64 = wrapBase64(attachment.buffer.toString("base64"));
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  return [
    headers.join("\r\n"),
    "",
    `--${boundary}`,
    `Content-Type: text/plain; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
    "",
    textB64,
    `--${boundary}`,
    `Content-Type: ${attachment.contentType || "application/pdf"}; name="${safeName}"`,
    `Content-Disposition: attachment; filename="${safeName}"`,
    `Content-Transfer-Encoding: base64`,
    "",
    attB64,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

function sendSmtpMail({ host, port, secure, user, pass, fromAddress, fromHeader, toList, replyTo, subject, text, attachment }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      try { sock?.destroy(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };

    let sock = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
      : net.connect({ host, port });
    sock.setTimeout(22000);

    let buf = "";
    let waitResolve = null;
    let waitReject = null;

    const attachSocketListeners = (s) => {
      s.setEncoding("utf8");
      s.on("data", (chunk) => {
        buf += chunk;
        while (waitResolve) {
          const lines = buf.split("\r\n");
          let completeIdx = -1;
          for (let i = 0; i < lines.length - 1; i++) {
            if (/^\d{3} /.test(lines[i])) {
              completeIdx = i;
              break;
            }
          }
          if (completeIdx === -1) break;
          const respLines = lines.slice(0, completeIdx + 1);
          buf = lines.slice(completeIdx + 1).join("\r\n");
          const code = Number(respLines[respLines.length - 1].slice(0, 3));
          const full = respLines.join(" ");
          const fn = waitResolve;
          waitResolve = null;
          waitReject = null;
          fn({ code, text: full });
        }
      });
      s.on("timeout", () => finish(new Error(`Timed out connecting to ${host}:${port}.`)));
      s.on("error", (err) => {
        const msg = err?.message || "SMTP connection error";
        if (waitReject) {
          const fn = waitReject;
          waitResolve = null;
          waitReject = null;
          fn(new Error(msg));
        }
        finish(new Error(msg));
      });
    };

    const readResp = () => new Promise((res, rej) => {
      waitResolve = res;
      waitReject = rej;
      // Check if buffer already has a complete response
      const lines = buf.split("\r\n");
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          const respLines = lines.slice(0, i + 1);
          buf = lines.slice(i + 1).join("\r\n");
          waitResolve = null;
          waitReject = null;
          res({ code: Number(respLines[respLines.length - 1].slice(0, 3)), text: respLines.join(" ") });
          return;
        }
      }
    });

    const sendCmd = async (cmd, expectedCodes) => {
      sock.write(`${cmd}\r\n`);
      const r = await readResp();
      if (!expectedCodes.includes(r.code)) {
        if (r.code === 535 || r.code === 534) {
          throw new Error("Email login was rejected. For Gmail, use a 16-character Google App Password (myaccount.google.com/apppasswords) rather than your regular password.");
        }
        throw new Error(`Mail server error (${r.code}): ${r.text}`);
      }
      return r;
    };

    attachSocketListeners(sock);

    (async () => {
      const greeting = await readResp();
      if (greeting.code !== 220) throw new Error(`Mail server rejected connection (${greeting.code}).`);
      await sendCmd("EHLO modelcollabstudio.com", [250]);
      if (!secure) {
        await sendCmd("STARTTLS", [220]);
        const upgraded = tls.connect({ socket: sock, servername: host, rejectUnauthorized: true });
        upgraded.setTimeout(22000);
        sock.removeAllListeners("data");
        sock.removeAllListeners("error");
        sock.removeAllListeners("timeout");
        sock = upgraded;
        buf = "";
        attachSocketListeners(sock);
        await new Promise((res, rej) => {
          sock.once("secureConnect", res);
          sock.once("error", rej);
        });
        await sendCmd("EHLO modelcollabstudio.com", [250]);
      }
      await sendCmd("AUTH LOGIN", [334]);
      await sendCmd(Buffer.from(user, "utf8").toString("base64"), [334]);
      await sendCmd(Buffer.from(pass, "utf8").toString("base64"), [235]);
      await sendCmd(`MAIL FROM:<${fromAddress}>`, [250]);
      for (const rcpt of toList) {
        await sendCmd(`RCPT TO:<${rcpt}>`, [250, 251]);
      }
      await sendCmd("DATA", [354]);
      const rawMime = buildMimeMessage({
        fromHeader,
        toHeader: toList.join(", "),
        replyTo,
        subject,
        text,
        attachment,
      });
      const dotStuffed = rawMime.replace(/\r\n\./g, "\r\n..").replace(/^\./, "..");
      sock.write(`${dotStuffed}\r\n.\r\n`);
      const dataResp = await readResp();
      if (dataResp.code !== 250) throw new Error(`Mail server failed to accept message (${dataResp.code}): ${dataResp.text}`);
      try { await sendCmd("QUIT", [221, 250]); } catch {}
      finish(null, { sentFrom: fromAddress });
    })().catch((err) => finish(err));
  });
}

async function sendDirectEmail(cfg, { senderName, toList, subject, text, attachment }) {
  if (cfg.mode === "gmail_oauth") {
    return sendGmailApiMail(cfg, { senderName, toList, subject, text, attachment });
  }
  if (cfg.mode === "resend") {
    const buildResendPayload = (fromHdr) => ({
      from: fromHdr,
      to: toList,
      subject,
      text,
      ...(cfg.replyTo ? { reply_to: cfg.replyTo } : {}),
      ...(attachment && attachment.buffer ? {
        attachments: [{ filename: attachment.filename, content: attachment.buffer.toString("base64") }],
      } : {}),
    });
    const postResend = async (fromHdr) => {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(buildResendPayload(fromHdr)),
        signal: AbortSignal.timeout(35000),
      });
      const d = await r.json().catch(() => ({}));
      return { ok: r.ok, status: r.status, data: d };
    };
    let attempt = await postResend(cfg.fromHeader);
    if (!attempt.ok && (attempt.status === 403 || attempt.status === 422) && cfg.fromAddress !== "onboarding@resend.dev") {
      const errText = String(attempt.data?.message || attempt.data?.error || "");
      if (/domain.*not verified|verify your domain/i.test(errText)) {
        const fallbackRes = await postResend("Model Collab Studio <onboarding@resend.dev>");
        if (fallbackRes.ok) {
          return { sentFrom: "onboarding@resend.dev" };
        }
      }
    }
    if (!attempt.ok) {
      throw new Error(attempt.data?.message || attempt.data?.error || `Resend failed (${attempt.status})`);
    }
    return { sentFrom: cfg.fromAddress || cfg.fromHeader };
  }
  const displayFrom = senderName
    ? `${encodeMimeHeader(senderName)} <${cfg.fromAddress}>`
    : cfg.fromAddress;
  return sendSmtpMail({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    user: cfg.user,
    pass: cfg.pass,
    fromAddress: cfg.fromAddress,
    fromHeader: displayFrom,
    toList,
    replyTo: cfg.replyTo || "",
    subject,
    text,
    attachment,
  });
}

function escapeAppleScriptString(s) {
  return String(s || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function openMacMailCompose({ fromEmail, toEmail, subject, bodyText, attachmentPath }) {
  try {
    const safeFrom = escapeAppleScriptString(fromEmail || "").toLowerCase();
    const safeTo = escapeAppleScriptString(toEmail || "");
    const safeSubj = escapeAppleScriptString(subject || "Model Collab Studio");
    const safeBody = escapeAppleScriptString(bodyText || "");
    const safeAttach = escapeAppleScriptString(attachmentPath || "");
    const script = [
      'tell application "Mail"',
      '  set targetSender to ""',
      safeFrom ? `  set desiredEmail to "${safeFrom}"` : '  set desiredEmail to ""',
      '  if desiredEmail is not "" then',
      '    try',
      '      repeat with acc in accounts',
      '        try',
      '          repeat with addr in (email addresses of acc)',
      '            if (addr as string) is equal to desiredEmail then',
      '              set targetSender to (addr as string)',
      '              exit repeat',
      '            end if',
      '          end repeat',
      '        end try',
      '        if targetSender is not "" then exit repeat',
      '      end repeat',
      '    end try',
      '  end if',
      `  set newMsg to make new outgoing message with properties {subject:"${safeSubj}", content:"${safeBody}" & return & return, visible:true}`,
      '  tell newMsg',
      '    if targetSender is not "" then',
      '      set sender to targetSender',
      '    end if',
      safeTo ? `    make new to recipient at end of to recipients with properties {address:"${safeTo}"}` : '',
      safeAttach ? `    make new attachment with properties {file name:POSIX file "${safeAttach}"} at after the last paragraph` : '',
      '  end tell',
      '  activate',
      'end tell',
    ].filter(Boolean).join("\n");
    const r = spawnSync("/usr/bin/osascript", ["-"], { input: script, encoding: "utf8", timeout: 8000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

function summarizeUserSelf(user) {
  if (!user) return null;
  const emailCfg = getEmailSendConfigForUser(user);
  if (user.role === "host") {
    const users = loadUsers();
    return {
      id: "host",
      email: resolveHostSignedInEmail(users),
      name: user.name || "Host",
      role: "host",
      local: Boolean(user.local),
      hasEmailSend: Boolean(emailCfg),
      emailSendMode: emailCfg ? emailCfg.mode : "none",
      emailFromAddress: emailCfg ? (emailCfg.fromAddress || "") : "",
      emailReplyTo: emailCfg && emailCfg.replyTo ? emailCfg.replyTo : "",
      gmailOAuthReady: Boolean(getGoogleOAuthConfig()),
      gmailOAuthEmail: emailCfg && emailCfg.mode === "gmail_oauth" ? emailCfg.fromAddress : "",
    };
  }
  const stats = getGuestTodayStats(user);
  const sub = isSubGuest(user);
  const donatedCredits = Math.max(0, Math.floor(Number(user.donatedHostCredits || 0)));
  const effectiveApiMode = sub
    ? ((user.apiMode === "host" || !user.guestOpenrouterApiKey) && donatedCredits > 0 ? "host" : "guest")
    : (user.apiMode === "guest" ? "guest" : "host");
  return {
    id: user.id,
    email: user.email,
    name: user.name || user.email.split("@")[0],
    role: getGuestRole(user),
    apiMode: effectiveApiMode,
    hasGuestApiKey: Boolean(user.guestOpenrouterApiKey),
    hasEmailSend: Boolean(emailCfg),
    emailSendMode: emailCfg ? emailCfg.mode : "none",
    emailFromAddress: emailCfg ? (emailCfg.fromAddress || "") : "",
    emailReplyTo: emailCfg && emailCfg.replyTo ? emailCfg.replyTo : "",
    gmailOAuthReady: Boolean(getGoogleOAuthConfig()),
    gmailOAuthEmail: emailCfg && emailCfg.mode === "gmail_oauth" ? emailCfg.fromAddress : "",
    grantHostWorkAccess: Boolean(user.grantHostWorkAccess),
    hostApiDailyLimit: sub ? 0 : (Number.isFinite(Number(user.hostApiDailyLimit)) ? Number(user.hostApiDailyLimit) : DEFAULT_HOST_API_DAILY_LIMIT),
    donatedHostCredits: sub ? donatedCredits : 0,
    hostCreditsDonatedToday: sub ? 0 : stats.hostCreditsDonatedToday,
    inviteMessage: user.inviteMessage || "",
    invitedByGuestId: user.invitedByGuestId || null,
    invitedByName: user.invitedByName || "",
    invitedByEmail: user.invitedByEmail || "",
    welcomeSeen: Boolean(user.welcomeSeenAt),
    hostNoteDismissed: Boolean(user.hostNoteDismissedAt) || ((user.loginCount || 0) > 1),
    usage: stats,
  };
}

function getUserSecondaryConfig(reqUser, settings = loadSettings()) {
  if (isGuestLike(reqUser)) {
    const users = loadUsers();
    const guest = users.guests.find((g) => g.id === reqUser.id);
    return sanitizeUserSecondaryConfig(guest?.secondaryModels);
  }
  return sanitizeUserSecondaryConfig(settings?.secondaryModels);
}

function saveUserSecondaryConfig(reqUser, config, opts = {}) {
  const clean = sanitizeUserSecondaryConfig(config);
  if (isGuestLike(reqUser)) {
    const users = loadUsers();
    const guest = users.guests.find((g) => g.id === reqUser.id);
    if (!guest) return clean;
    guest.secondaryModels = clean;
    saveUsers(users, opts);
    return clean;
  }
  const settings = loadSettings();
  settings.secondaryModels = clean;
  saveSettings(settings);
  if (!CLOUD_MODE && !opts.skipSyncTrigger) {
    scheduleLocalCloudSync("models", 1200);
  }
  return clean;
}

function buildSecondaryFamilyVariantsMap(cfg) {
  const out = {};
  const addVariant = (familyId, modelId, rawVariantLabel = "") => {
    if (!familyId || !modelId) return;
    const cleanId = String(modelId).trim().toLowerCase();
    if (!OPENROUTER_MODEL_ID_RE.test(cleanId)) return;
    if (!out[familyId]) out[familyId] = [];
    if (out[familyId].some((v) => v.modelId === cleanId)) return;
    const parts = parseSecondaryModelParts(cleanId, rawVariantLabel);
    out[familyId].push({ modelId: cleanId, variantLabel: parts.variantLabel });
  };
  for (const [famId, spec] of Object.entries(SECONDARY_FAMILY_SPECS)) {
    const dynSlot = APPROVED_SECONDARY_CATALOG.find((s) => s.familyId === famId);
    const ov = dynSlot && dynamicSecondaryCatalogOverrides[dynSlot.modelId];
    if (ov && ov.modelId) addVariant(famId, ov.modelId, ov.label);
    for (const v of (spec.variants || [])) addVariant(famId, v.modelId, v.variantLabel);
    for (const dv of (dynamicSecondaryFamilyVariants[famId] || [])) addVariant(famId, dv.modelId, dv.variantLabel);
  }
  for (const item of [...(cfg?.custom || []), ...(cfg?.savedCatalog || [])]) {
    if (!item || !item.modelId) continue;
    const parts = parseSecondaryModelParts(item.modelId, item.variantLabel || item.label || "");
    addVariant(parts.familyId, item.modelId, parts.variantLabel);
  }
  return out;
}

function buildUserSecondaryPayload(reqUser, settings = loadSettings()) {
  const cfg = getUserSecondaryConfig(reqUser, settings);
  const liveCatalog = getDynamicApprovedSecondaryCatalog();
  const mergedCatalog = [...liveCatalog];
  const seenFamilies = new Set(liveCatalog.map((x) => x.familyId));
  const seenCatalogIds = new Set([
    ...liveCatalog.map((x) => String(x.modelId || "").toLowerCase()),
    ...APPROVED_SECONDARY_CATALOG.map((x) => String(x.modelId || "").toLowerCase()),
    ...Object.keys(LEGACY_QUICK_ADD_UPGRADES),
  ]);
  for (const extra of [...(cfg.savedCatalog || []), ...(cfg.custom || [])]) {
    if (!extra || !extra.modelId) continue;
    const idLower = String(extra.modelId).toLowerCase();
    const parts = parseSecondaryModelParts(idLower, extra.variantLabel || extra.label || "");
    if (seenCatalogIds.has(idLower) || seenFamilies.has(parts.familyId)) continue;
    seenCatalogIds.add(idLower);
    seenFamilies.add(parts.familyId);
    mergedCatalog.push({
      familyId: parts.familyId,
      familyLabel: parts.familyLabel,
      variantLabel: parts.variantLabel,
      modelId: idLower,
      label: parts.familyLabel,
      note: extra.note || "Custom OpenRouter model family",
    });
  }
  return {
    tierSchemaVersion: cfg.tierSchemaVersion || TIER_SCHEMA_VERSION,
    secondaryOrder: Array.isArray(cfg.secondaryOrder) ? cfg.secondaryOrder : DEFAULT_SECONDARY_ORDER,
    tertiaryOrder: Array.isArray(cfg.tertiaryOrder) ? cfg.tertiaryOrder : DEFAULT_TERTIARY_ORDER,
    hiddenBuiltin: cfg.hiddenBuiltin,
    custom: cfg.custom,
    savedCatalog: cfg.savedCatalog || [],
    familyVariants: buildSecondaryFamilyVariantsMap(cfg),
    disabledModels: Array.isArray(cfg.disabledModels) ? cfg.disabledModels : [],
    selectedSubmodels: cfg.selectedSubmodels || {},
    prefsUpdatedAt: cfg.prefsUpdatedAt || "",
    builtinMeta: BUILTIN_SECONDARY_META,
    approvedCatalog: mergedCatalog,
  };
}

function buildLiveModelsSnapshot(reqUser, settings = loadSettings()) {
  const isGuest = isGuestLike(reqUser);
  const isSub = isSubGuest(reqUser);
  const subHasDonated = isSub && Math.max(0, Math.floor(Number(reqUser.donatedHostCredits || 0))) > 0;
  const hasOR = isSub
    ? Boolean((reqUser.apiMode === "host" || !reqUser.guestOpenrouterApiKey) && subHasDonated ? settings.openrouterApiKey : reqUser.guestOpenrouterApiKey)
    : isGuest
      ? Boolean(reqUser.apiMode === "guest" ? reqUser.guestOpenrouterApiKey : settings.openrouterApiKey)
      : Boolean(settings.openrouterApiKey);
  const hasDS = (CLOUD_MODE || isGuest) ? hasOR : Boolean(settings.deepseekApiKey || hasOR);
  const hasGK = (CLOUD_MODE || isGuest) ? hasOR : Boolean(settings.grokApiKey || hasOR);
  return {
    openrouter: { available: hasOR },
    clis: {
      mistral: { available: hasOR, enabled: Boolean((isGuest ? hasOR : settings.mistralEnabled) && hasOR) },
      deepseek: { available: hasDS, enabled: Boolean((isGuest ? false : settings.deepseekEnabled) && hasDS), directKey: Boolean(!CLOUD_MODE && !isGuest && settings.deepseekApiKey) },
      grok: { available: hasGK, enabled: Boolean((isGuest ? false : settings.grokEnabled) && hasGK), directKey: Boolean(!CLOUD_MODE && !isGuest && settings.grokApiKey) },
      perplexity: { available: hasOR, enabled: Boolean((isGuest ? false : settings.perplexityEnabled) && hasOR) },
      kimi: { available: hasOR, enabled: Boolean((isGuest ? false : settings.kimiEnabled) && hasOR) },
      ergo: { available: hasOR, enabled: Boolean((isGuest ? false : settings.ergoEnabled) && hasOR) },
    },
    submodels: getEffectiveSubmodels(settings),
    defaults: getEffectiveDefaults(settings),
    secondaryModels: buildUserSecondaryPayload(reqUser, settings),
  };
}

function resolveEffectiveDisabledSet(reqUser, settings = loadSettings(), body = null) {
  const cfg = getUserSecondaryConfig(reqUser, settings);
  const hasExplicitList = Boolean(body && Array.isArray(body.disabledModels));
  const baseList = hasExplicitList
    ? body.disabledModels
    : (Array.isArray(cfg.disabledModels) ? cfg.disabledModels : []);
  const set = new Set();
  for (const rawKey of baseList) {
    if (typeof rawKey !== "string") continue;
    const k = rawKey.trim();
    if (BUILTIN_MODEL_KEYS.has(k) || /^custom_[a-z0-9_]{1,52}$/.test(k)) set.add(k);
  }
  if (body && body.submodels && typeof body.submodels === "object") {
    for (const [k, v] of Object.entries(body.submodels)) {
      if (v === "disabled" && (BUILTIN_MODEL_KEYS.has(k) || /^custom_[a-z0-9_]{1,52}$/.test(k))) {
        set.add(k);
      } else if (hasExplicitList && v && v !== "disabled" && !body.disabledModels.includes(k)) {
        set.delete(k);
      }
    }
  }
  if (hasExplicitList && !(body && body.skipPersist)) {
    const prevArr = Array.isArray(cfg.disabledModels) ? cfg.disabledModels : [];
    const nextArr = Array.from(set);
    if (prevArr.length !== nextArr.length || prevArr.some((k, i) => k !== nextArr[i])) {
      try {
        saveUserSecondaryConfig(reqUser, { ...cfg, disabledModels: nextArr });
      } catch {}
    }
  }
  return set;
}

function getRequestUser(req) {
  const cookies = parseCookies(req);
  const authHeader = String((req && req.headers && req.headers.authorization) || "").trim();
  const bearerToken = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const payload = verifySessionToken(cookies.mc_session || bearerToken);
  const users = loadUsers();
  if (payload && payload.role) {
    if (payload.role === "host") {
      if (users.host && users.host.passwordHash) {
        if (!payload.email || users.host.email === payload.email) {
          const hostName = (users.host.name && users.host.name.toLowerCase() !== "host")
            ? users.host.name
            : (!CLOUD_MODE ? "Tyler Likes" : (users.host.name || "Host"));
          return { ...users.host, name: hostName, role: "host", id: "host" };
        }
      }
    }
    if ((payload.role === "guest" || payload.role === "subguest") && payload.id) {
      const g = users.guests.find((x) => x.id === payload.id);
      if (g && g.passwordHash) {
        return { ...g, role: getGuestRole(g) };
      }
    }
  }
  if (!CLOUD_MODE) {
    const localName = (users.host && users.host.name && users.host.name.toLowerCase() !== "host")
      ? users.host.name
      : "Tyler Likes";
    return {
      ...(users.host || {}),
      id: "host",
      role: "host",
      name: localName,
      email: resolveHostSignedInEmail(users),
      local: true,
    };
  }
  return null;
}

function resolveAuthRunContext(user) {
  if (!user || user.role === "host") {
    return {
      ok: true,
      role: "host",
      useOpenRouterForPrimary: CLOUD_MODE,
      allowDirectDeepSeekGrok: !CLOUD_MODE,
      openrouterApiKeyOverride: "",
      billingSource: "host",
    };
  }
  const users = loadUsers();
  const freshGuest = users.guests.find((g) => g.id === user.id) || user;
  if (isSubGuest(freshGuest)) {
    const donatedCredits = Math.max(0, Math.floor(Number(freshGuest.donatedHostCredits || 0)));
    const wantDonated = (freshGuest.apiMode === "host" || !freshGuest.guestOpenrouterApiKey) && donatedCredits > 0;
    if (wantDonated) {
      return {
        ok: true,
        role: "subguest",
        guestId: freshGuest.id,
        useOpenRouterForPrimary: true,
        allowDirectDeepSeekGrok: false,
        openrouterApiKeyOverride: "",
        billingSource: "host",
      };
    }
    if (!freshGuest.guestOpenrouterApiKey) {
      return {
        ok: false,
        status: 400,
        code: "HOST_CREDITS_EXHAUSTED",
        error: "You have 0 donated Host credits remaining. Add your own OpenRouter API key in the Guest Control Panel (or ask your inviting Guest to donate credits) to continue.",
      };
    }
    return {
      ok: true,
      role: "subguest",
      guestId: freshGuest.id,
      useOpenRouterForPrimary: true,
      allowDirectDeepSeekGrok: false,
      openrouterApiKeyOverride: freshGuest.guestOpenrouterApiKey,
      billingSource: "guest",
    };
  }
  const apiMode = freshGuest.apiMode === "guest" ? "guest" : "host";
  if (apiMode === "guest") {
    if (!freshGuest.guestOpenrouterApiKey) {
      return {
        ok: false,
        status: 400,
        error: "You are in Guest API mode, but haven't added your OpenRouter API key yet. Add your key in the Guest Control Panel or switch back to Host API.",
      };
    }
    return {
      ok: true,
      role: "guest",
      guestId: freshGuest.id,
      useOpenRouterForPrimary: true,
      allowDirectDeepSeekGrok: false,
      openrouterApiKeyOverride: freshGuest.guestOpenrouterApiKey,
      billingSource: "guest",
    };
  }
  const limit = Number.isFinite(Number(freshGuest.hostApiDailyLimit))
    ? Number(freshGuest.hostApiDailyLimit)
    : DEFAULT_HOST_API_DAILY_LIMIT;
  const stats = getGuestTodayStats(freshGuest);
  if (limit === 0) {
    return {
      ok: false,
      status: 403,
      code: "HOST_CREDITS_EXHAUSTED",
      error: "Host API credits are not enabled for your account. Add your own OpenRouter API key to continue.",
    };
  }
  const usedOrDonatedToday = stats.hostApiTodayPrompts + stats.hostCreditsDonatedToday;
  if (limit > 0 && usedOrDonatedToday >= limit) {
    return {
      ok: false,
      status: 429,
      code: "HOST_CREDITS_EXHAUSTED",
      error: stats.hostCreditsDonatedToday > 0
        ? `You've used or donated all ${limit} of your Host API credits for today (${stats.hostApiTodayPrompts} used, ${stats.hostCreditsDonatedToday} donated). Add your own OpenRouter API key to keep chatting right away, or try again tomorrow.`
        : `You've used all ${limit} of your Host API credits for today. Add your own OpenRouter API key to keep chatting right away, or try again tomorrow.`,
    };
  }
  return {
    ok: true,
    role: "guest",
    guestId: freshGuest.id,
    useOpenRouterForPrimary: true,
    allowDirectDeepSeekGrok: false,
    openrouterApiKeyOverride: "",
    billingSource: "host",
  };
}

function normalizeDeletedIds(raw) {
  const cleanBucket = (obj) => {
    const out = {};
    if (!obj || typeof obj !== "object") return out;
    const cutoff = Date.now() - 90 * 86400 * 1000;
    for (const [k, v] of Object.entries(obj)) {
      if (!k || typeof v !== "string") continue;
      const ms = Date.parse(v);
      if (Number.isFinite(ms) && ms >= cutoff) out[k] = v;
    }
    return out;
  };
  return {
    chats: cleanBucket(raw && raw.chats),
    projects: cleanBucket(raw && raw.projects),
    archiveFolders: cleanBucket(raw && raw.archiveFolders),
    messages: cleanBucket(raw && raw.messages),
  };
}

function sanitizeLoadedChat(rawChat, deletedIds) {
  if (!rawChat || typeof rawChat !== "object") return null;
  const c = { projectId: null, ...rawChat };
  if (c.id && deletedIds?.chats?.[c.id]) {
    const delMs = isoMs(deletedIds.chats[c.id]);
    const cMs = chatMetaTimestamp(c);
    if (delMs && delMs >= cMs) return null;
  }
  if (Array.isArray(c.messages)) {
    const delMsgs = deletedIds?.messages || {};
    c.messages = c.messages.filter((m) => !(m && m.id && delMsgs[m.id]));
    const lastMsg = c.messages.length ? c.messages[c.messages.length - 1] : null;
    if (lastMsg && lastMsg.role === "assistant" && c.pendingRun) {
      delete c.pendingRun;
    }
  }
  return c;
}

function collectDescendantChats(chatsList, rootId) {
  const out = [];
  if (!rootId || !Array.isArray(chatsList) || !chatsList.length) return out;
  const seen = new Set([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const curId = queue.shift();
    for (const c of chatsList) {
      if (c && c.id && c.parentChatId === curId && !seen.has(c.id)) {
        seen.add(c.id);
        out.push(c);
        queue.push(c.id);
      }
    }
  }
  return out;
}

function findArchivedAncestorChat(chatsList, chatObj) {
  if (!chatObj || !chatObj.parentChatId || !Array.isArray(chatsList)) return null;
  const byId = new Map(chatsList.filter((c) => c && c.id).map((c) => [c.id, c]));
  const visited = new Set([chatObj.id]);
  let curId = chatObj.parentChatId;
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const anc = byId.get(curId);
    if (!anc) break;
    if (anc.archived) return anc;
    curId = anc.parentChatId || null;
  }
  return null;
}

function reconcileArchivedParentSubchats(chatsList) {
  if (!Array.isArray(chatsList) || !chatsList.length) return false;
  let changed = false;
  const nowIso = new Date().toISOString();
  for (const c of chatsList) {
    if (!c || c.archived || c.unarchivedIndependently || !c.parentChatId) continue;
    const archAnc = findArchivedAncestorChat(chatsList, c);
    if (archAnc) {
      c.archived = true;
      c.archiveFolderId = archAnc.archiveFolderId || c.archiveFolderId || null;
      if (!c.metaUpdatedAt) c.metaUpdatedAt = nowIso;
      changed = true;
    }
  }
  return changed;
}

const _storeReadCache = new Map();
function loadStore(user = null) {
  const storePath = getStorePathForUser(user);
  const empty = { projects: [], chats: [], archiveFolders: [], blockedMediaUrls: [], deletedIds: normalizeDeletedIds(null) };
  try {
    if (!fs.existsSync(storePath)) return empty;
    const st = fs.statSync(storePath);
    const cached = _storeReadCache.get(storePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return structuredClone(cached.value);
    }
    const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
    let result;
    if (Array.isArray(parsed)) {
      result = { ...empty, chats: parsed.map((c) => sanitizeLoadedChat(c, empty.deletedIds)).filter(Boolean) };
    } else {
      const deletedIds = normalizeDeletedIds(parsed.deletedIds);
      result = {
        projects: Array.isArray(parsed.projects) ? parsed.projects : [],
        chats: Array.isArray(parsed.chats) ? parsed.chats.map((c) => sanitizeLoadedChat(c, deletedIds)).filter(Boolean) : [],
        archiveFolders: Array.isArray(parsed.archiveFolders) ? parsed.archiveFolders : [],
        blockedMediaUrls: Array.isArray(parsed.blockedMediaUrls) ? parsed.blockedMediaUrls : [],
        deletedIds,
      };
    }
    const migratedSubchats = reconcileArchivedParentSubchats(result.chats);
    if (migratedSubchats) {
      try {
        fs.writeFileSync(storePath, JSON.stringify(result, null, 2), "utf8");
      } catch {}
    }
    const finalSt = fs.existsSync(storePath) ? fs.statSync(storePath) : st;
    if (_storeReadCache.size > 24) _storeReadCache.clear();
    _storeReadCache.set(storePath, { mtimeMs: finalSt.mtimeMs, size: finalSt.size, value: structuredClone(result) });
    return result;
  } catch {
    return empty;
  }
}

function isoMs(val) {
  if (!val) return 0;
  if (typeof val === "number" && Number.isFinite(val)) return val;
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) ? ms : 0;
}

function mergeDeletedIdMaps(aRaw, bRaw) {
  const a = normalizeDeletedIds(aRaw);
  const b = normalizeDeletedIds(bRaw);
  const mergeBucket = (ba, bb) => {
    const out = { ...ba };
    for (const [id, ts] of Object.entries(bb)) {
      if (!out[id] || isoMs(ts) > isoMs(out[id])) out[id] = ts;
    }
    return out;
  };
  return {
    chats: mergeBucket(a.chats, b.chats),
    projects: mergeBucket(a.projects, b.projects),
    archiveFolders: mergeBucket(a.archiveFolders, b.archiveFolders),
    messages: mergeBucket(a.messages, b.messages),
  };
}

function messageSignature(msg, idx) {
  if (!msg || typeof msg !== "object") return `idx:${idx}`;
  if (msg.id) return `id:${msg.id}`;
  const role = String(msg.role || "");
  const ts = String(msg.timestamp || msg.createdAt || "");
  const snippet = String(msg.content || "").slice(0, 80);
  return `sig:${role}|${ts}|${snippet}`;
}

function messageRichness(msg) {
  if (!msg || typeof msg !== "object") return 0;
  const contentLen = typeof msg.content === "string" ? msg.content.length : 0;
  const panelCount = Array.isArray(msg.panelists) ? msg.panelists.length : 0;
  const panelLen = Array.isArray(msg.panelists)
    ? msg.panelists.reduce((acc, p) => acc + (p && typeof p.content === "string" ? p.content.length : 0), 0)
    : 0;
  return contentLen + panelCount * 500 + panelLen;
}

function mergeMessages(listA, listB, deletedMessagesMap = null) {
  const isDel = (m) => Boolean(m && m.id && deletedMessagesMap && deletedMessagesMap[m.id]);
  const a = (Array.isArray(listA) ? listA : []).filter((m) => !isDel(m));
  const b = (Array.isArray(listB) ? listB : []).filter((m) => !isDel(m));
  if (!a.length) return b.slice();
  if (!b.length) return a.slice();
  const byKey = new Map();
  const order = [];
  const ingest = (list) => {
    list.forEach((m, idx) => {
      if (!m || typeof m !== "object") return;
      const key = messageSignature(m, idx);
      if (!byKey.has(key)) {
        byKey.set(key, m);
        order.push(key);
      } else {
        const prev = byKey.get(key);
        const prevMs = Math.max(isoMs(prev.updatedAt), isoMs(prev.timestamp), isoMs(prev.createdAt));
        const curMs = Math.max(isoMs(m.updatedAt), isoMs(m.timestamp), isoMs(m.createdAt));
        if (messageRichness(m) > messageRichness(prev) || (messageRichness(m) === messageRichness(prev) && curMs > prevMs)) {
          byKey.set(key, { ...prev, ...m });
        }
      }
    });
  };
  if (a.length >= b.length) {
    ingest(a);
    ingest(b);
  } else {
    ingest(b);
    ingest(a);
  }
  const merged = order.map((k, idx) => ({ msg: byKey.get(k), idx, ms: isoMs(byKey.get(k)?.timestamp || byKey.get(k)?.createdAt) }));
  const allHaveTs = merged.every((x) => x.ms > 0);
  if (allHaveTs) {
    merged.sort((x, y) => (x.ms !== y.ms ? x.ms - y.ms : x.idx - y.idx));
  }
  return merged.map((x) => x.msg);
}

function chatMetaTimestamp(c) {
  if (!c || typeof c !== "object") return 0;
  return Math.max(
    isoMs(c.metaUpdatedAt),
    isoMs(c.updatedAt),
    isoMs(c.archivedAt),
    isoMs(c.createdAt)
  );
}

function mergeSingleChat(a, b, deletedMessagesMap = null) {
  const aMetaMs = chatMetaTimestamp(a);
  const bMetaMs = chatMetaTimestamp(b);
  const winner = bMetaMs >= aMetaMs ? b : a;
  const loser = bMetaMs >= aMetaMs ? a : b;
  const mergedMessages = mergeMessages(a.messages, b.messages, deletedMessagesMap);
  const maxUpdatedMs = Math.max(isoMs(a.updatedAt), isoMs(b.updatedAt));
  const updatedAt = maxUpdatedMs
    ? (isoMs(b.updatedAt) >= isoMs(a.updatedAt) ? b.updatedAt : a.updatedAt)
    : (winner.updatedAt || loser.updatedAt || new Date().toISOString());
  const minCreatedMs = Math.min(isoMs(a.createdAt) || Infinity, isoMs(b.createdAt) || Infinity);
  const createdAt = Number.isFinite(minCreatedMs)
    ? (isoMs(a.createdAt) && isoMs(a.createdAt) <= (isoMs(b.createdAt) || Infinity) ? a.createdAt : b.createdAt)
    : (winner.createdAt || loser.createdAt || updatedAt);
  const merged = {
    ...loser,
    ...winner,
    id: winner.id || loser.id,
    createdAt,
    updatedAt,
    messages: mergedMessages,
  };
  const lastMsg = mergedMessages.length ? mergedMessages[mergedMessages.length - 1] : null;
  if (!winner.pendingRun || (lastMsg && lastMsg.role === "assistant")) {
    delete merged.pendingRun;
  }
  return merged;
}

function mergeSimpleCollection(listA, listB, deletedMap) {
  const map = new Map();
  const add = (item) => {
    if (!item || typeof item !== "object" || !item.id) return;
    const delMs = isoMs(deletedMap && deletedMap[item.id]);
    const itemMs = Math.max(isoMs(item.metaUpdatedAt), isoMs(item.updatedAt), isoMs(item.createdAt));
    if (delMs && delMs >= itemMs) return;
    if (!map.has(item.id)) {
      map.set(item.id, item);
    } else {
      const prev = map.get(item.id);
      const prevMs = Math.max(isoMs(prev.metaUpdatedAt), isoMs(prev.updatedAt), isoMs(prev.createdAt));
      map.set(item.id, itemMs > prevMs ? { ...prev, ...item } : { ...item, ...prev });
    }
  };
  (Array.isArray(listA) ? listA : []).forEach(add);
  (Array.isArray(listB) ? listB : []).forEach(add);
  return Array.from(map.values()).sort((x, y) => isoMs(x.createdAt) - isoMs(y.createdAt));
}

function mergeStores(baseStore, incomingStore) {
  const a = baseStore && typeof baseStore === "object" ? baseStore : {};
  const b = incomingStore && typeof incomingStore === "object" ? incomingStore : {};
  const deletedIds = mergeDeletedIdMaps(a.deletedIds, b.deletedIds);
  const archiveFolders = mergeSimpleCollection(a.archiveFolders, b.archiveFolders, deletedIds.archiveFolders);
  const projects = mergeSimpleCollection(a.projects, b.projects, deletedIds.projects);

  const chatMap = new Map();
  const allChats = [...(Array.isArray(a.chats) ? a.chats : []), ...(Array.isArray(b.chats) ? b.chats : [])];
  for (const chat of allChats) {
    if (!chat || typeof chat !== "object" || !chat.id) continue;
    const delMs = isoMs(deletedIds.chats[chat.id]);
    const cMs = chatMetaTimestamp(chat);
    if (delMs && delMs >= cMs) continue;
    const cleanIncoming = sanitizeLoadedChat(chat, deletedIds);
    if (!cleanIncoming) continue;
    if (!chatMap.has(cleanIncoming.id)) {
      chatMap.set(cleanIncoming.id, cleanIncoming);
    } else {
      chatMap.set(cleanIncoming.id, mergeSingleChat(chatMap.get(cleanIncoming.id), cleanIncoming, deletedIds.messages));
    }
  }
  const validProjectIds = new Set(projects.map((p) => p.id));
  const validFolderIds = new Set(archiveFolders.map((f) => f.id));
  const chats = Array.from(chatMap.values())
    .map((c) => ({
      ...c,
      projectId: c.projectId && validProjectIds.has(c.projectId) ? c.projectId : null,
      archiveFolderId: c.archiveFolderId && validFolderIds.has(c.archiveFolderId) ? c.archiveFolderId : null,
    }))
    .sort((x, y) => isoMs(y.updatedAt || y.createdAt) - isoMs(x.updatedAt || x.createdAt));
  reconcileArchivedParentSubchats(chats);

  const blockedSet = new Set([
    ...(Array.isArray(a.blockedMediaUrls) ? a.blockedMediaUrls : []),
    ...(Array.isArray(b.blockedMediaUrls) ? b.blockedMediaUrls : []),
  ].filter((u) => typeof u === "string" && u.trim()));

  return {
    projects,
    chats,
    archiveFolders,
    blockedMediaUrls: Array.from(blockedSet),
    deletedIds,
  };
}

let cloudSyncInFlight = null;
let cloudSyncDebounceTimer = null;
let lastCloudSyncAttemptMs = 0;

const DEFAULT_CLOUD_SYNC_URL = (process.env.CLOUD_SYNC_URL || "").trim().replace(/\/+$/, "");

function sanitizeCloudSync(raw) {
  const base = raw && typeof raw === "object" ? raw : {};
  const rawUrl = typeof base.cloudUrl === "string" && base.cloudUrl.trim()
    ? base.cloudUrl.trim().replace(/\/+$/, "")
    : DEFAULT_CLOUD_SYNC_URL;
  const email = typeof base.email === "string" ? base.email.trim().toLowerCase() : "";
  const syncKey = typeof base.token === "string" ? base.token.trim() : "";
  return {
    enabled: Boolean(base.enabled && email && syncKey && rawUrl),
    cloudUrl: rawUrl,
    email,
    token: syncKey,
    userName: typeof base.userName === "string" ? base.userName.trim() : "",
    userRole: typeof base.userRole === "string" ? base.userRole.trim() : "",
    lastSyncAt: typeof base.lastSyncAt === "string" ? base.lastSyncAt : null,
    lastError: typeof base.lastError === "string" ? base.lastError : "",
  };
}

function summarizeCloudSync(cs) {
  const s = sanitizeCloudSync(cs);
  return {
    enabled: s.enabled,
    cloudUrl: s.cloudUrl,
    email: s.email,
    userName: s.userName,
    userRole: s.userRole,
    lastSyncAt: s.lastSyncAt,
    lastError: s.lastError,
    syncing: Boolean(cloudSyncInFlight),
  };
}

function scheduleLocalCloudSync(reason = "mutation", delayMs = 1500) {
  if (CLOUD_MODE) return;
  const settings = loadSettings();
  if (!settings.cloudSync || !settings.cloudSync.enabled) return;
  if (cloudSyncDebounceTimer) clearTimeout(cloudSyncDebounceTimer);
  cloudSyncDebounceTimer = setTimeout(() => {
    cloudSyncDebounceTimer = null;
    runLocalCloudSync({ reason }).catch(() => {});
  }, delayMs);
}

function triggerThrottledLocalCloudSync(minIntervalMs = 5000) {
  if (CLOUD_MODE) return;
  if (Date.now() - lastCloudSyncAttemptMs < minIntervalMs) return;
  const settings = loadSettings();
  if (!settings.cloudSync || !settings.cloudSync.enabled) return;
  runLocalCloudSync({ reason: "poll" }).catch(() => {});
}

function postCloudJsonOnce(urlStr, headers, bodyObj, timeoutSeconds = 30, redirectsLeft = 3) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const mod = parsed.protocol === "http:" ? http : https;
    const payload = Buffer.from(JSON.stringify(bodyObj), "utf8");
    const reqHeaders = {
      "Content-Type": "application/json",
      "Accept-Encoding": "gzip, deflate",
      Connection: "close",
      ...headers,
      "Content-Length": String(payload.length),
    };
    let settled = false;
    let timedOut = false;
    let timer = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: "POST",
        agent: false,
        headers: reqHeaders,
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if ([301, 302, 307, 308].includes(status) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          try {
            const nextUrl = new URL(res.headers.location, urlStr).toString();
            postCloudJsonOnce(nextUrl, headers, bodyObj, timeoutSeconds, redirectsLeft - 1)
              .then((v) => finish(null, v))
              .catch((e) => finish(e));
          } catch (e) {
            finish(e);
          }
          return;
        }
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const rawBuf = Buffer.concat(chunks);
          const enc = String(res.headers["content-encoding"] || "").toLowerCase();
          let rawText = "";
          try {
            if (enc.includes("gzip")) rawText = zlib.gunzipSync(rawBuf).toString("utf8");
            else if (enc.includes("deflate")) rawText = zlib.inflateSync(rawBuf).toString("utf8");
            else if (enc.includes("br") && typeof zlib.brotliDecompressSync === "function") rawText = zlib.brotliDecompressSync(rawBuf).toString("utf8");
            else rawText = rawBuf.toString("utf8");
          } catch {
            rawText = rawBuf.toString("utf8");
          }
          finish(null, {
            ok: status >= 200 && status < 300,
            status,
            text: async () => rawText,
            json: async () => JSON.parse(rawText),
          });
        });
        res.on("error", (err) => finish(err));
      }
    );
    req.setTimeout(0);
    if (Number(timeoutSeconds) > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        const abortErr = new Error(`Timed out after ${timeoutSeconds}s`);
        abortErr.code = "ETIMEDOUT";
        req.destroy(abortErr);
      }, Number(timeoutSeconds) * 1000);
    }
    req.on("error", (err) => {
      if (timedOut) {
        const abortErr = new Error(`Timed out after ${timeoutSeconds}s`);
        abortErr.code = "ETIMEDOUT";
        finish(abortErr);
      } else {
        finish(err);
      }
    });
    req.write(payload);
    req.end();
  });
}

async function postCloudJson(urlStr, headers, bodyObj, { timeoutSeconds = 30, maxAttempts = 3 } = {}) {
  let lastErr = null;
  let lastResp = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await postCloudJsonOnce(urlStr, headers, bodyObj, timeoutSeconds);
      if (resp.ok || ![429, 502, 503, 504].includes(resp.status) || attempt === maxAttempts) {
        return resp;
      }
      lastResp = resp;
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts) throw err;
    }
    await new Promise((r) => setTimeout(r, attempt * 1500));
  }
  if (lastResp) return lastResp;
  throw lastErr || new Error("Network error");
}

function sanitizeResendSyncObj(raw) {
  if (!raw || typeof raw !== "object") return null;
  const apiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
  if (!apiKey || !apiKey.startsWith("re_")) return null;
  const from = (typeof raw.from === "string" && raw.from.trim())
    ? raw.from.trim()
    : (process.env.RESEND_FROM || "onboarding@resend.dev");
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : "";
  return { apiKey, from, updatedAt };
}

function mergeResendSettingsSync(curRaw, incRaw) {
  const cur = sanitizeResendSyncObj(curRaw);
  const inc = sanitizeResendSyncObj(incRaw);
  if (!cur) return inc;
  if (!inc) return cur;
  const curMs = toSyncEpochMs(cur.updatedAt);
  const incMs = toSyncEpochMs(inc.updatedAt);
  return incMs > curMs ? inc : cur;
}

function mergeSecondaryConfigsForSync(curRaw, incRaw) {
  const cur = sanitizeUserSecondaryConfig(curRaw);
  const inc = sanitizeUserSecondaryConfig(incRaw);

  const mergedRemoved = { ...(cur.removedCustomAt || {}) };
  for (const [mId, ts] of Object.entries(inc.removedCustomAt || {})) {
    if (!mergedRemoved[mId] || toSyncEpochMs(ts) > toSyncEpochMs(mergedRemoved[mId])) {
      mergedRemoved[mId] = ts;
    }
  }

  const byFam = new Map();
  const ingestCustom = (list, isInc) => {
    for (const item of (list || [])) {
      if (!item || !item.modelId) continue;
      const id = String(item.modelId).toLowerCase();
      const parts = parseSecondaryModelParts(id, item.variantLabel || item.label || "");
      const famKey = parts.familyId || id;
      const prev = byFam.get(famKey);
      if (!prev) {
        byFam.set(famKey, { ...item, familyId: parts.familyId, modelId: id });
      } else {
        const prevMs = toSyncEpochMs(prev.addedAt) || 1;
        const nextMs = toSyncEpochMs(item.addedAt) || 1;
        if (nextMs > prevMs || (isInc && nextMs === prevMs && (item.note || "").length > (prev.note || "").length)) {
          byFam.set(famKey, { ...prev, ...item, familyId: parts.familyId, modelId: id, addedAt: nextMs >= prevMs ? (item.addedAt || prev.addedAt) : prev.addedAt });
        }
      }
    }
  };
  ingestCustom(cur.custom, false);
  ingestCustom(inc.custom, true);

  const mergedCustom = [];
  for (const [famKey, item] of byFam.entries()) {
    const addedMs = toSyncEpochMs(item.addedAt) || 1;
    const removedMs = Math.max(
      toSyncEpochMs(mergedRemoved[`family:${famKey}`]) || 0,
      toSyncEpochMs(mergedRemoved[item.modelId]) || 0
    );
    if (removedMs > addedMs) continue;
    mergedCustom.push(item);
    if (mergedCustom.length >= 500) break;
  }

  const mergedSavedCatalog = [
    ...(cur.savedCatalog || []),
    ...(inc.savedCatalog || []),
    ...(cur.custom || []),
    ...(inc.custom || []),
  ];

  const curPrefMs = toSyncEpochMs(cur.prefsUpdatedAt);
  const incPrefMs = toSyncEpochMs(inc.prefsUpdatedAt);
  const winnerPrefs = incPrefMs > curPrefMs ? inc : cur;
  const loserPrefs = incPrefMs > curPrefMs ? cur : inc;
  const hasAnyPrefTs = curPrefMs > 0 || incPrefMs > 0;

  const hiddenBuiltin = hasAnyPrefTs
    ? winnerPrefs.hiddenBuiltin
    : Array.from(new Set([...(cur.hiddenBuiltin || []), ...(inc.hiddenBuiltin || [])]));
  const disabledModels = hasAnyPrefTs
    ? winnerPrefs.disabledModels
    : Array.from(new Set([...(cur.disabledModels || []), ...(inc.disabledModels || [])]));
  const selectedSubmodels = hasAnyPrefTs
    ? { ...(loserPrefs.selectedSubmodels || {}), ...(winnerPrefs.selectedSubmodels || {}) }
    : { ...(inc.selectedSubmodels || {}), ...(cur.selectedSubmodels || {}) };
  const secondaryOrder = Array.from(new Set([...(winnerPrefs.secondaryOrder || []), ...(loserPrefs.secondaryOrder || [])]));
  const tertiaryOrder = Array.from(new Set([...(winnerPrefs.tertiaryOrder || []), ...(loserPrefs.tertiaryOrder || [])])).filter((k) => !secondaryOrder.includes(k));
  const prefsUpdatedAt = incPrefMs > curPrefMs ? inc.prefsUpdatedAt : cur.prefsUpdatedAt;

  return sanitizeUserSecondaryConfig({
    tierSchemaVersion: TIER_SCHEMA_VERSION,
    secondaryOrder,
    tertiaryOrder,
    hiddenBuiltin,
    custom: mergedCustom,
    savedCatalog: mergedSavedCatalog,
    removedCustomAt: mergedRemoved,
    disabledModels,
    selectedSubmodels,
    prefsUpdatedAt,
  });
}

function buildModelsSyncPayload(settings, users, syncActor) {
  const isGuestActor = Boolean(syncActor && syncActor.role === "guest");
  if (isGuestActor && !syncActor.isLocalPeer) {
    const guest = (users?.guests || []).find((g) =>
      (syncActor.id && g.id === syncActor.id) ||
      (syncActor.email && normSyncEmail(g.email) === normSyncEmail(syncActor.email))
    );
    return {
      scope: "guest",
      secondaryModels: sanitizeUserSecondaryConfig(guest?.secondaryModels),
    };
  }
  if (isGuestActor && syncActor.isLocalPeer) {
    return {
      scope: "guest",
      secondaryModels: sanitizeUserSecondaryConfig(settings?.secondaryModels),
    };
  }
  return {
    scope: "host",
    secondaryModels: sanitizeUserSecondaryConfig(settings?.secondaryModels),
    customSubmodels: sanitizeCustomSubmodels(settings?.customSubmodels),
    removedSubmodelsAt: settings?.removedSubmodelsAt || {},
    defaultSubmodels: sanitizeDefaultSubmodels(settings?.defaultSubmodels, settings?.customSubmodels),
    defaultsUpdatedAt: settings?.defaultsUpdatedAt || "",
    providerFlags: {
      mistralEnabled: Boolean(settings?.mistralEnabled),
      deepseekEnabled: Boolean(settings?.deepseekEnabled),
      grokEnabled: Boolean(settings?.grokEnabled),
      perplexityEnabled: Boolean(settings?.perplexityEnabled),
      kimiEnabled: Boolean(settings?.kimiEnabled),
      ergoEnabled: Boolean(settings?.ergoEnabled),
      updatedAt: settings?.providerFlagsUpdatedAt || "",
    },
    openrouterApiKey: typeof settings?.openrouterApiKey === "string" ? settings.openrouterApiKey.trim() : "",
    openrouterUpdatedAt: settings?.openrouterUpdatedAt || "",
  };
}

function applyIncomingModelsSync(settings, users, incRaw, syncActor) {
  if (!incRaw || typeof incRaw !== "object") return { settingsChanged: false, usersChanged: false };
  const isGuestActor = Boolean(syncActor && syncActor.role === "guest");
  if (isGuestActor && !syncActor.isLocalPeer) {
    const guest = (users?.guests || []).find((g) =>
      (syncActor.id && g.id === syncActor.id) ||
      (syncActor.email && normSyncEmail(g.email) === normSyncEmail(syncActor.email))
    );
    if (!guest) return { settingsChanged: false, usersChanged: false };
    const prevSec = JSON.stringify(sanitizeUserSecondaryConfig(guest.secondaryModels));
    const mergedSec = mergeSecondaryConfigsForSync(guest.secondaryModels, incRaw.secondaryModels);
    const usersChanged = prevSec !== JSON.stringify(mergedSec);
    if (usersChanged) guest.secondaryModels = mergedSec;
    return { settingsChanged: false, usersChanged };
  }

  const beforeJson = JSON.stringify({
    sec: settings.secondaryModels,
    cs: settings.customSubmodels,
    rs: settings.removedSubmodelsAt,
    ds: settings.defaultSubmodels,
    du: settings.defaultsUpdatedAt,
    or: settings.openrouterApiKey,
    ou: settings.openrouterUpdatedAt,
    pf: [settings.mistralEnabled, settings.deepseekEnabled, settings.grokEnabled, settings.perplexityEnabled, settings.kimiEnabled, settings.ergoEnabled, settings.providerFlagsUpdatedAt],
    dm: settings.dismissedModelUpdateIds,
  });

  settings.secondaryModels = mergeSecondaryConfigsForSync(settings.secondaryModels, incRaw.secondaryModels);

  if (!isGuestActor && incRaw.scope !== "guest") {
    const mergedRemovedSubs = { ...(settings.removedSubmodelsAt || {}) };
    if (incRaw.removedSubmodelsAt && typeof incRaw.removedSubmodelsAt === "object") {
      for (const [rk, ts] of Object.entries(incRaw.removedSubmodelsAt)) {
        if (typeof rk === "string" && rk.includes(":") && typeof ts === "string" && ts.trim()) {
          if (!mergedRemovedSubs[rk] || toSyncEpochMs(ts) > toSyncEpochMs(mergedRemovedSubs[rk])) {
            mergedRemovedSubs[rk] = ts.trim();
          }
        }
      }
    }
    settings.removedSubmodelsAt = mergedRemovedSubs;

    const curSubs = sanitizeCustomSubmodels(settings.customSubmodels);
    const incSubs = sanitizeCustomSubmodels(incRaw.customSubmodels);
    const providers = new Set([...Object.keys(curSubs), ...Object.keys(incSubs)]);
    const nextCustomSubs = {};
    const activeCustomOrIds = new Set();
    for (const provider of providers) {
      if (!SUBMODELS[provider]) continue;
      const curT = curSubs[provider] || {};
      const incT = incSubs[provider] || {};
      const keys = new Set([...Object.keys(curT), ...Object.keys(incT)]);
      const kept = {};
      for (const k of keys) {
        const a = curT[k];
        const b = incT[k];
        const aMs = toSyncEpochMs(a?.addedAt) || (a ? 1 : 0);
        const bMs = toSyncEpochMs(b?.addedAt) || (b ? 1 : 0);
        const addedMs = Math.max(aMs, bMs);
        const removedMs = toSyncEpochMs(mergedRemovedSubs[`${provider}:${k}`]) || 0;
        if (removedMs > addedMs) continue;
        const chosen = bMs > aMs ? { ...(a || {}), ...b } : { ...(b || {}), ...(a || {}) };
        kept[k] = chosen;
        if (chosen.openrouterId) activeCustomOrIds.add(String(chosen.openrouterId));
      }
      if (Object.keys(kept).length > 0) nextCustomSubs[provider] = kept;
    }
    settings.customSubmodels = sanitizeCustomSubmodels(nextCustomSubs);

    if (activeCustomOrIds.size > 0) {
      const dSet = new Set(settings.dismissedModelUpdateIds || []);
      for (const id of activeCustomOrIds) dSet.add(id);
      settings.dismissedModelUpdateIds = Array.from(dSet);
    }

    const curDefMs = toSyncEpochMs(settings.defaultsUpdatedAt);
    const incDefMs = toSyncEpochMs(incRaw.defaultsUpdatedAt);
    const mergedDefsRaw = incDefMs > curDefMs
      ? { ...(settings.defaultSubmodels || {}), ...(incRaw.defaultSubmodels || {}) }
      : { ...(incRaw.defaultSubmodels || {}), ...(settings.defaultSubmodels || {}) };
    settings.defaultSubmodels = sanitizeDefaultSubmodels(mergedDefsRaw, settings.customSubmodels);
    if (incDefMs > curDefMs) settings.defaultsUpdatedAt = incRaw.defaultsUpdatedAt;

    const incOrKey = typeof incRaw.openrouterApiKey === "string" ? incRaw.openrouterApiKey.trim() : "";
    const curOrKey = typeof settings.openrouterApiKey === "string" ? settings.openrouterApiKey.trim() : "";
    const curOrMs = toSyncEpochMs(settings.openrouterUpdatedAt);
    const incOrMs = toSyncEpochMs(incRaw.openrouterUpdatedAt);
    if (incOrKey && (!curOrKey || incOrMs > curOrMs)) {
      settings.openrouterApiKey = incOrKey;
      if (incRaw.openrouterUpdatedAt) settings.openrouterUpdatedAt = incRaw.openrouterUpdatedAt;
    }

    if (incRaw.providerFlags && typeof incRaw.providerFlags === "object") {
      const pf = incRaw.providerFlags;
      const curPfMs = toSyncEpochMs(settings.providerFlagsUpdatedAt);
      const incPfMs = toSyncEpochMs(pf.updatedAt);
      const hasOR = Boolean(settings.openrouterApiKey);
      const hasDS = Boolean((!CLOUD_MODE && settings.deepseekApiKey) || hasOR);
      const hasGK = Boolean((!CLOUD_MODE && settings.grokApiKey) || hasOR);
      if (curPfMs === 0 && incPfMs === 0) {
        settings.mistralEnabled = Boolean((settings.mistralEnabled || pf.mistralEnabled) && hasOR);
        settings.deepseekEnabled = Boolean((settings.deepseekEnabled || pf.deepseekEnabled) && hasDS);
        settings.grokEnabled = Boolean((settings.grokEnabled || pf.grokEnabled) && hasGK);
        settings.perplexityEnabled = Boolean((settings.perplexityEnabled || pf.perplexityEnabled) && hasOR);
        settings.kimiEnabled = Boolean((settings.kimiEnabled || pf.kimiEnabled) && hasOR);
        settings.ergoEnabled = Boolean((settings.ergoEnabled || pf.ergoEnabled) && hasOR);
      } else if (incPfMs > curPfMs) {
        settings.mistralEnabled = Boolean(pf.mistralEnabled && hasOR);
        settings.deepseekEnabled = Boolean(pf.deepseekEnabled && hasDS);
        settings.grokEnabled = Boolean(pf.grokEnabled && hasGK);
        settings.perplexityEnabled = Boolean(pf.perplexityEnabled && hasOR);
        settings.kimiEnabled = Boolean(pf.kimiEnabled && hasOR);
        settings.ergoEnabled = Boolean(pf.ergoEnabled && hasOR);
        settings.providerFlagsUpdatedAt = pf.updatedAt || "";
      }
    }
    modelUpdatesCache = { checkedAt: 0, payload: null };
  }

  const afterJson = JSON.stringify({
    sec: settings.secondaryModels,
    cs: settings.customSubmodels,
    rs: settings.removedSubmodelsAt,
    ds: settings.defaultSubmodels,
    du: settings.defaultsUpdatedAt,
    or: settings.openrouterApiKey,
    ou: settings.openrouterUpdatedAt,
    pf: [settings.mistralEnabled, settings.deepseekEnabled, settings.grokEnabled, settings.perplexityEnabled, settings.kimiEnabled, settings.ergoEnabled, settings.providerFlagsUpdatedAt],
    dm: settings.dismissedModelUpdateIds,
  });
  return { settingsChanged: beforeJson !== afterJson, usersChanged: false };
}

async function runLocalCloudSync({ force = false, reason = "auto" } = {}) {
  if (CLOUD_MODE) return { ok: false, error: "Only available in Local Version." };
  if (cloudSyncInFlight && !force) return cloudSyncInFlight;
  const run = (async () => {
    lastCloudSyncAttemptMs = Date.now();
    const settings = loadSettings();
    const cs = sanitizeCloudSync(settings.cloudSync);
    if (!cs.enabled || !cs.token || !cs.email) {
      return { ok: false, error: "Cloud Sync is not connected.", cloudSync: summarizeCloudSync(cs) };
    }
    try {
      const localStore = loadStore(null);
      const localUsers = loadUsers();
      const localSyncActor = {
        role: cs.userRole === "guest" ? "guest" : "host",
        email: cs.email,
        name: cs.userName || "",
        isLocalPeer: true,
      };
      const localInvitesSync = buildInvitesSyncPayload(localUsers, localSyncActor);
      const localResendSync = localSyncActor.role === "host" ? sanitizeResendSyncObj(settings.resend) : null;
      const localModelsSync = buildModelsSyncPayload(settings, localUsers, localSyncActor);
      const resp = await postCloudJson(
        `${cs.cloudUrl}/api/sync/merge`,
        { Authorization: `Bearer ${cs.token}` },
        {
          email: cs.email,
          store: localStore,
          invitesSync: localInvitesSync,
          modelsSync: localModelsSync,
          ...(localResendSync ? { resendSync: localResendSync } : {}),
          client: "local",
          reason,
        },
        { timeoutSeconds: 35, maxAttempts: 3 }
      );
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok || !data.store) {
        const errMsg = resp.status === 401 || resp.status === 403
          ? (data.error || "Cloud session expired — please reconnect Cloud Sync.")
          : (data.error || `Cloud sync failed (HTTP ${resp.status}).`);
        const latestSettings = loadSettings();
        latestSettings.cloudSync = { ...sanitizeCloudSync(latestSettings.cloudSync), lastError: errMsg };
        saveSettings(latestSettings);
        return { ok: false, error: errMsg, cloudSync: summarizeCloudSync(latestSettings.cloudSync) };
      }
      const freshLocal = loadStore(null);
      const finalStore = mergeStores(freshLocal, data.store);
      const prevJson = JSON.stringify(freshLocal);
      const nextJson = JSON.stringify(finalStore);
      const storeChanged = prevJson !== nextJson;
      if (storeChanged) {
        saveStore(finalStore, null, { skipSyncTrigger: true });
      }
      let usersChanged = false;
      const freshUsers = loadUsers();
      if (data.invitesSync && typeof data.invitesSync === "object") {
        usersChanged = mergeInvitesSyncIntoUsers(freshUsers, data.invitesSync, localSyncActor);
        if (usersChanged) {
          saveUsers(freshUsers, { skipSyncTrigger: true });
        }
      }
      const syncedAt = data.syncedAt || new Date().toISOString();
      const latestSettings = loadSettings();
      let modelsChanged = false;
      if (data.modelsSync && typeof data.modelsSync === "object") {
        const mRes = applyIncomingModelsSync(latestSettings, freshUsers, data.modelsSync, localSyncActor);
        modelsChanged = Boolean(mRes.settingsChanged || mRes.usersChanged);
        if (mRes.usersChanged) saveUsers(freshUsers, { skipSyncTrigger: true });
      }
      if (localSyncActor.role === "host" && data.resendSync) {
        const mergedResend = mergeResendSettingsSync(latestSettings.resend, data.resendSync);
        if (mergedResend) latestSettings.resend = mergedResend;
      }
      const changed = storeChanged || usersChanged || modelsChanged;
      latestSettings.cloudSync = {
        ...sanitizeCloudSync(latestSettings.cloudSync),
        lastSyncAt: syncedAt,
        lastError: "",
      };
      saveSettings(latestSettings);
      return { ok: true, syncedAt, changed, usersChanged, modelsChanged, cloudSync: summarizeCloudSync(latestSettings.cloudSync) };
    } catch (err) {
      const detail = (err && (err.code || (err.cause && err.cause.code) || err.message)) || "network error";
      const errMsg = `Could not reach Cloud Version: ${detail}`;
      const latestSettings = loadSettings();
      latestSettings.cloudSync = { ...sanitizeCloudSync(latestSettings.cloudSync), lastError: errMsg };
      saveSettings(latestSettings);
      return { ok: false, error: errMsg, cloudSync: summarizeCloudSync(latestSettings.cloudSync) };
    }
  })();
  cloudSyncInFlight = run;
  try {
    return await run;
  } finally {
    if (cloudSyncInFlight === run) cloudSyncInFlight = null;
  }
}

function saveStore(store, user = null, opts = {}) {
  const storePath = getStorePathForUser(user);
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2), "utf8");
  if (!CLOUD_MODE && !opts.skipSyncTrigger) {
    scheduleLocalCloudSync("save", 1500);
  }
}

const BUILTIN_MODEL_KEYS = new Set([
  "gemini",
  "claude",
  "codex",
  "mistral",
  "deepseek",
  "grok",
  "perplexity",
  "kimi",
  "ergo",
]);

function extractChatEnsemble(chatObj) {
  if (!chatObj || typeof chatObj !== "object") return null;
  const msgs = Array.isArray(chatObj.messages) ? chatObj.messages : [];
  const firstAssistant = msgs.find((m) => m && m.role === "assistant");
  if (firstAssistant) {
    if (firstAssistant.ensemble && typeof firstAssistant.ensemble === "object" && firstAssistant.ensemble.scope) {
      return firstAssistant.ensemble;
    }
    const thDir = firstAssistant.taskHistory && firstAssistant.taskHistory.director;
    const rawScope = String(
      firstAssistant.scope ||
      (thDir && thDir.role === "solo" && thDir.key ? thDir.key : "all3")
    ).trim();
    if (rawScope && rawScope !== "all3") {
      const soloLabel = String(
        firstAssistant.directorLabel || (thDir && thDir.label) || rawScope
      ).trim();
      return {
        scope: rawScope,
        director: rawScope,
        directorLabel: soloLabel,
        models: [rawScope],
        labels: [soloLabel],
        includeGemini: rawScope === "gemini",
        includeClaude: rawScope === "claude",
        includeCodex: rawScope === "codex",
        includeMistral: rawScope === "mistral",
        includeDeepSeek: rawScope === "deepseek",
        includeGrok: rawScope === "grok",
        includePerplexity: rawScope === "perplexity",
        includeKimi: rawScope === "kimi",
        includeErgo: rawScope === "ergo",
        customSecondaryKeys: BUILTIN_MODEL_KEYS.has(rawScope) ? [] : [rawScope],
        customSecondaries: [],
        submodels: null,
      };
    }
    const dirKey = String(firstAssistant.director || (thDir && thDir.key) || "gemini").trim();
    const peerItems = Array.isArray(firstAssistant.panelists) && firstAssistant.panelists.length
      ? firstAssistant.panelists.map((p) => ({ key: String(p.model || "").trim(), label: String(p.label || p.model || "").trim() })).filter((x) => x.key)
      : Array.isArray(firstAssistant.taskHistory && firstAssistant.taskHistory.models)
      ? firstAssistant.taskHistory.models.map((m) => ({ key: String(m.key || "").trim(), label: String(m.label || m.key || "").trim() })).filter((x) => x.key)
      : [];
    const involved = new Set([dirKey, ...peerItems.map((x) => x.key)].filter(Boolean));
    const dirLabel = String(firstAssistant.directorLabel || (thDir && thDir.label) || dirKey).trim();
    return {
      scope: "all3",
      director: dirKey,
      directorLabel: dirLabel,
      models: [dirKey, ...peerItems.map((x) => x.key).filter((k) => k && k !== dirKey)],
      labels: [dirLabel, ...peerItems.filter((x) => x.key !== dirKey).map((x) => x.label)],
      includeGemini: involved.has("gemini"),
      includeClaude: involved.has("claude"),
      includeCodex: involved.has("codex"),
      includeMistral: involved.has("mistral"),
      includeDeepSeek: involved.has("deepseek"),
      includeGrok: involved.has("grok"),
      includePerplexity: involved.has("perplexity"),
      includeKimi: involved.has("kimi"),
      includeErgo: involved.has("ergo"),
      customSecondaryKeys: [...involved].filter((k) => !BUILTIN_MODEL_KEYS.has(k)),
      customSecondaries: [],
      submodels: null,
    };
  }
  if (chatObj.pendingRun && typeof chatObj.pendingRun === "object") {
    const pr = chatObj.pendingRun;
    const prScope = String(pr.scope || "all3");
    if (prScope !== "all3") {
      return {
        scope: prScope,
        director: prScope,
        directorLabel: prScope,
        models: [prScope],
        labels: [prScope],
        includeGemini: prScope === "gemini",
        includeClaude: prScope === "claude",
        includeCodex: prScope === "codex",
        includeMistral: prScope === "mistral",
        includeDeepSeek: prScope === "deepseek",
        includeGrok: prScope === "grok",
        includePerplexity: prScope === "perplexity",
        includeKimi: prScope === "kimi",
        includeErgo: prScope === "ergo",
        customSecondaryKeys: BUILTIN_MODEL_KEYS.has(prScope) ? [] : [prScope],
        customSecondaries: Array.isArray(pr.customSecondaries) ? pr.customSecondaries.filter((c) => c && c.key === prScope) : [],
        submodels: pr.submodels || null,
      };
    }
    const prCust = Array.isArray(pr.customSecondaries) ? pr.customSecondaries.filter((c) => c && c.key) : [];
    const prModels = [];
    if (pr.includeGemini !== false) prModels.push("gemini");
    if (pr.includeClaude !== false) prModels.push("claude");
    if (pr.includeCodex !== false) prModels.push("codex");
    if (pr.includeMistral) prModels.push("mistral");
    if (pr.includeDeepSeek) prModels.push("deepseek");
    if (pr.includeGrok) prModels.push("grok");
    if (pr.includePerplexity) prModels.push("perplexity");
    if (pr.includeKimi) prModels.push("kimi");
    if (pr.includeErgo) prModels.push("ergo");
    for (const c of prCust) prModels.push(c.key);
    return {
      scope: "all3",
      director: pr.director || "gemini",
      directorLabel: pr.director || "gemini",
      models: prModels,
      labels: prModels,
      includeGemini: pr.includeGemini !== false,
      includeClaude: pr.includeClaude !== false,
      includeCodex: pr.includeCodex !== false,
      includeMistral: Boolean(pr.includeMistral),
      includeDeepSeek: Boolean(pr.includeDeepSeek),
      includeGrok: Boolean(pr.includeGrok),
      includePerplexity: Boolean(pr.includePerplexity),
      includeKimi: Boolean(pr.includeKimi),
      includeErgo: Boolean(pr.includeErgo),
      customSecondaryKeys: prCust.map((c) => c.key),
      customSecondaries: prCust,
      submodels: pr.submodels || null,
    };
  }
  return null;
}

function summarizeChats(chats) {
  return chats
    .map((c) => {
      const msgs = Array.isArray(c.messages) ? c.messages : [];
      const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
      const answeredAndIdle = Boolean(!c.pendingRun && lastMsg && lastMsg.role === "assistant");
      const isRunning = Boolean(!answeredAndIdle && activeRunningChats.has(c.id));
      const hasAnswer = msgs.some((m) => m && m.role === "assistant");
      const isPaused = Boolean(!answeredAndIdle && c.pendingRun && c.pendingRun.status === "paused");
      const isInterrupted = Boolean(!isRunning && !answeredAndIdle && lastMsg && lastMsg.role === "user");
      const ens = extractChatEnsemble(c);
      const ensembleSummary = ens
        ? {
            scope: ens.scope,
            director: ens.director,
            directorLabel: ens.directorLabel,
            models: ens.models,
            labels: ens.labels,
            includeGemini: Boolean(ens.includeGemini),
            includeClaude: Boolean(ens.includeClaude),
            includeCodex: Boolean(ens.includeCodex),
            includeMistral: Boolean(ens.includeMistral),
            includeDeepSeek: Boolean(ens.includeDeepSeek),
            includeGrok: Boolean(ens.includeGrok),
            includePerplexity: Boolean(ens.includePerplexity),
            includeKimi: Boolean(ens.includeKimi),
            includeErgo: Boolean(ens.includeErgo),
            customSecondaryKeys: Array.isArray(ens.customSecondaryKeys) ? ens.customSecondaryKeys : [],
            submodels: ens.submodels || null,
          }
        : null;
      return {
        id: c.id,
        title: c.title,
        projectId: c.projectId || null,
        parentChatId: c.parentChatId || null,
        followUpFromChatId: c.followUpFromChatId || null,
        archived: Boolean(c.archived),
        archiveFolderId: c.archiveFolderId || null,
        archivePinned: Boolean(c.archivePinned),
        hasAnswer,
        isRunning,
        isPaused,
        isInterrupted,
        interruptedReason: (c.pendingRun && c.pendingRun.pauseReason) || "",
        createdAt: c.createdAt || c.updatedAt || "",
        updatedAt: c.updatedAt,
        createdAt: c.createdAt,
        messageCount: msgs.length,
        ensemble: ensembleSummary,
      };
    })
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function readBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request payload too large (max 25 MB)."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function readRawBuffer(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Binary payload too large (max 25 MB)."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const pdfExportCache = new Map();
function prunePdfExportCache() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [k, v] of pdfExportCache.entries()) {
    if (!v || v.createdAt < cutoff) pdfExportCache.delete(k);
  }
  while (pdfExportCache.size > 24) {
    const oldestKey = pdfExportCache.keys().next().value;
    if (!oldestKey) break;
    pdfExportCache.delete(oldestKey);
  }
}

function checkCli(cmd) {
  return new Promise((resolve) => {
    const spec = resolveCliSpawnSpec(cmd, ["--version"]);
    const child = spawn(spec.file, spec.args, {
      env: CLI_ENV,
      shell: spec.shell,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const timer = setTimeout(() => {
      terminateCliProcess(child, true);
      resolve({ available: false, version: "" });
    }, 5000);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ available: false, version: "" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        available: code === 0,
        version: out.trim().split("\n")[0] || "",
      });
    });
  });
}

function postJsonFlexible(urlStr, headers, bodyObj, timeoutSeconds = 600, abortSignal = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const mod = parsed.protocol === "http:" ? http : https;
    const payload = Buffer.from(JSON.stringify(bodyObj), "utf8");
    const reqHeaders = {
      ...headers,
      "Content-Length": String(payload.length),
    };
    let settled = false;
    let timedOut = false;
    let timer = null;
    let req = null;
    const onAbort = () => {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      try { req?.destroy(abortErr); } catch {}
      finish(abortErr);
    };
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (abortSignal && typeof abortSignal.removeEventListener === "function") {
        try { abortSignal.removeEventListener("abort", onAbort); } catch {}
      }
      if (err) reject(err);
      else resolve(val);
    };
    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      if (typeof abortSignal.addEventListener === "function") {
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }
    }
    req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const rawBuf = Buffer.concat(chunks);
          const enc = String(res.headers["content-encoding"] || "").toLowerCase();
          let rawText = "";
          try {
            if (enc.includes("gzip")) rawText = zlib.gunzipSync(rawBuf).toString("utf8");
            else if (enc.includes("deflate")) rawText = zlib.inflateSync(rawBuf).toString("utf8");
            else if (enc.includes("br") && typeof zlib.brotliDecompressSync === "function") rawText = zlib.brotliDecompressSync(rawBuf).toString("utf8");
            else rawText = rawBuf.toString("utf8");
          } catch {
            rawText = rawBuf.toString("utf8");
          }
          const status = Number(res.statusCode || 0);
          finish(null, {
            ok: status >= 200 && status < 300,
            status,
            text: async () => rawText,
            json: async () => JSON.parse(rawText),
          });
        });
        res.on("error", (err) => finish(err));
      }
    );
    // Disable Node socket inactivity timeout so Exhaustive has zero app-level time limits
    req.setTimeout(0);
    if (Number(timeoutSeconds) > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        const abortErr = new Error(`Timed out after ${timeoutSeconds}s`);
        abortErr.name = "AbortError";
        req.destroy(abortErr);
      }, Number(timeoutSeconds) * 1000);
    }
    req.on("error", (err) => {
      if (timedOut) {
        const abortErr = new Error(`Timed out after ${timeoutSeconds}s`);
        abortErr.name = "AbortError";
        finish(abortErr);
      } else {
        finish(err);
      }
    });
    req.write(payload);
    req.end();
  });
}

function postOpenRouterStreaming(urlStr, headers, bodyObj, opts = {}) {
  const {
    noResponseTimeoutSec = 360,
    midStreamStallSec = 180,
    onProgress = null,
    abortSignal = null,
  } = opts || {};
  return new Promise((resolve) => {
    const parsed = new URL(urlStr);
    const mod = parsed.protocol === "http:" ? http : https;
    const payload = Buffer.from(JSON.stringify(bodyObj), "utf8");
    const reqHeaders = {
      ...headers,
      "Accept-Encoding": "identity",
      "Content-Length": String(payload.length),
    };
    const startedMs = Date.now();
    let lastTokenAt = startedMs;
    let hasAnyToken = false;
    let accContent = "";
    let finishReason = "";
    let nativeFinishReason = "";
    let usageObj = null;
    let annotations = [];
    let citations = null;
    let streamError = null;
    let settled = false;
    let req = null;

    const hasNoRespLimit = Number(noResponseTimeoutSec) > 0;
    const hasStallLimit = Number(midStreamStallSec) > 0;
    let watchdog = null;
    const onAbortSignal = () => {
      try { req?.destroy(); } catch {}
      if (accContent.trim().length >= MIN_PARTIAL_RESPONSE_CHARS) {
        finish({
          ok: true,
          status: 200,
          isStream: true,
          partial: true,
          accContent,
          finishReason: "stop",
          nativeFinishReason: "partial_abort",
          usage: usageObj,
          annotations,
          citations,
        });
      } else {
        finish({ ok: false, status: 0, timedOutZeroResponse: true, accContent: "" });
      }
    };

    const finish = (resultObj) => {
      if (settled) return;
      settled = true;
      if (watchdog) clearInterval(watchdog);
      if (abortSignal && typeof abortSignal.removeEventListener === "function") {
        try { abortSignal.removeEventListener("abort", onAbortSignal); } catch {}
      }
      resolve(resultObj);
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbortSignal();
        return;
      }
      if (typeof abortSignal.addEventListener === "function") {
        abortSignal.addEventListener("abort", onAbortSignal, { once: true });
      }
    }

    if (hasNoRespLimit || hasStallLimit) {
      watchdog = setInterval(() => {
        const now = Date.now();
        const totalElapsedSec = (now - startedMs) / 1000;
        const idleSec = (now - lastTokenAt) / 1000;
        const hasVisible = accContent.trim().length > 0;

        if (!hasVisible && !hasAnyToken) {
          if (hasNoRespLimit && totalElapsedSec >= Number(noResponseTimeoutSec)) {
            try { req?.destroy(); } catch {}
            finish({ ok: false, status: 0, timedOutZeroResponse: true, accContent: "" });
          }
        } else if (!hasVisible && hasAnyToken) {
          const reasoningCapSec = hasNoRespLimit ? Number(noResponseTimeoutSec) * 1.5 : 0;
          if ((hasStallLimit && idleSec >= Number(midStreamStallSec)) || (reasoningCapSec > 0 && totalElapsedSec >= reasoningCapSec)) {
            try { req?.destroy(); } catch {}
            finish({ ok: false, status: 0, timedOutZeroResponse: true, accContent: "" });
          }
        } else if (hasStallLimit && idleSec >= Number(midStreamStallSec)) {
          // Visible response text is already accumulating — never cut off while active; if stalled mid-stream, keep partial text!
          try { req?.destroy(); } catch {}
          if (accContent.trim().length >= MIN_PARTIAL_RESPONSE_CHARS) {
            finish({
              ok: true,
              status: 200,
              isStream: true,
              partial: true,
              accContent,
              finishReason: "stop",
              nativeFinishReason: "partial_stall",
              usage: usageObj,
              annotations,
              citations,
            });
          } else {
            finish({ ok: false, status: 0, timedOutZeroResponse: true, accContent: "" });
          }
        }
      }, 1000);
      watchdog.unref?.();
    }

    req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: reqHeaders,
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        const enc = String(res.headers["content-encoding"] || "").toLowerCase();
        const ctype = String(res.headers["content-type"] || "").toLowerCase();

        if (status < 200 || status >= 300) {
          const errChunks = [];
          res.on("data", (c) => errChunks.push(c));
          res.on("end", () => {
            const rawBuf = Buffer.concat(errChunks);
            let rawText = "";
            try {
              if (enc.includes("gzip")) rawText = zlib.gunzipSync(rawBuf).toString("utf8");
              else if (enc.includes("deflate")) rawText = zlib.inflateSync(rawBuf).toString("utf8");
              else if (enc.includes("br") && typeof zlib.brotliDecompressSync === "function") rawText = zlib.brotliDecompressSync(rawBuf).toString("utf8");
              else rawText = rawBuf.toString("utf8");
            } catch {
              rawText = rawBuf.toString("utf8");
            }
            finish({ ok: false, status, isStream: false, rawText, accContent: "" });
          });
          res.on("error", (err) => finish({ ok: false, status, netError: err, accContent }));
          return;
        }

        let streamSrc = res;
        try {
          if (enc.includes("gzip")) streamSrc = res.pipe(zlib.createGunzip());
          else if (enc.includes("deflate")) streamSrc = res.pipe(zlib.createInflate());
          else if (enc.includes("br") && typeof zlib.createBrotliDecompress === "function") streamSrc = res.pipe(zlib.createBrotliDecompress());
        } catch {}

        const isSseHeader = ctype.includes("event-stream");
        let modeDecided = isSseHeader ? "sse" : "";
        let lineBuf = "";
        let rawJsonFallback = "";

        const parseSseLine = (rawLine) => {
          const line = rawLine.trim();
          if (!line || line.startsWith(":")) return;
          if (!line.startsWith("data:")) return;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === "[DONE]") return;
          let pkt = null;
          try { pkt = JSON.parse(dataStr); } catch { return; }
          if (!pkt || typeof pkt !== "object") return;
          if (pkt.error) {
            streamError = pkt.error;
          }
          if (pkt.usage && typeof pkt.usage === "object") {
            usageObj = pkt.usage;
          }
          if (Array.isArray(pkt.citations) && pkt.citations.length) {
            citations = pkt.citations;
          }
          const ch = Array.isArray(pkt.choices) ? pkt.choices[0] : null;
          if (ch) {
            const delta = ch.delta || {};
            if (typeof delta.content === "string" && delta.content.length > 0) {
              accContent += delta.content;
              lastTokenAt = Date.now();
              hasAnyToken = true;
              if (typeof onProgress === "function") {
                try { onProgress(accContent, true); } catch {}
              }
            } else if (
              (typeof delta.reasoning === "string" && delta.reasoning.length > 0) ||
              (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) ||
              (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0)
            ) {
              lastTokenAt = Date.now();
              hasAnyToken = true;
              if (typeof onProgress === "function") {
                try { onProgress(accContent, false); } catch {}
              }
            } else if (typeof ch.message?.content === "string" && ch.message.content.length > 0 && !accContent) {
              accContent += ch.message.content;
              lastTokenAt = Date.now();
              hasAnyToken = true;
              if (typeof onProgress === "function") {
                try { onProgress(accContent, true); } catch {}
              }
            }
            if (Array.isArray(delta.annotations) && delta.annotations.length) {
              annotations.push(...delta.annotations);
            } else if (Array.isArray(ch.message?.annotations) && ch.message.annotations.length) {
              annotations.push(...ch.message.annotations);
            }
            if (ch.finish_reason) finishReason = String(ch.finish_reason);
            if (ch.native_finish_reason) nativeFinishReason = String(ch.native_finish_reason);
          }
        };

        streamSrc.on("data", (chunk) => {
          const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
          if (!modeDecided) {
            const probe = (lineBuf + str).trimStart();
            if (!probe) return;
            modeDecided = (probe.startsWith("data:") || probe.startsWith(":")) ? "sse" : "json";
          }
          if (modeDecided === "json") {
            rawJsonFallback += str;
            lastTokenAt = Date.now();
            return;
          }
          lineBuf += str;
          let nlIdx;
          while ((nlIdx = lineBuf.indexOf("\n")) !== -1) {
            const oneLine = lineBuf.slice(0, nlIdx);
            lineBuf = lineBuf.slice(nlIdx + 1);
            parseSseLine(oneLine);
          }
        });

        streamSrc.on("end", () => {
          if (modeDecided === "sse") {
            if (lineBuf.trim()) parseSseLine(lineBuf);
            if (streamError && accContent.trim().length < MIN_PARTIAL_RESPONSE_CHARS) {
              finish({
                ok: false,
                status: Number(streamError.code || 502),
                isStream: true,
                rawText: JSON.stringify({ error: streamError }),
                accContent,
              });
              return;
            }
            const isPartialErr = Boolean(streamError && accContent.trim().length >= MIN_PARTIAL_RESPONSE_CHARS);
            finish({
              ok: true,
              status: 200,
              isStream: true,
              partial: isPartialErr,
              accContent,
              finishReason,
              nativeFinishReason,
              usage: usageObj,
              annotations,
              citations,
            });
          } else {
            finish({
              ok: true,
              status,
              isStream: false,
              rawText: rawJsonFallback,
              accContent: "",
            });
          }
        });

        streamSrc.on("error", (err) => {
          if (accContent.trim().length >= MIN_PARTIAL_RESPONSE_CHARS) {
            finish({
              ok: true,
              status: 200,
              isStream: true,
              partial: true,
              accContent,
              finishReason: "stop",
              nativeFinishReason: "partial_socket_drop",
              usage: usageObj,
              annotations,
              citations,
            });
          } else {
            finish({ ok: false, status, netError: err, accContent });
          }
        });
      }
    );

    req.setTimeout(0);
    req.on("error", (err) => {
      if (accContent.trim().length >= MIN_PARTIAL_RESPONSE_CHARS) {
        finish({
          ok: true,
          status: 200,
          isStream: true,
          partial: true,
          accContent,
          finishReason: "stop",
          nativeFinishReason: "partial_socket_drop",
          usage: usageObj,
          annotations,
          citations,
        });
      } else {
        finish({ ok: false, status: 0, netError: err, accContent });
      }
    });
    req.write(payload);
    req.end();
  });
}

function computeOpenRouterMaxTokens(providerKey, runOpts = {}) {
  if (Number(runOpts?.maxTokens) > 0) return Math.floor(Number(runOpts.maxTokens));
  const depth = String(runOpts?.depth || "auto").toLowerCase();
  const role = String(runOpts?.role || "").toLowerCase();
  const isSecondary = role === "secondary" || (
    role !== "solo" &&
    role !== "director" &&
    (["mistral", "deepseek", "grok", "perplexity", "kimi", "ergo"].includes(providerKey) || String(providerKey || "").startsWith("custom_"))
  );
  if (depth === "brief") {
    return isSecondary ? 2048 : 4096;
  }
  // Auto and Exhaustive both receive full top-tier token headroom (with Exhaustive also having unlimited continuations & zero time limits)
  if (role === "solo" || role === "director") return 32768;
  return isSecondary ? 8192 : 24576;
}

function sleepWithJitter(baseMs, jitterMs = 900) {
  const wait = Math.max(250, Math.floor(baseMs + Math.random() * jitterMs));
  return new Promise((resolve) => setTimeout(resolve, wait));
}

function trimPromptToCharBudget(rawText, budgetChars) {
  const str = String(rawText || "");
  if (str.length <= budgetChars || budgetChars < 4000) return str;
  const headChars = Math.floor(budgetChars * 0.72);
  const tailChars = Math.max(1500, budgetChars - headChars - 240);
  return (
    str.slice(0, headChars) +
    `\n\n[... Note: Middle ${(str.length - headChars - tailChars).toLocaleString()} characters omitted only because this specific model's hardware context window was exceeded ...]\n\n` +
    str.slice(str.length - tailChars)
  );
}

function applyContentCharBudget(userContent, budgetChars) {
  if (typeof userContent === "string") return trimPromptToCharBudget(userContent, budgetChars);
  if (Array.isArray(userContent)) {
    return userContent.map((part) => {
      if (part && part.type === "text" && typeof part.text === "string") {
        return { ...part, text: trimPromptToCharBudget(part.text, budgetChars) };
      }
      return part;
    });
  }
  return userContent;
}

function getContentCharLength(userContent) {
  if (typeof userContent === "string") return userContent.length;
  if (Array.isArray(userContent)) {
    return userContent.reduce((sum, p) => sum + ((p && p.type === "text" && typeof p.text === "string") ? p.text.length : 0), 0);
  }
  return 0;
}

function stitchContinuationText(existingText, nextRawChunk) {
  const prev = String(existingText || "");
  let next = String(nextRawChunk || "");
  if (!prev) return next;
  if (!next.trim()) return prev;

  // Strip accidental meta-preamble line only if followed by actual content
  next = next.replace(/^(?:Sure[,!]?\s*)?(?:Here(?:'s| is) the continuation[^:\n]*:\s*\n+)/i, "");

  const nextTrimStart = next.replace(/^[ \t\r\n]+/, "");
  // 1. Exact suffix-to-prefix overlap check (4..280 chars), also tolerating up to 40 chars of leading quote/ellipsis wrapper
  const headWindow = nextTrimStart.slice(0, 340);
  const maxOverlap = Math.min(280, prev.length, headWindow.length);
  for (let len = maxOverlap; len >= 5; len--) {
    const suffix = prev.slice(prev.length - len);
    const pos = headWindow.indexOf(suffix);
    if (pos === 0 || (pos > 0 && pos <= 12 && /^[."“”'‘’…\-–—\s]+$/.test(headWindow.slice(0, pos)))) {
      return prev + nextTrimStart.slice(pos + len);
    }
  }

  // 2. Fallback join if the model did not repeat the anchor
  if (/^\s/.test(next) || /\s$/.test(prev)) {
    return prev + next;
  }
  const lastCh = prev[prev.length - 1];
  if (/[-–—/([{"“‘]/.test(lastCh) || /^[.,!?;:)\]}"”’—–-]/.test(nextTrimStart)) {
    return prev + nextTrimStart;
  }
  return prev + " " + nextTrimStart;
}

function classifyOpenRouterLimitError(status, msgStr) {
  const raw = String(msgStr || "").trim();
  const isGuardrail =
    (status === 403 && /budget limit|guardrail|limit exceeded|spend limit|key limit/i.test(raw)) ||
    /api key budget limit|guardrail|daily limit|weekly limit|monthly limit/i.test(raw);
  const isCredits =
    status === 402 ||
    /insufficient credits|more credits|payment required|exceed your available credits|spend limit|out of credits/i.test(raw);
  if (!isGuardrail && !isCredits) return null;

  const kind = isGuardrail ? "guardrail" : "credits";
  const usageMatch = raw.match(/\$([\d.,]+)\s+of\s+\$([\d.,]+)\s+used/i);
  const periodMatch = raw.match(/\((daily|weekly|monthly)\s+limit\)/i);
  const resetMatch = raw.match(/resets\s+([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z)/i);
  const urlMatch = raw.match(/https:\/\/openrouter\.ai\/[^\s.,;)]+/i);

  return {
    kind,
    status: Number(status) || 0,
    message: raw,
    used: usageMatch ? `$${usageMatch[1]}` : null,
    limit: usageMatch ? `$${usageMatch[2]}` : null,
    period: periodMatch ? periodMatch[1].toLowerCase() : null,
    resetsAt: resetMatch ? resetMatch[1] : null,
    manageUrl: urlMatch
      ? urlMatch[0].replace(/[.)]+$/, "")
      : (kind === "guardrail"
          ? "https://openrouter.ai/workspaces/default/guardrails"
          : "https://openrouter.ai/settings/credits"),
  };
}

async function executeOpenRouterSingleTurn({
  modelKey,
  submodelLabel,
  label,
  openrouterId,
  messages,
  initialMaxTokens,
  startedAtMs,
  timeoutSeconds = 600,
  primaryZeroRespSec = 0,
  depth = "auto",
  openrouterApiKey,
  onShrinkUserContent = null,
  onProgress = null,
  hasFallbackNext = false,
  abortSignal = null,
}) {
  const maxAttempts = hasFallbackNext ? 2 : 4;
  let effMaxTokens = initialMaxTokens;
  let omitMaxTokens = false;
  let curMessages = messages;
  let stepDownIdx = 0;
  const contextTokenSteps = [16384, 10240, 6144];
  let lastFailure = null;

  const isExhaustiveDepth = String(depth || "").toLowerCase() === "exhaustive";
  const isPrimaryModel = PRIMARY_MODEL_KEYS.has(modelKey);
  const zeroRespBudgetSec = isExhaustiveDepth
    ? 0
    : (Number(primaryZeroRespSec) > 0
        ? Number(primaryZeroRespSec)
        : (isPrimaryModel ? computeDynamicPrimaryZeroResponseSeconds(messages, 0, { depth }) : Number(timeoutSeconds)));
  const effStallSec = isExhaustiveDepth ? 0 : PRIMARY_MID_STREAM_STALL_SECONDS;
  const limitLabel = zeroRespBudgetSec > 0 ? formatDurationShort(zeroRespBudgetSec) : "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const elapsedSec = Math.floor((Date.now() - startedAtMs) / 1000);
    if (zeroRespBudgetSec > 0 && elapsedSec >= zeroRespBudgetSec) {
      return {
        ok: false,
        creditsExhausted: false,
        bootedForTimeout: true,
        bootLimitSec: zeroRespBudgetSec,
        errorText: isPrimaryModel
          ? `${label} produced zero response for over ${limitLabel} and was booted from this prompt.`
          : `${label} timed out after ${zeroRespBudgetSec}s.`,
      };
    }
    const remNoRespSec = zeroRespBudgetSec > 0 ? Math.max(5, zeroRespBudgetSec - elapsedSec) : 0;
    const payload = {
      model: openrouterId,
      messages: curMessages,
      stream: true,
      usage: { include: true },
      ...(!omitMaxTokens && effMaxTokens > 0 ? { max_tokens: effMaxTokens } : {}),
    };
    try {
      const streamRes = await postOpenRouterStreaming(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          "Content-Type": "application/json",
          Authorization: `Bearer ${openrouterApiKey}`,
          "HTTP-Referer": process.env.PUBLIC_URL || `http://localhost:${PORT}`,
          "X-Title": "Model Collab Studio",
        },
        payload,
        {
          noResponseTimeoutSec: remNoRespSec,
          midStreamStallSec: effStallSec,
          onProgress,
          abortSignal,
        }
      );

      if (streamRes.timedOutZeroResponse) {
        return {
          ok: false,
          creditsExhausted: false,
          bootedForTimeout: true,
          bootLimitSec: zeroRespBudgetSec,
          errorText: isPrimaryModel
            ? `${label} produced zero response for over ${limitLabel} and was booted from this prompt.`
            : `${label} timed out after ${zeroRespBudgetSec}s.`,
        };
      }

      if (streamRes.netError) {
        throw streamRes.netError;
      }

      if (streamRes.ok && streamRes.isStream) {
        const rawContent = streamRes.partial
          ? formatPartialPreservedText(streamRes.accContent)
          : String(streamRes.accContent || "");
        if (!rawContent.trim() && attempt < maxAttempts) {
          await sleepWithJitter(attempt * 1500, 800);
          continue;
        }
        const fReason = String(streamRes.finishReason || "").toLowerCase();
        const nfReason = String(streamRes.nativeFinishReason || "").toLowerCase();
        const hitLengthLimit = !streamRes.partial && (
          fReason === "length" ||
          fReason === "max_tokens" ||
          nfReason === "length" ||
          nfReason === "max_tokens"
        );
        const costUsd = Number.isFinite(Number(streamRes.usage?.cost)) ? Number(streamRes.usage.cost) : 0;
        const syntheticData = {
          usage: streamRes.usage || {},
          citations: streamRes.citations || undefined,
          choices: [{
            finish_reason: streamRes.finishReason || "stop",
            native_finish_reason: streamRes.nativeFinishReason || "",
            message: {
              content: rawContent,
              annotations: streamRes.annotations && streamRes.annotations.length ? streamRes.annotations : undefined,
            },
          }],
        };
        return {
          ok: true,
          partial: Boolean(streamRes.partial),
          rawContent,
          hitLengthLimit,
          effMaxTokens,
          data: syntheticData,
          costUsd,
        };
      }

      const res = { ok: streamRes.ok, status: streamRes.status };
      const raw = String(streamRes.rawText || "");
      let data = null;
      try { data = JSON.parse(raw); } catch {}

      const embeddedErrorMsg = data?.error?.message ? String(data.error.message) : "";
      if (!res.ok || embeddedErrorMsg) {
        const status = !res.ok ? res.status : Number(data?.error?.code || 502);
        const msg = embeddedErrorMsg || raw || `HTTP ${status}`;
        const msgStr = String(msg);

        const isContextLengthErr =
          (status === 400 || status === 413 || status === 422) &&
          /maximum context length|context_length_exceeded|context length|prompt is too long|too many tokens|input is too long|exceeds the maximum|token limit/i.test(msgStr);

        if (isContextLengthErr && attempt < maxAttempts) {
          // Check if the provider stated exact context limit & prompt token count (e.g. "maximum context length is 131072 tokens. However, you requested 140000 tokens (115424 in the messages, 24576 in the completion)")
          const exactPair = msgStr.match(/maximum context length is\s*(\d+)[^]*?\((\d+)\s+in the messages/i);
          if (exactPair && !omitMaxTokens) {
            const maxCtx = Number(exactPair[1]);
            const msgToks = Number(exactPair[2]);
            const availOut = maxCtx - msgToks - 256;
            if (Number.isFinite(availOut) && availOut >= 2048) {
              effMaxTokens = availOut;
              continue;
            }
          }
          // Step down effMaxTokens gradually first so 100% of the uploaded file stays intact
          while (stepDownIdx < contextTokenSteps.length && contextTokenSteps[stepDownIdx] >= effMaxTokens) {
            stepDownIdx++;
          }
          if (!omitMaxTokens && stepDownIdx < contextTokenSteps.length) {
            effMaxTokens = contextTokenSteps[stepDownIdx++];
            continue;
          }
          // Only if the input prompt alone exceeds this specific model's physical hardware token limit, fit to its ceiling
          if (typeof onShrinkUserContent === "function") {
            const shrunk = onShrinkUserContent(msgStr);
            if (shrunk) {
              omitMaxTokens = true;
              curMessages = shrunk;
              continue;
            }
          }
        }

        if (!omitMaxTokens && status === 400 && /max_tokens|max_completion_tokens/i.test(msgStr) && attempt < maxAttempts) {
          omitMaxTokens = true;
          continue;
        }

        const isInFlightCreditLock = status === 402 && /in-flight requests|can only afford|fewer max_tokens/i.test(msgStr);
        const isInFlightSpendLock = status === 400 && /spend limit does not cover/i.test(msgStr);
        const isTransientUpstream = [408, 409, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529].includes(status) || /overloaded|rate limit|temporarily unavailable|provider returned error|bad gateway|upstream/i.test(msgStr);

        if (attempt < maxAttempts && (isInFlightCreditLock || isInFlightSpendLock || isTransientUpstream)) {
          const affordMatch = msgStr.match(/can only afford\s+(\d+)/i);
          if (affordMatch) {
            const affordable = Number(affordMatch[1]);
            if (Number.isFinite(affordable) && affordable >= 256) {
              effMaxTokens = Math.max(256, affordable - 96);
            }
          } else if (isInFlightCreditLock || isInFlightSpendLock) {
            effMaxTokens = Math.max(1024, Math.floor(effMaxTokens * 0.55));
          }
          const waitBase = (isInFlightCreditLock || isInFlightSpendLock)
            ? (attempt === 1 ? 3400 : 6200)
            : (attempt * 1900);
          await sleepWithJitter(waitBase, 1400);
          continue;
        }

        const openrouterLimit = classifyOpenRouterLimitError(status, msgStr);
        const creditsExhausted = Boolean(openrouterLimit);
        return {
          ok: false,
          creditsExhausted,
          openrouterLimit,
          errorText: `${label} returned an error (${status}): ${msgStr}`,
        };
      }

      const choice = data?.choices?.[0];
      const rawContent = typeof choice?.message?.content === "string" ? choice.message.content : "";
      if (!rawContent.trim() && attempt < maxAttempts) {
        await sleepWithJitter(attempt * 1500, 800);
        continue;
      }
      const finishReason = String(choice?.finish_reason || "").toLowerCase();
      const nativeFinishReason = String(choice?.native_finish_reason || "").toLowerCase();
      const hitLengthLimit =
        finishReason === "length" ||
        finishReason === "max_tokens" ||
        nativeFinishReason === "length" ||
        nativeFinishReason === "max_tokens";
      const costUsd = Number.isFinite(Number(data?.usage?.cost)) ? Number(data.usage.cost) : 0;
      return {
        ok: true,
        rawContent,
        hitLengthLimit,
        effMaxTokens,
        data,
        costUsd,
      };
    } catch (err) {
      const isAbort = err && err.name === "AbortError";
      const errMsg = err instanceof Error ? err.message : String(err);
      const isTransientSocket = !isAbort && /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network|fetch failed/i.test(errMsg);
      if (isTransientSocket && attempt < maxAttempts) {
        await sleepWithJitter(attempt * 1800, 900);
        continue;
      }
      const totalElapsedSec = Math.floor((Date.now() - startedAtMs) / 1000);
      const hitPrimaryBoot = Boolean(isPrimaryModel && zeroRespBudgetSec > 0 && (isAbort || totalElapsedSec >= zeroRespBudgetSec - 2));
      lastFailure = {
        ok: false,
        creditsExhausted: false,
        bootedForTimeout: hitPrimaryBoot,
        bootLimitSec: hitPrimaryBoot ? zeroRespBudgetSec : 0,
        errorText: hitPrimaryBoot
          ? `${label} produced zero response for over ${limitLabel} and was booted from this prompt.`
          : (isAbort && zeroRespBudgetSec > 0
              ? `${label} timed out after ${zeroRespBudgetSec}s.`
              : `${label} connection error: ${errMsg}`),
      };
      return lastFailure;
    }
  }
  return lastFailure || {
    ok: false,
    creditsExhausted: false,
    errorText: `${label} returned an error: Request did not complete after retries.`,
  };
}

async function executeOpenRouterChatRequest({ modelKey, submodelLabel, label, openrouterId, userContent, timeoutSeconds = 600, openrouterApiKey, runOpts = {}, includeSources = true }) {
  const started = Date.now();
  const depth = String(runOpts?.depth || "auto").toLowerCase();
  const role = String(runOpts?.role || "").toLowerCase();
  let effUserContent = userContent;
  const initialMaxTokens = computeOpenRouterMaxTokens(modelKey, runOpts);

  const onProgress = typeof runOpts?.onPartialProgress === "function" ? runOpts.onPartialProgress : null;
  const hasFallbackNext = Boolean(runOpts?.hasFallbackNext);
  const abortSignal = runOpts?.abortSignal || null;
  const primaryZeroRespSec = Number(runOpts?.primaryZeroRespSec) > 0
    ? Number(runOpts.primaryZeroRespSec)
    : (PRIMARY_MODEL_KEYS.has(modelKey) ? computeDynamicPrimaryZeroResponseSeconds(effUserContent, 0, runOpts) : 0);
  const firstTurn = await executeOpenRouterSingleTurn({
    modelKey,
    submodelLabel,
    label,
    openrouterId,
    messages: [{ role: "user", content: effUserContent }],
    initialMaxTokens,
    startedAtMs: started,
    timeoutSeconds,
    primaryZeroRespSec,
    depth,
    openrouterApiKey,
    onProgress,
    hasFallbackNext,
    abortSignal,
    onShrinkUserContent: (msgStr) => {
      const curLen = getContentCharLength(effUserContent);
      if (curLen <= 48000) return null;
      const limitMatch = msgStr.match(/(?:maximum context length is|limit(?: is|:)?|max(?:imum)?(?: of)?)\s*(\d{4,7})\s*tokens/i);
      let targetChars = Math.floor(curLen * 0.75);
      if (limitMatch) {
        const maxTok = Number(limitMatch[1]);
        if (Number.isFinite(maxTok) && maxTok >= 16000) {
          const safeInputTokens = Math.max(12000, maxTok - 6000);
          targetChars = Math.min(targetChars, Math.floor(safeInputTokens * 3.35));
        }
      }
      effUserContent = applyContentCharBudget(effUserContent, Math.max(48000, targetChars));
      return [{ role: "user", content: effUserContent }];
    },
  });

  if (!firstTurn.ok) {
    return {
      ok: false,
      model: modelKey,
      submodel: submodelLabel,
      label,
      elapsedMs: Date.now() - started,
      bootedForTimeout: Boolean(firstTurn.bootedForTimeout),
      bootLimitSec: Number(firstTurn.bootLimitSec || 0),
      creditsExhausted: Boolean(firstTurn.creditsExhausted),
      openrouterLimit: firstTurn.openrouterLimit || null,
      text: firstTurn.errorText,
    };
  }

  let accumulated = firstTurn.rawContent.replace(/\s+$/, "");
  let isPartialReply = Boolean(firstTurn.partial);
  let totalCostUsd = firstTurn.costUsd || 0;
  let lastData = firstTurn.data;
  let needsContinuation = Boolean(!isPartialReply && firstTurn.hitLengthLimit && accumulated.trim().length > 0);
  const maxContinuations = depth === "brief" ? 1 : (depth === "exhaustive" ? 16 : 5);

  for (let seg = 1; seg <= maxContinuations && needsContinuation; seg++) {
    const elapsedSec = Math.floor((Date.now() - started) / 1000);
    if (Number(timeoutSeconds) > 0 && elapsedSec >= Number(timeoutSeconds) - 20) break;

    const tailAnchor = accumulated.slice(-48).replace(/^\S*\s/, "").trim() || accumulated.slice(-32);
    const contMessages = [
      { role: "user", content: effUserContent },
      { role: "assistant", content: accumulated },
      {
        role: "user",
        content:
          `Your previous message was cut off mid-stream by an output token limit. Begin by repeating the exact final phrase "${tailAnchor}" and continue seamlessly from there to the end of your complete response, with zero preamble or commentary.`,
      },
    ];

    const nextTurn = await executeOpenRouterSingleTurn({
      modelKey,
      submodelLabel,
      label,
      openrouterId,
      messages: contMessages,
      initialMaxTokens,
      startedAtMs: started,
      timeoutSeconds,
      primaryZeroRespSec,
      depth,
      openrouterApiKey,
      abortSignal,
      onProgress: onProgress
        ? (segText, hasText) => onProgress(segText ? `${accumulated}\n${segText}` : accumulated, hasText)
        : null,
    });

    if (!nextTurn.ok || !nextTurn.rawContent || !nextTurn.rawContent.trim()) {
      break;
    }
    totalCostUsd += nextTurn.costUsd || 0;
    lastData = nextTurn.data || lastData;
    const prevLen = accumulated.length;
    accumulated = stitchContinuationText(accumulated, nextTurn.rawContent.replace(/\s+$/, ""));
    // Guard against degenerate zero-progress loops
    if (accumulated.length - prevLen < 12) break;
    needsContinuation = Boolean(nextTurn.hitLengthLimit);
  }

  let content = accumulated.trim() || "(No text returned)";
  if (includeSources && lastData) {
    const annotations = lastData?.choices?.[0]?.message?.annotations;
    const citations = lastData?.citations;
    if (Array.isArray(annotations) && annotations.length) {
      const links = annotations
        .map((a) => a?.url_citation)
        .filter((u) => u && u.url)
        .slice(0, 8)
        .map((u) => `- [${u.title || u.url}](${u.url})`);
      if (links.length) content += `\n\n**Sources:**\n${links.join("\n")}`;
    } else if (Array.isArray(citations) && citations.length) {
      const links = citations.slice(0, 8).map((u) => `- ${u}`);
      content += `\n\n**Sources:**\n${links.join("\n")}`;
    }
  }

  return {
    ok: true,
    partial: isPartialReply,
    model: modelKey,
    submodel: submodelLabel,
    label,
    elapsedMs: Date.now() - started,
    costUsd: totalCostUsd,
    text: content,
  };
}

async function runOpenRouter(providerKey, displayName, prompt, submodelChoice, timeoutSeconds = 600, apiKeyOverride = "", imageParts = [], runOpts = {}) {
  const sub = resolveSubmodel(providerKey, submodelChoice);
  const label = `${displayName} · ${sub.label}`;
  const openrouterApiKey = (apiKeyOverride || loadSettings().openrouterApiKey || "").trim();
  if (!openrouterApiKey) {
    return {
      ok: false,
      model: providerKey,
      submodel: sub.label,
      submodelKey: sub.key,
      label,
      elapsedMs: 0,
      text: `${displayName} needs an OpenRouter API key. Add your OpenRouter API key in the sidebar to enable it.`,
    };
  }
  const userContent = Array.isArray(imageParts) && imageParts.length > 0
    ? [{ type: "text", text: prompt }, ...imageParts]
    : prompt;
  const res = await executeOpenRouterChatRequest({
    modelKey: providerKey,
    submodelLabel: sub.label,
    label,
    openrouterId: sub.openrouterId || sub.cliArg,
    userContent,
    timeoutSeconds,
    openrouterApiKey,
    runOpts,
    includeSources: true,
  });
  return { ...res, submodelKey: sub.key };
}

async function runOpenRouterCustom(customSpec, prompt, timeoutSeconds = 600, apiKeyOverride = "", imageParts = [], runOpts = {}) {
  const key = customSpec.key;
  const displayName = customSpec.label || customSpec.modelId;
  const modelId = customSpec.modelId;
  const label = displayName;
  const openrouterApiKey = (apiKeyOverride || loadSettings().openrouterApiKey || "").trim();
  if (!openrouterApiKey) {
    return {
      ok: false,
      model: key,
      submodel: modelId,
      label,
      elapsedMs: 0,
      text: `${displayName} needs an OpenRouter API key. Add your OpenRouter API key to enable it.`,
    };
  }
  const userContent = Array.isArray(imageParts) && imageParts.length > 0
    ? [{ type: "text", text: prompt }, ...imageParts]
    : prompt;
  return executeOpenRouterChatRequest({
    modelKey: key,
    submodelLabel: modelId,
    label,
    openrouterId: modelId,
    userContent,
    timeoutSeconds,
    openrouterApiKey,
    runOpts,
    includeSources: false,
  });
}

async function runDeepSeek(prompt, submodelChoice, timeoutSeconds = 600, runOpts = {}) {
  const { deepseekApiKey, openrouterApiKey } = loadSettings();
  if (!deepseekApiKey && openrouterApiKey) {
    return runOpenRouter("deepseek", "DeepSeek", prompt, submodelChoice, timeoutSeconds, "", [], runOpts);
  }
  const sub = resolveSubmodel("deepseek", submodelChoice);
  const label = `DeepSeek · ${sub.label}`;
  const started = Date.now();
  if (!deepseekApiKey) {
    return {
      ok: false,
      model: "deepseek",
      submodel: sub.label,
      submodelKey: sub.key,
      label,
      elapsedMs: 0,
      text: "DeepSeek API key not set yet. Add an OpenRouter key (all-in-one) or click the key icon next to DeepSeek.",
    };
  }
  const isExhaustive = String(runOpts?.depth || "").toLowerCase() === "exhaustive";
  const effTimeoutSec = isExhaustive
    ? 0
    : (Number(runOpts?.primaryZeroRespSec) > 0 ? Number(runOpts.primaryZeroRespSec) : timeoutSeconds);
  try {
    const res = await postJsonFlexible(
      "https://api.deepseek.com/chat/completions",
      {
        "Content-Type": "application/json",
        Authorization: `Bearer ${deepseekApiKey}`,
      },
      {
        model: sub.cliArg,
        messages: [{ role: "user", content: prompt }],
        thinking: { type: "enabled" },
        stream: false,
      },
      effTimeoutSec,
      runOpts?.abortSignal || null
    );
    const raw = await res.text();
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {}
    if (!res.ok) {
      if (openrouterApiKey && !runOpts?.deferOpenRouterFallback) {
        return runOpenRouter("deepseek", "DeepSeek", prompt, submodelChoice, timeoutSeconds, "", [], runOpts);
      }
      const msg = data?.error?.message || raw || `HTTP ${res.status}`;
      return {
        ok: false,
        model: "deepseek",
        submodel: sub.label,
        submodelKey: sub.key,
        label,
        elapsedMs: Date.now() - started,
        text: `${label} returned an error (${res.status}): ${msg}`,
      };
    }
    const content = data?.choices?.[0]?.message?.content?.trim() || "(No text returned)";
    return {
      ok: true,
      model: "deepseek",
      submodel: sub.label,
      submodelKey: sub.key,
      label,
      elapsedMs: Date.now() - started,
      text: content,
    };
  } catch (err) {
    if (openrouterApiKey && !runOpts?.deferOpenRouterFallback) {
      return runOpenRouter("deepseek", "DeepSeek", prompt, submodelChoice, timeoutSeconds, "", [], runOpts);
    }
    const isAbort = err && err.name === "AbortError";
    return {
      ok: false,
      model: "deepseek",
      submodel: sub.label,
      submodelKey: sub.key,
      label,
      bootedForTimeout: Boolean(isAbort && Number(effTimeoutSec) > 0),
      bootLimitSec: isAbort && Number(effTimeoutSec) > 0 ? Number(effTimeoutSec) : 0,
      elapsedMs: Date.now() - started,
      text: isAbort && Number(effTimeoutSec) > 0
        ? `${label} timed out after ${effTimeoutSec}s.`
        : `${label} connection error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function runGrok(prompt, submodelChoice, timeoutSeconds = 600, runOpts = {}) {
  const { grokApiKey, openrouterApiKey } = loadSettings();
  if (!grokApiKey && openrouterApiKey) {
    return runOpenRouter("grok", "Grok", prompt, submodelChoice, timeoutSeconds, "", [], runOpts);
  }
  const sub = resolveSubmodel("grok", submodelChoice);
  const label = `Grok · ${sub.label}`;
  const started = Date.now();
  if (!grokApiKey) {
    return {
      ok: false,
      model: "grok",
      submodel: sub.label,
      submodelKey: sub.key,
      label,
      elapsedMs: 0,
      text: "Grok API key not set yet. Add an OpenRouter key (all-in-one) or click the key icon next to Grok.",
    };
  }
  const isExhaustive = String(runOpts?.depth || "").toLowerCase() === "exhaustive";
  const effTimeoutSec = isExhaustive
    ? 0
    : (Number(runOpts?.primaryZeroRespSec) > 0 ? Number(runOpts.primaryZeroRespSec) : timeoutSeconds);
  try {
    const res = await postJsonFlexible(
      "https://api.x.ai/v1/chat/completions",
      {
        "Content-Type": "application/json",
        Authorization: `Bearer ${grokApiKey}`,
      },
      {
        model: sub.cliArg,
        messages: [{ role: "user", content: prompt }],
        stream: false,
      },
      effTimeoutSec,
      runOpts?.abortSignal || null
    );
    const raw = await res.text();
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {}
    if (!res.ok) {
      if (openrouterApiKey && !runOpts?.deferOpenRouterFallback) {
        return runOpenRouter("grok", "Grok", prompt, submodelChoice, timeoutSeconds, "", [], runOpts);
      }
      const msg = data?.error?.message || raw || `HTTP ${res.status}`;
      return {
        ok: false,
        model: "grok",
        submodel: sub.label,
        submodelKey: sub.key,
        label,
        elapsedMs: Date.now() - started,
        text: `${label} returned an error (${res.status}): ${msg}`,
      };
    }
    const content = data?.choices?.[0]?.message?.content?.trim() || "(No text returned)";
    return {
      ok: true,
      model: "grok",
      submodel: sub.label,
      submodelKey: sub.key,
      label,
      elapsedMs: Date.now() - started,
      text: content,
    };
  } catch (err) {
    if (openrouterApiKey && !runOpts?.deferOpenRouterFallback) {
      return runOpenRouter("grok", "Grok", prompt, submodelChoice, timeoutSeconds, "", [], runOpts);
    }
    const isAbort = err && err.name === "AbortError";
    return {
      ok: false,
      model: "grok",
      submodel: sub.label,
      submodelKey: sub.key,
      label,
      bootedForTimeout: Boolean(isAbort && Number(effTimeoutSec) > 0),
      bootLimitSec: isAbort && Number(effTimeoutSec) > 0 ? Number(effTimeoutSec) : 0,
      elapsedMs: Date.now() - started,
      text: isAbort && Number(effTimeoutSec) > 0
        ? `${label} timed out after ${effTimeoutSec}s.`
        : `${label} connection error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function runModel(modelKey, prompt, submodelChoice, timeoutSeconds = 600, authCtx = null, imageParts = [], customSpec = null, runOpts = {}) {
  const explicitKey = customSpec?.key || modelKey;
  const disSetA = runOpts?.disabledModels instanceof Set ? runOpts.disabledModels : null;
  const disSetB = authCtx?.disabledModels instanceof Set ? authCtx.disabledModels : null;
  if (
    submodelChoice === "disabled" ||
    (disSetA && (disSetA.has(modelKey) || disSetA.has(explicitKey))) ||
    (disSetB && (disSetB.has(modelKey) || disSetB.has(explicitKey)))
  ) {
    const disNames = {
      gemini: "Gemini",
      claude: "Claude",
      codex: "ChatGPT",
      mistral: "Mistral",
      deepseek: "DeepSeek",
      grok: "Grok",
      perplexity: "Perplexity",
      kimi: "Kimi",
      ergo: "Ergo",
    };
    const disLbl = customSpec?.label || customSpec?.modelId || disNames[modelKey] || modelKey;
    return {
      ok: false,
      disabledByUser: true,
      model: explicitKey,
      label: disLbl,
      elapsedMs: 0,
      text: `${disLbl} is turned off in the model selection menu.`,
    };
  }
  const apiKeyOverride = authCtx?.openrouterApiKeyOverride || "";
  if (customSpec && customSpec.modelId) {
    return runOpenRouterCustom(customSpec, prompt, timeoutSeconds, apiKeyOverride, imageParts, runOpts);
  }
  const settingsSnapshot = loadSettings();
  const orKeyConfigured = Boolean((apiKeyOverride || settingsSnapshot.openrouterApiKey || "").trim());
  const hasImages = Array.isArray(imageParts) && imageParts.length > 0;
  const isLocalHostPrimary = PRIMARY_MODEL_KEYS.has(modelKey) && !CLOUD_MODE && !authCtx?.useOpenRouterForPrimary && !apiKeyOverride;
  const useORPrimary = Boolean(authCtx?.useOpenRouterForPrimary || apiKeyOverride || (hasImages && settingsSnapshot.openrouterApiKey));
  const allowDirectDSG = authCtx ? Boolean(authCtx.allowDirectDeepSeekGrok) : true;
  const displayNames = {
    gemini: "Gemini",
    claude: "Claude",
    codex: "ChatGPT",
    mistral: "Mistral",
    deepseek: "DeepSeek",
    grok: "Grok",
    perplexity: "Perplexity",
    kimi: "Kimi",
    ergo: "Ergo",
  };
  const displayName = displayNames[modelKey] || modelKey;
  if (!displayNames[modelKey]) {
    return { ok: false, model: modelKey, text: `Unknown model: ${modelKey}` };
  }

  const isCliPrimary = (modelKey === "gemini" || modelKey === "claude" || modelKey === "codex") && !useORPrimary;
  const isDirectDS = modelKey === "deepseek" && allowDirectDSG && !apiKeyOverride && !hasImages && Boolean(settingsSnapshot.deepseekApiKey);
  const isDirectGrok = modelKey === "grok" && allowDirectDSG && !apiKeyOverride && !hasImages && Boolean(settingsSnapshot.grokApiKey);
  const viaOpenRouter = !isCliPrimary && !isDirectDS && !isDirectGrok;
  const hasOrSafetyNet = !viaOpenRouter && orKeyConfigured;

  const depthMode = String(runOpts?.depth || "auto").toLowerCase();
  const isAutoDepth = depthMode === "auto";
  const isExhaustive = depthMode === "exhaustive";
  const fullChain = getSubmodelFallbackChain(modelKey, submodelChoice, { viaOpenRouter });
  // In Auto mode, step down at most 1 submodel from the top (2 attempts total); if the second also fails, boot the model from the prompt. Brief and Exhaustive keep their full chains.
  const chain = isAutoDepth ? fullChain.slice(0, 2) : fullChain;
  const initialSub = chain[0] || resolveSubmodel(modelKey, submodelChoice);
  const onProgress = typeof runOpts?.onPartialProgress === "function" ? runOpts.onPartialProgress : null;
  const baseZeroRespSec = isExhaustive
    ? 0
    : (Number(runOpts?.primaryZeroRespSec) > 0
        ? Number(runOpts.primaryZeroRespSec)
        : (PRIMARY_MODEL_KEYS.has(modelKey)
            ? computeDynamicPrimaryZeroResponseSeconds(prompt, hasImages ? imageParts.length : 0, runOpts)
            : (Number(timeoutSeconds) > 0 ? Number(timeoutSeconds) : 0)));

  const isCancelledNow = () =>
    Boolean(runOpts?.abortSignal?.aborted || (typeof runOpts?.isCancelled === "function" && runOpts.isCancelled()));

  const cascadeStartedAt = Date.now();
  let lastRes = null;
  let anyTimedOut = false;
  let jumpStraightToOpenRouter = false;

  for (let idx = 0; idx < chain.length; idx++) {
    if (isCancelledNow()) break;
    const cand = chain[idx];
    const hasMoreInChain = idx < chain.length - 1;
    const hasFallbackNext = hasMoreInChain || hasOrSafetyNet;
    const attemptZeroSec = computeSubmodelAttemptZeroRespSeconds(baseZeroRespSec, idx, chain.length, runOpts);
    const attemptTimeoutSec = isExhaustive ? 0 : (attemptZeroSec > 0 ? attemptZeroSec : timeoutSeconds);
    const attemptOpts = {
      ...runOpts,
      primaryZeroRespSec: attemptZeroSec,
      hasFallbackNext,
      deferOpenRouterFallback: true,
    };

    let res;
    if (isCliPrimary) {
      res = await runModelOnce(modelKey, prompt, cand.key, attemptTimeoutSec, onProgress, attemptOpts);
      if (!res.ok && /E2BIG|Argument list too long|Could not launch .* ENOENT/i.test(res.text || "") && hasOrSafetyNet) {
        jumpStraightToOpenRouter = true;
        lastRes = res;
        break;
      }
    } else if (isDirectDS) {
      res = await runDeepSeek(prompt, cand.key, attemptTimeoutSec, attemptOpts);
    } else if (isDirectGrok) {
      res = await runGrok(prompt, cand.key, attemptTimeoutSec, attemptOpts);
    } else {
      res = await runOpenRouter(modelKey, displayName, prompt, cand.key, attemptTimeoutSec, apiKeyOverride, imageParts, attemptOpts);
    }

    if (res && res.ok) {
      const fellBack = idx > 0;
      const finalLabel = fellBack
        ? `${displayName} · ${cand.label} (fallback from ${initialSub.label})`
        : (res.label || `${displayName} · ${cand.label}`);
      return {
        ...res,
        submodel: cand.label,
        submodelKey: cand.key,
        initialSubmodel: initialSub.label,
        initialSubmodelKey: initialSub.key,
        fellBackFrom: fellBack ? initialSub.label : undefined,
        label: finalLabel,
        elapsedMs: Date.now() - cascadeStartedAt,
      };
    }

    lastRes = res;
    if (res?.bootedForTimeout) anyTimedOut = true;
    if (isCancelledNow() || isNonCascadableModelFailure(res)) break;

    if (hasMoreInChain) {
      const nextCand = chain[idx + 1];
      const reasonWord = res?.bootedForTimeout ? "unresponsive" : "unavailable";
      if (typeof runOpts?.onSubmodelFallback === "function") {
        try {
          runOpts.onSubmodelFallback({
            model: modelKey,
            displayName,
            fromSubmodel: cand.label,
            fromSubmodelKey: cand.key,
            toSubmodel: nextCand.label,
            toSubmodelKey: nextCand.key,
            toLabel: `${displayName} · ${nextCand.label}`,
            reason: reasonWord,
            attemptIndex: idx + 1,
            totalCandidates: chain.length,
          });
        } catch {}
      }
    }
  }

  // On Local Version, if a Primary Model tried OpenRouter first (e.g. for attached images) and OpenRouter failed (budget/credits/403), fall back to the local CLI subscription
  if (isLocalHostPrimary && !isCliPrimary && !isCancelledNow()) {
    const fullCliChain = getSubmodelFallbackChain(modelKey, initialSub.key, { viaOpenRouter: false });
    const cliChain = isAutoDepth ? fullCliChain.slice(0, 2) : fullCliChain;
    for (let cIdx = 0; cIdx < cliChain.length; cIdx++) {
      if (isCancelledNow()) break;
      const cliCand = cliChain[cIdx];
      const cliZeroSec = computeSubmodelAttemptZeroRespSeconds(baseZeroRespSec, cIdx, cliChain.length, runOpts);
      const cliTimeoutSec = isExhaustive ? 0 : (cliZeroSec > 0 ? cliZeroSec : timeoutSeconds);
      const cliRes = await runModelOnce(modelKey, prompt, cliCand.key, cliTimeoutSec, onProgress, {
        ...runOpts,
        primaryZeroRespSec: cliZeroSec,
        hasFallbackNext: cIdx < cliChain.length - 1,
      });
      if (cliRes && cliRes.ok) {
        const changedModel = cliCand.key !== initialSub.key;
        const finalLabel = changedModel
          ? `${displayName} · ${cliCand.label} (fallback from ${initialSub.label})`
          : `${displayName} · ${cliCand.label}`;
        return {
          ...cliRes,
          submodel: cliCand.label,
          submodelKey: cliCand.key,
          initialSubmodel: initialSub.label,
          initialSubmodelKey: initialSub.key,
          fellBackFrom: changedModel ? initialSub.label : undefined,
          label: finalLabel,
          elapsedMs: Date.now() - cascadeStartedAt,
        };
      }
      if (cliRes?.bootedForTimeout) anyTimedOut = true;
      lastRes = cliRes;
    }
  }

  // Cross-transport rescue on Local Version: only for direct DeepSeek/Grok or CLI E2BIG/ENOENT — never let an OpenRouter 402/403 block or overwrite a Local Primary CLI subscription
  const allowOrRescue = hasOrSafetyNet && (!isCliPrimary || jumpStraightToOpenRouter);
  if (allowOrRescue && !isCancelledNow() && !isNonCascadableModelFailure(lastRes)) {
    const preRescueRes = lastRes;
    const orChain = getSubmodelFallbackChain(modelKey, initialSub.key, { viaOpenRouter: true }).slice(0, isAutoDepth ? 2 : 3);
    for (let oIdx = 0; oIdx < orChain.length; oIdx++) {
      if (isCancelledNow()) break;
      const orCand = orChain[oIdx];
      if (typeof runOpts?.onSubmodelFallback === "function") {
        try {
          const prevLabel = oIdx === 0
            ? (jumpStraightToOpenRouter ? initialSub.label : (chain[chain.length - 1]?.label || initialSub.label))
            : orChain[oIdx - 1].label;
          runOpts.onSubmodelFallback({
            model: modelKey,
            displayName,
            fromSubmodel: prevLabel,
            toSubmodel: `${orCand.label} (OpenRouter)`,
            toSubmodelKey: orCand.key,
            toLabel: `${displayName} · ${orCand.label}`,
            reason: anyTimedOut ? "unresponsive" : "unavailable",
            attemptIndex: chain.length + oIdx,
            totalCandidates: chain.length + orChain.length,
          });
        } catch {}
      }
      const orZeroSec = computeSubmodelAttemptZeroRespSeconds(baseZeroRespSec, jumpStraightToOpenRouter ? oIdx : 2, Math.max(2, orChain.length), runOpts);
      const orTimeoutSec = isExhaustive ? 0 : (orZeroSec > 0 ? orZeroSec : timeoutSeconds);
      const orRes = await runOpenRouter(modelKey, displayName, prompt, orCand.key, orTimeoutSec, apiKeyOverride, imageParts, {
        ...runOpts,
        primaryZeroRespSec: orZeroSec,
        hasFallbackNext: oIdx < orChain.length - 1,
      });
      if (orRes && orRes.ok) {
        const changedModel = orCand.key !== initialSub.key;
        const finalLabel = changedModel
          ? `${displayName} · ${orCand.label} (fallback from ${initialSub.label})`
          : `${displayName} · ${orCand.label}`;
        return {
          ...orRes,
          submodel: orCand.label,
          submodelKey: orCand.key,
          initialSubmodel: initialSub.label,
          initialSubmodelKey: initialSub.key,
          fellBackFrom: changedModel ? initialSub.label : undefined,
          label: finalLabel,
          elapsedMs: Date.now() - cascadeStartedAt,
        };
      }
      if (isLocalHostPrimary && (orRes?.creditsExhausted || orRes?.openrouterLimit)) {
        lastRes = preRescueRes || orRes;
        break;
      }
      lastRes = orRes;
      if (orRes?.bootedForTimeout) anyTimedOut = true;
      if (isNonCascadableModelFailure(orRes)) break;
    }
  }

  const totalElapsedMs = Date.now() - cascadeStartedAt;
  const totalElapsedSec = Math.max(1, Math.round(totalElapsedMs / 1000));
  const chainLabels = chain.map((c) => c.label).join(" → ");
  if (anyTimedOut && PRIMARY_MODEL_KEYS.has(modelKey)) {
    return {
      ...(lastRes || {}),
      ok: false,
      model: modelKey,
      submodel: initialSub.label,
      submodelKey: initialSub.key,
      label: `${displayName} · ${initialSub.label}`,
      bootedForTimeout: true,
      bootLimitSec: totalElapsedSec,
      elapsedMs: totalElapsedMs,
      text: chain.length > 1
        ? `${displayName} produced zero response across ${chainLabels} (${formatDurationShort(totalElapsedSec)}) and was booted from this prompt.`
        : `${displayName} · ${initialSub.label} produced zero response for over ${formatDurationShort(totalElapsedSec)} and was booted from this prompt.`,
    };
  }
  return {
    ...(lastRes || { ok: false, model: modelKey }),
    submodel: lastRes?.submodel || initialSub.label,
    submodelKey: lastRes?.submodelKey || initialSub.key,
    label: lastRes?.label || `${displayName} · ${initialSub.label}`,
    elapsedMs: totalElapsedMs,
    text: chain.length > 1 && lastRes?.text && !isNonCascadableModelFailure(lastRes)
      ? `${lastRes.text} (tried ${chainLabels})`
      : (lastRes?.text || `${displayName} · ${initialSub.label} did not respond.`),
  };
}

function runModelOnce(modelKey, prompt, submodelChoice, timeoutSeconds = 600, onProgress = null, runOpts = {}) {
  const sub = resolveSubmodel(modelKey, submodelChoice);
  const map = {
    claude: {
      cmd: "claude",
      args: ["--model", sub.cliArg, "-p", prompt],
      label: `Claude · ${sub.label}`,
    },
    codex: {
      cmd: "codex",
      args: ["exec", "--skip-git-repo-check", "--ephemeral", "-m", sub.cliArg, "-"],
      useStdin: true,
      label: `ChatGPT · ${sub.label}`,
    },
    gemini: {
      cmd: "agy",
      args: ["--model", sub.cliArg, "-p", prompt],
      label: `Gemini · ${sub.label}`,
    },
  };
  const cfg = map[modelKey];
  if (!cfg) {
    return Promise.resolve({ ok: false, model: modelKey, text: `Unknown model: ${modelKey}` });
  }

  return new Promise((resolve) => {
    const started = Date.now();
    const cliWorkDir = fs.existsSync(UPLOADS_DIR) ? UPLOADS_DIR : os.tmpdir();
    const spec = resolveCliSpawnSpec(cfg.cmd, cfg.args, cfg.useStdin ? "" : String(prompt || ""));
    const useStdinFinal = Boolean(cfg.useStdin || spec.pipePromptViaStdin);
    const child = spawn(spec.file, spec.args, {
      cwd: cliWorkDir,
      env: CLI_ENV,
      shell: spec.shell,
      windowsHide: true,
      stdio: [useStdinFinal ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (useStdinFinal && child.stdin) {
      child.stdin.on("error", () => {});
      try {
        child.stdin.end(String(prompt || ""));
      } catch {}
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let lastStdoutAt = Date.now();
    let lastStderrAt = 0;
    const isExhaustiveCli = String(runOpts?.depth || "").toLowerCase() === "exhaustive";
    const zeroRespLimitSec = isExhaustiveCli
      ? 0
      : (Number(runOpts?.primaryZeroRespSec) > 0
          ? Number(runOpts.primaryZeroRespSec)
          : computeDynamicPrimaryZeroResponseSeconds(prompt, 0, runOpts));
    const limitLabel = zeroRespLimitSec > 0 ? formatDurationShort(zeroRespLimitSec) : "";
    let watchdogInterval = null;
    const abortSignal = runOpts?.abortSignal || null;

    const resolveTimeoutOrPartial = () => {
      const out = stdout.trim();
      if (out.length >= MIN_PARTIAL_RESPONSE_CHARS) {
        return {
          ok: true,
          partial: true,
          model: modelKey,
          submodel: sub.label,
          submodelKey: sub.key,
          label: cfg.label,
          elapsedMs: Date.now() - started,
          text: formatPartialPreservedText(out),
        };
      }
      return {
        ok: false,
        model: modelKey,
        submodel: sub.label,
        submodelKey: sub.key,
        label: cfg.label,
        bootedForTimeout: true,
        bootLimitSec: zeroRespLimitSec,
        elapsedMs: Date.now() - started,
        text: `${cfg.label} produced zero response for over ${limitLabel} and was booted from this prompt.`,
      };
    };

    const forceTerminate = () => {
      if (timedOut) return;
      timedOut = true;
      terminateCliProcess(child, false);
      setTimeout(() => {
        terminateCliProcess(child, true);
      }, 1500).unref();
      setTimeout(() => {
        finishOnce(resolveTimeoutOrPartial());
      }, 2200).unref();
    };

    const finishOnce = (payload) => {
      if (settled) return;
      settled = true;
      if (watchdogInterval) clearInterval(watchdogInterval);
      if (abortSignal && typeof abortSignal.removeEventListener === "function") {
        try { abortSignal.removeEventListener("abort", forceTerminate); } catch {}
      }
      resolve(payload);
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        forceTerminate();
      } else if (typeof abortSignal.addEventListener === "function") {
        abortSignal.addEventListener("abort", forceTerminate, { once: true });
      }
    }

    if (zeroRespLimitSec > 0) {
      watchdogInterval = setInterval(() => {
        const now = Date.now();
        const hasPartial = stdout.trim().length > 0;
        const silentStdoutMs = now - lastStdoutAt;
        const totalMs = now - started;
        if (!hasPartial) {
          // Ignore 1-line CLI startup banners in the first 10s; only extend up to 1.5x when stderr is actively ticking within the last 45s
          const stderrRecentlyActive = lastStderrAt > (started + 10000) && (now - lastStderrAt) < 45000;
          const effectiveCapMs = stderrRecentlyActive
            ? Math.round(zeroRespLimitSec * 1.5 * 1000)
            : zeroRespLimitSec * 1000;
          if (totalMs >= effectiveCapMs) {
            forceTerminate();
          }
        } else if (silentStdoutMs >= PRIMARY_MID_STREAM_STALL_SECONDS * 1000) {
          forceTerminate();
        }
      }, 1000);
      watchdogInterval.unref?.();
    }

    child.stdout.on("data", (d) => {
      const chunk = d.toString();
      if (chunk) {
        lastStdoutAt = Date.now();
        stdout += chunk;
        if (typeof onProgress === "function") {
          try { onProgress(stdout, true); } catch {}
        }
      }
    });
    child.stderr.on("data", (d) => {
      const chunk = d.toString();
      if (chunk) {
        stderr += chunk;
        if (chunk.trim()) {
          lastStderrAt = Date.now();
          if (typeof onProgress === "function") {
            try { onProgress(stdout, stdout.trim().length > 0); } catch {}
          }
        }
      }
    });

    child.on("error", (err) => {
      finishOnce({
        ok: false,
        model: modelKey,
        submodel: sub.label,
        submodelKey: sub.key,
        label: cfg.label,
        elapsedMs: Date.now() - started,
        text: `Could not launch ${cfg.label} (${cfg.cmd}): ${err.message}`,
      });
    });

    child.on("close", (code) => {
      const out = stdout.trim();
      const err = stderr.trim();
      if (timedOut) {
        finishOnce(resolveTimeoutOrPartial());
        return;
      }
      if (code === 0) {
        finishOnce({
          ok: true,
          model: modelKey,
          submodel: sub.label,
          submodelKey: sub.key,
          label: cfg.label,
          elapsedMs: Date.now() - started,
          text: out || err || "(No text returned)",
        });
      } else if (out.length >= MIN_PARTIAL_RESPONSE_CHARS) {
        // Process exited non-zero after already producing substantive partial output — preserve what it wrote
        finishOnce({
          ok: true,
          partial: true,
          model: modelKey,
          submodel: sub.label,
          submodelKey: sub.key,
          label: cfg.label,
          elapsedMs: Date.now() - started,
          text: formatPartialPreservedText(out),
        });
      } else {
        finishOnce({
          ok: false,
          model: modelKey,
          submodel: sub.label,
          submodelKey: sub.key,
          label: cfg.label,
          elapsedMs: Date.now() - started,
          text: `${cfg.label} returned an error (exit ${code}):\n${err || out || "Unknown error"}`,
        });
      }
    });
  });
}

function getUploadsDirForUser(user) {
  if (isGuestLike(user) && user.id) {
    const safeId = String(user.id).replace(/[^a-zA-Z0-9_-]/g, "");
    const dir = path.join(UPLOADS_DIR, `guest_${safeId}`);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return { dir, relPrefix: `uploads/guest_${safeId}` };
  }
  return { dir: UPLOADS_DIR, relPrefix: "uploads" };
}

function listWorkspaceFiles(user = null) {
  const files = [];
  if (isGuestLike(user)) {
    const { dir, relPrefix } = getUploadsDirForUser(user);
    if (!fs.existsSync(dir)) return [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.isDirectory()) continue;
      const stat = fs.statSync(path.join(dir, entry.name));
      files.push({ name: `${relPrefix}/${entry.name}`, size: stat.size, modified: stat.mtime.toISOString() });
    }
    files.sort((a, b) => b.modified.localeCompare(a.modified));
    return files;
  }
  if (CLOUD_MODE) {
    if (!fs.existsSync(UPLOADS_DIR)) return [];
    for (const entry of fs.readdirSync(UPLOADS_DIR, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.isDirectory()) continue;
      const stat = fs.statSync(path.join(UPLOADS_DIR, entry.name));
      files.push({ name: `uploads/${entry.name}`, size: stat.size, modified: stat.mtime.toISOString() });
    }
    files.sort((a, b) => b.modified.localeCompare(a.modified));
    return files;
  }
  const ignore = new Set([
    ".git",
    ".claude",
    "generated",
    ".agents",
    ".gitignore",
    ".DS_Store",
    "app",
    "mcp-bridge.mjs",
    "CLAUDE.md",
    "AGENTS.md",
    "HANDOFF.md",
    "USER_GUIDE.txt",
    "DEPLOY_GUIDE.txt",
    "Dockerfile",
    "package.json",
    "render.yaml",
    "Model Collab Icon.png",
    "Model Collab.app",
    "Start Model Collab.command",
    "Start with Gemini.command",
    "Open Model Collab App.command",
    "Open Model Collab App.bat",
    "Start Model Collab.bat",
    "README.md",
    "LICENSE",
  ]);
  const walk = (dir, prefix = "") => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ignore.has(entry.name) && !prefix) continue;
      if (entry.name.startsWith(".")) continue;
      if (prefix === "uploads" && entry.isDirectory() && entry.name.startsWith("guest_")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else {
        const stat = fs.statSync(full);
        files.push({ name: rel, size: stat.size, modified: stat.mtime.toISOString() });
      }
    }
  };
  walk(ROOT_DIR);
  files.sort((a, b) => b.modified.localeCompare(a.modified));
  return files;
}

const MAX_ATTACHED_FILE_CHARS = 750000;

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function extractZipEntries(buf, matcher) {
  const entries = {};
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return entries;
  const cdCount = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < cdCount && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    if (!matcher(name)) continue;
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);
    try {
      if (method === 0) entries[name] = slice.toString("utf8");
      else if (method === 8) entries[name] = zlib.inflateRawSync(slice).toString("utf8");
    } catch {}
  }
  return entries;
}

function extractOfficeText(buf, ext) {
  if (ext === ".docx") {
    const entries = extractZipEntries(buf, (n) => n === "word/document.xml" || /^word\/(header|footer)\d+\.xml$/i.test(n));
    const xml = entries["word/document.xml"] || Object.values(entries).join("\n");
    if (!xml) return "";
    return decodeXmlEntities(
      xml
        .replace(/<w:tab\b[^>]*\/>/g, "\t")
        .replace(/<w:(br|cr)\b[^>]*\/>/g, "\n")
        .replace(/<\/w:p>/g, "\n\n")
        .replace(/<\/w:tr>/g, "\n")
        .replace(/<\/w:tc>/g, "\t")
        .replace(/<[^>]+>/g, "")
    ).replace(/\n{3,}/g, "\n\n").trim();
  }
  if (ext === ".pptx") {
    const entries = extractZipEntries(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n));
    const keys = Object.keys(entries).sort((a, b) => {
      const na = parseInt((a.match(/\d+/) || ["0"])[0], 10);
      const nb = parseInt((b.match(/\d+/) || ["0"])[0], 10);
      return na - nb;
    });
    return keys.map((k, idx) => {
      const txt = decodeXmlEntities(entries[k].replace(/<\/a:p>/g, "\n").replace(/<[^>]+>/g, "")).replace(/\n{3,}/g, "\n\n").trim();
      return txt ? `Slide ${idx + 1}:\n${txt}` : "";
    }).filter(Boolean).join("\n\n");
  }
  if (ext === ".xlsx") {
    const entries = extractZipEntries(buf, (n) => n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/i.test(n));
    const shared = [];
    if (entries["xl/sharedStrings.xml"]) {
      const siMatches = entries["xl/sharedStrings.xml"].match(/<si[\s\S]*?<\/si>/g) || [];
      for (const si of siMatches) {
        shared.push(decodeXmlEntities(si.replace(/<[^>]+>/g, "")).trim());
      }
    }
    const sheets = Object.keys(entries).filter((k) => k.startsWith("xl/worksheets/")).sort();
    return sheets.map((k, idx) => {
      const rows = (entries[k].match(/<row[\s\S]*?<\/row>/g) || []).slice(0, 5000).map((row) => {
        const cells = (row.match(/<c\b[\s\S]*?<\/c>/g) || []).map((c) => {
          const isShared = /\bt="s"/.test(c);
          const vMatch = c.match(/<v>([\s\S]*?)<\/v>/);
          const tMatch = c.match(/<t[^>]*>([\s\S]*?)<\/t>/);
          if (tMatch) return decodeXmlEntities(tMatch[1]);
          if (!vMatch) return "";
          if (isShared) return shared[parseInt(vMatch[1], 10)] || "";
          return decodeXmlEntities(vMatch[1]);
        });
        return cells.join(" | ");
      }).filter((r) => r.replace(/[|\s]/g, "").length > 0);
      return rows.length ? `Sheet ${idx + 1}:\n${rows.join("\n")}` : "";
    }).filter(Boolean).join("\n\n");
  }
  if (ext === ".odt") {
    const entries = extractZipEntries(buf, (n) => n === "content.xml");
    if (!entries["content.xml"]) return "";
    return decodeXmlEntities(entries["content.xml"].replace(/<\/text:p>/g, "\n\n").replace(/<[^>]+>/g, "")).replace(/\n{3,}/g, "\n\n").trim();
  }
  return "";
}

function extractRtfText(raw) {
  return String(raw || "")
    .replace(/\\par[d]?\b/g, "\n")
    .replace(/\\tab\b/g, "\t")
    .replace(/\\'([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\[a-zA-Z]+-?\d* ?/g, "")
    .replace(/[{}]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodePdfLiteralString(s) {
  return s
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\([()\\])/g, "$1")
    .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

function decodePdfHexUnicodeTarget(hexStr) {
  const clean = String(hexStr || "").replace(/[^0-9a-fA-F]/g, "");
  if (!clean) return "";
  if (clean.length % 4 === 0) {
    let u16 = "";
    for (let i = 0; i < clean.length; i += 4) {
      u16 += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    }
    return u16.replace(/\u0000/g, "");
  }
  const bytes = Buffer.from(clean.length % 2 === 1 ? "0" + clean : clean, "hex");
  return bytes.toString("latin1").replace(/\u0000/g, "");
}

function parseToUnicodeCMap(cmapText, targetMap) {
  const map = targetMap || new Map();
  const codeWidths = new Set();
  const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let bm;
  while ((bm = bfCharRe.exec(cmapText)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pm;
    while ((pm = pairRe.exec(bm[1])) !== null) {
      const srcHex = pm[1].toUpperCase();
      codeWidths.add(srcHex.length);
      const dst = decodePdfHexUnicodeTarget(pm[2]);
      if (dst) map.set(srcHex, dst);
    }
  }
  const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  let rm;
  while ((rm = bfRangeRe.exec(cmapText)) !== null) {
    const rangeTokensRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([\s\S]*?)\])/g;
    let tm;
    while ((tm = rangeTokensRe.exec(rm[1])) !== null) {
      const startHex = tm[1].toUpperCase();
      const endHex = tm[2].toUpperCase();
      const hexLen = startHex.length;
      codeWidths.add(hexLen);
      const startCode = parseInt(startHex, 16);
      const endCode = parseInt(endHex, 16);
      if (!Number.isFinite(startCode) || !Number.isFinite(endCode) || endCode < startCode || (endCode - startCode) > 4096) continue;
      if (tm[3] !== undefined) {
        const baseTarget = decodePdfHexUnicodeTarget(tm[3]);
        const baseCp = baseTarget ? baseTarget.codePointAt(0) : NaN;
        if (Number.isFinite(baseCp)) {
          for (let c = startCode; c <= endCode; c++) {
            const key = c.toString(16).toUpperCase().padStart(hexLen, "0");
            map.set(key, String.fromCodePoint(baseCp + (c - startCode)));
          }
        }
      } else if (tm[4] !== undefined) {
        const arrHexes = [...tm[4].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => x[1]);
        for (let i = 0; i < arrHexes.length && (startCode + i) <= endCode; i++) {
          const key = (startCode + i).toString(16).toUpperCase().padStart(hexLen, "0");
          const dst = decodePdfHexUnicodeTarget(arrHexes[i]);
          if (dst) map.set(key, dst);
        }
      }
    }
  }
  return { map, widths: [...codeWidths].sort((a, b) => b - a) };
}

function decodePdfHexWithCMap(hexRaw, cmapInfo) {
  const clean = String(hexRaw || "").replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  if (!clean) return "";
  if (clean.startsWith("FEFF") && clean.length >= 8 && clean.length % 4 === 0) {
    return decodePdfHexUnicodeTarget(clean.slice(4));
  }
  const map = cmapInfo && cmapInfo.map;
  const widths = (cmapInfo && cmapInfo.widths && cmapInfo.widths.length) ? cmapInfo.widths : [4, 2];
  if (map && map.size > 0) {
    const prefW = widths.find((w) => clean.length % w === 0) || widths[0] || 4;
    let out = "";
    let mappedCount = 0;
    let totalSteps = 0;
    for (let i = 0; i < clean.length; i += prefW) {
      const code = clean.slice(i, i + prefW);
      totalSteps++;
      if (map.has(code)) {
        out += map.get(code);
        mappedCount++;
      } else if (prefW === 4 && code.startsWith("00")) {
        const short2 = code.slice(2);
        if (map.has(short2)) {
          out += map.get(short2);
          mappedCount++;
        } else {
          const ch = parseInt(short2, 16);
          if (ch >= 32 && ch <= 126) out += String.fromCharCode(ch);
        }
      } else if (prefW === 2) {
        const ch = parseInt(code, 16);
        if (ch >= 32 && ch <= 255) out += String.fromCharCode(ch);
      }
    }
    if (mappedCount > 0 || (totalSteps > 0 && out.length > 0)) return out;
  }
  if (clean.length % 4 === 0) {
    let zeroHigh = 0;
    const units = clean.length / 4;
    for (let i = 0; i < clean.length; i += 4) {
      if (clean.slice(i, i + 2) === "00") zeroHigh++;
    }
    if (zeroHigh >= units * 0.7) {
      let s = "";
      for (let i = 0; i < clean.length; i += 4) {
        const cp = parseInt(clean.slice(i, i + 4), 16);
        if (cp >= 9) s += String.fromCharCode(cp);
      }
      return s;
    }
  }
  const rawBytes = Buffer.from(clean.length % 2 === 1 ? "0" + clean : clean, "hex");
  return rawBytes.toString("latin1").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
}

function extractPdfText(buf, filePath = "") {
  let tempPdfPath = "";
  const effectivePath = (() => {
    if (filePath && fs.existsSync(filePath)) return filePath;
    if (Buffer.isBuffer(buf) && buf.length > 0) {
      try {
        tempPdfPath = path.join(os.tmpdir(), `mcs_pdf_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.pdf`);
        fs.writeFileSync(tempPdfPath, buf);
        return tempPdfPath;
      } catch {}
    }
    return "";
  })();

  try {
    // 1. Fast Poppler pdftotext if installed (macOS Homebrew or Linux poppler-utils)
    if (effectivePath) {
      try {
        const r = spawnSync("pdftotext", ["-layout", effectivePath, "-"], {
          env: CLI_ENV,
          timeout: 15000,
          maxBuffer: 25 * 1024 * 1024,
        });
        if (r.status === 0 && r.stdout && r.stdout.length > 0) {
          const txt = r.stdout.toString("utf8").trim();
          if (txt.length > 20) return txt;
        }
      } catch {}
    }

    // 2. macOS built-in Apple Quartz PDFKit (extracts selectable Unicode text from Pages, Word, InDesign, and KDP interior PDFs natively)
    if (process.platform === "darwin" && effectivePath && fs.existsSync("/usr/bin/osascript")) {
      try {
        const jxaScript = [
          'ObjC.import("Foundation");',
          'ObjC.import("Quartz");',
          'var p = $.NSProcessInfo.processInfo.environment.objectForKey("MCS_PDF_PATH").js;',
          'var u = $.NSURL.fileURLWithPath(p);',
          'var d = $.PDFDocument.alloc.initWithURL(u);',
          'if (!d || d.isNil()) { ""; } else {',
          '  var n = d.pageCount;',
          '  var pages = [];',
          '  for (var i = 0; i < n; i++) {',
          '    var pg = d.pageAtIndex(i);',
          '    if (pg && !pg.isNil()) {',
          '      var s = pg.string;',
          '      if (s && !s.isNil()) pages.push(s.js);',
          '    }',
          '  }',
          '  pages.join("\n\n");',
          '}',
        ].join(" ");
        const r = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", jxaScript], {
          env: { ...process.env, MCS_PDF_PATH: effectivePath },
          timeout: 25000,
          maxBuffer: 25 * 1024 * 1024,
        });
        if (r.status === 0 && r.stdout && r.stdout.length > 0) {
          const txt = r.stdout.toString("utf8").trim();
          if (txt.length > 20) return txt;
        }
      } catch {}
    }

    // 3. Cross-platform pure-Node.js PDF parser supporting ToUnicode CMaps, CIDFont <HEX> glyph arrays, and literal (...) strings (for Cloud Version on Linux)
    const raw = buf.toString("latin1");
    const allDecodedStreams = [];
    const objStreamRe = /(\d+)\s+\d+\s+obj[\s\S]*?stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let om;
    while ((om = objStreamRe.exec(raw)) !== null) {
      const objNum = Number(om[1]);
      const rawStream = Buffer.from(om[2], "latin1");
      let decoded = "";
      try {
        decoded = zlib.inflateSync(rawStream).toString("latin1");
      } catch {
        try {
          decoded = zlib.inflateRawSync(rawStream).toString("latin1");
        } catch {
          decoded = om[2];
        }
      }
      allDecodedStreams.push({ objNum, decoded });
    }

    const cmapByObj = new Map();
    const mergedGlobalMap = new Map();
    const mergedWidths = new Set();
    for (const { objNum, decoded } of allDecodedStreams) {
      if (decoded.includes("beginbfchar") || decoded.includes("beginbfrange")) {
        const parsedCmap = parseToUnicodeCMap(decoded);
        if (parsedCmap.map.size > 0) {
          cmapByObj.set(objNum, parsedCmap);
          for (const [k, v] of parsedCmap.map.entries()) mergedGlobalMap.set(k, v);
          for (const w of parsedCmap.widths) mergedWidths.add(w);
        }
      }
    }
    const fontObjToCmap = new Map();
    const objDictRe = /(\d+)\s+\d+\s+obj([\s\S]*?)endobj/g;
    let dm;
    const objDicts = new Map();
    while ((dm = objDictRe.exec(raw)) !== null) {
      const oNum = Number(dm[1]);
      const body = dm[2];
      const streamPos = body.indexOf("stream");
      const dictPart = streamPos !== -1 ? body.slice(0, streamPos) : body;
      objDicts.set(oNum, dictPart);
      const tuMatch = dictPart.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R/);
      if (tuMatch) {
        const cmapObjNum = Number(tuMatch[1]);
        if (cmapByObj.has(cmapObjNum)) {
          fontObjToCmap.set(oNum, cmapByObj.get(cmapObjNum));
        }
      }
    }
    const fontNameToCmap = new Map();
    for (const [, dictPart] of objDicts.entries()) {
      const fontRefRe = /\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+\d+\s+R/g;
      let fm;
      while ((fm = fontRefRe.exec(dictPart)) !== null) {
        const fName = fm[1];
        const refNum = Number(fm[2]);
        if (fontObjToCmap.has(refNum)) {
          fontNameToCmap.set(fName, fontObjToCmap.get(refNum));
        }
      }
    }
    const globalCmapInfo = { map: mergedGlobalMap, widths: [...mergedWidths].sort((a, b) => b - a) };

    const extractFromOps = (ops) => {
      let activeFont = "";
      const lines = [];
      let curLine = [];
      const flushLine = () => {
        if (!curLine.length) return;
        const joined = curLine.join("").replace(/[ \t]+/g, " ").trim();
        if (joined) lines.push(joined);
        curLine = [];
      };
      const decodeToken = (lit, hex) => {
        if (lit !== undefined) return decodePdfLiteralString(lit);
        if (hex !== undefined) {
          const cmap = (activeFont && fontNameToCmap.get(activeFont)) || globalCmapInfo;
          return decodePdfHexWithCMap(hex, cmap);
        }
        return "";
      };

      const opRe = /\/([A-Za-z0-9_.+-]+)\s+-?\d+(?:\.\d+)?\s+Tf|\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|')|<([0-9a-fA-F\s]+)>\s*(?:Tj|')|\[([\s\S]*?)\]\s*TJ|(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+T[dD]|T\*|BT|ET/g;
      let tm;
      while ((tm = opRe.exec(ops)) !== null) {
        const full = tm[0];
        if (tm[1] !== undefined) {
          activeFont = tm[1];
        } else if (tm[2] !== undefined) {
          if (full.endsWith("'")) flushLine();
          curLine.push(decodeToken(tm[2], undefined));
        } else if (tm[3] !== undefined) {
          if (full.endsWith("'")) flushLine();
          curLine.push(decodeToken(undefined, tm[3]));
        } else if (tm[4] !== undefined) {
          const inner = [];
          const strRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9a-fA-F\s]+)>|(-?\d+(?:\.\d+)?)/g;
          let sm;
          while ((sm = strRe.exec(tm[4])) !== null) {
            if (sm[1] !== undefined) inner.push(decodeToken(sm[1], undefined));
            else if (sm[2] !== undefined) inner.push(decodeToken(undefined, sm[2]));
            else if (sm[3] !== undefined && Number(sm[3]) < -140) inner.push(" ");
          }
          if (inner.length) curLine.push(inner.join(""));
        } else if (tm[6] !== undefined) {
          const dy = Number(tm[6]);
          const dx = Number(tm[5]);
          if (Math.abs(dy) > 1.5) flushLine();
          else if (dx > 4 && curLine.length && !curLine[curLine.length - 1].endsWith(" ")) curLine.push(" ");
        } else if (full === "T*" || full === "ET") {
          flushLine();
        }
      }
      flushLine();
      return lines.join("\n");
    };

    const chunks = [];
    for (const { decoded } of allDecodedStreams) {
      if (decoded.includes("beginbfchar") || decoded.includes("beginbfrange")) continue;
      if (decoded.includes("Tj") || decoded.includes("TJ") || decoded.includes("BT")) {
        const t = extractFromOps(decoded);
        if (t) chunks.push(t);
      }
    }
    return chunks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  } finally {
    if (tempPdfPath) {
      try { fs.unlinkSync(tempPdfPath); } catch {}
    }
  }
}

function inspectSingleAttachment(buf, filename, filePath = "") {
  const ext = path.extname(String(filename || "")).toLowerCase();
  const imageMimes = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
  if (imageMimes[ext]) {
    if (buf.length > 4 * 1024 * 1024) {
      return { kind: "image_too_large", text: "", imagePart: null, note: `Image is ${(buf.length / (1024 * 1024)).toFixed(1)} MB (max 4 MB per image for AI vision).` };
    }
    const b64 = buf.toString("base64");
    return {
      kind: "image",
      text: "",
      imagePart: { type: "image_url", image_url: { url: `data:${imageMimes[ext]};base64,${b64}` } },
      note: "Image ready for AI vision",
    };
  }
  if (ext === ".docx" || ext === ".xlsx" || ext === ".pptx" || ext === ".odt") {
    const full = extractOfficeText(buf, ext);
    if (!full) return { kind: "binary", text: "", imagePart: null, note: "Could not extract readable text from this Office file." };
    const truncated = full.length > MAX_ATTACHED_FILE_CHARS;
    const text = full.slice(0, MAX_ATTACHED_FILE_CHARS);
    const words = text.split(/\s+/).filter(Boolean).length;
    return { kind: "office", text, totalChars: full.length, chars: text.length, words, truncated, imagePart: null };
  }
  if (ext === ".pdf") {
    const full = extractPdfText(buf, filePath);
    if (!full) return { kind: "pdf_empty", text: "", imagePart: null, note: "This PDF appears to be a scanned image with no selectable text. Try exporting a screenshot or text copy." };
    const truncated = full.length > MAX_ATTACHED_FILE_CHARS;
    const text = full.slice(0, MAX_ATTACHED_FILE_CHARS);
    const words = text.split(/\s+/).filter(Boolean).length;
    return { kind: "pdf", text, totalChars: full.length, chars: text.length, words, truncated, imagePart: null };
  }
  if (ext === ".rtf") {
    const full = extractRtfText(buf.toString("utf8"));
    const truncated = full.length > MAX_ATTACHED_FILE_CHARS;
    const text = full.slice(0, MAX_ATTACHED_FILE_CHARS);
    const words = text.split(/\s+/).filter(Boolean).length;
    return { kind: "text", text, totalChars: full.length, chars: text.length, words, truncated, imagePart: null };
  }
  const sample = buf.subarray(0, 1024);
  const isBinary = sample.includes(0);
  if (isBinary) {
    return { kind: "binary", text: "", imagePart: null, note: "Unsupported binary file format (try PDF, Word .docx, Excel .xlsx, text, or PNG/JPG image)." };
  }
  const full = buf.toString("utf8");
  const truncated = full.length > MAX_ATTACHED_FILE_CHARS;
  const text = full.slice(0, MAX_ATTACHED_FILE_CHARS);
  const words = text.split(/\s+/).filter(Boolean).length;
  return { kind: "text", text, totalChars: full.length, chars: text.length, words, truncated, imagePart: null };
}

function extractAttachmentPayload(relPaths, user = null) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) return { textContext: "", imageParts: [], totalBytes: 0 };
  const parts = [];
  const imageParts = [];
  let totalBytes = 0;
  const guestScope = isGuestLike(user) ? getUploadsDirForUser(user) : null;
  for (const rel of relPaths.slice(0, 6)) {
    let safe;
    if (guestScope) {
      const base = path.basename(String(rel || ""));
      safe = path.resolve(guestScope.dir, base);
      if (!safe.startsWith(guestScope.dir) || !fs.existsSync(safe)) continue;
    } else if (CLOUD_MODE) {
      const base = path.basename(String(rel || ""));
      safe = path.resolve(UPLOADS_DIR, base);
      if (!safe.startsWith(UPLOADS_DIR) || !fs.existsSync(safe)) continue;
    } else {
      safe = path.resolve(ROOT_DIR, rel);
      if (!safe.startsWith(ROOT_DIR) || !fs.existsSync(safe)) continue;
    }
    try {
      const buf = fs.readFileSync(safe);
      totalBytes += buf.length;
      const parsed = inspectSingleAttachment(buf, rel, safe);
      if (parsed.imagePart) {
        imageParts.push(parsed.imagePart);
        parts.push(`[Attached image: ${path.basename(rel)} — provided directly to vision-capable models]`);
      } else if (parsed.text) {
        const truncNote = parsed.truncated
          ? `\n[Note: File was truncated at ${parsed.chars.toLocaleString()} of ${parsed.totalChars.toLocaleString()} characters]`
          : "";
        parts.push(`--- FILE: ${path.basename(rel)} ---\n${parsed.text}${truncNote}\n--- END FILE ---`);
      } else {
        parts.push(`[Attached file: ${path.basename(rel)} — ${parsed.note || "could not be read as text"}]`);
      }
    } catch {}
  }
  return { textContext: parts.join("\n\n"), imageParts, totalBytes };
}

function readAttachedText(relPaths, user = null) {
  return extractAttachmentPayload(relPaths, user).textContext;
}

function pruneOldUploads(targetDir, maxDirBytes = 40 * 1024 * 1024, keepNewest = 25) {
  try {
    if (!fs.existsSync(targetDir)) return;
    const entries = fs.readdirSync(targetDir, { withFileTypes: true })
      .filter((e) => !e.isDirectory() && !e.name.startsWith("."))
      .map((e) => {
        const full = path.join(targetDir, e.name);
        const st = fs.statSync(full);
        return { full, size: st.size, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    let total = entries.reduce((sum, x) => sum + x.size, 0);
    for (let i = entries.length - 1; i >= keepNewest && total > maxDirBytes; i--) {
      try {
        fs.unlinkSync(entries[i].full);
        total -= entries[i].size;
      } catch {}
    }
  } catch {}
}

function formatHistory(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const maxMsgs = 12;
  const trimmed = messages.length > maxMsgs;
  const recent = messages.slice(-maxMsgs);
  const lines = recent.map((m) => {
    const who = m.role === "user" ? "User" : `Assistant (${m.directorLabel || "Team"})`;
    return `${who}: ${(m.text || "").slice(0, 3500)}`;
  });
  const prefix = trimmed
    ? `Previous conversation context (showing the ${maxMsgs} most recent messages of ${messages.length}):\n`
    : "Previous conversation context:\n";
  return `${prefix}${lines.join("\n\n")}\n\n`;
}

const MEDIA_USER_AGENT = "ModelCollabStudio/4.2";

function cleanMediaQuery(prompt) {
  let s = String(prompt || "").trim();
  s = s
    .replace(/^(please\s+)?(can you\s+|could you\s+|would you\s+)?(show me|display|find me|find|fetch|pull up|look up|give me|play me|play|let me hear|let me see|what does|what do)\s+/i, "")
    .replace(/^(some|an?|the)\s+(pictures?|photos?|photographs?|images?|illustrations?|diagrams?|videos?|clips?|films?|movies?|recordings?|audio|sounds?|songs?|tracks?|music|files?|documents?|pdfs?|spreadsheets?|datasets?|scores?|sheet music)\s+(of|for|about|showing)?\s*/i, "")
    .replace(/\s+(look like|looks like|sound like|sounds like)\??$/i, "")
    .replace(/[?!.]+$/g, "")
    .trim();
  return (s || String(prompt || "").trim()).slice(0, 110);
}

function detectMediaRequest(prompt) {
  const raw = String(prompt || "").trim();
  if (!raw || raw.length > 420) {
    return { needed: false, query: "", wantImages: false, wantVideos: false, wantAudio: false, wantFiles: false };
  }
  const wantImages = /\b(image|images|photo|photos|photograph|photographs|picture|pictures|pic|pics|diagram|diagrams|illustration|illustrations|portrait|portraits|painting|paintings|map|maps|artwork|look like|looks like)\b/i.test(raw);
  const wantVideos = /\b(video|videos|clip|clips|footage|film|films|movie|movies|watch|animation|animations)\b/i.test(raw);
  const wantAudio = /\b(audio|sound|sounds|sound like|sounds like|recording|recordings|listen|hear|mp3|ogg|wav|podcast|music|song|songs|symphony|aria|speech|voice)\b/i.test(raw);
  const wantFiles = /\b(file|files|document|documents|pdf|pdfs|spreadsheet|csv|dataset|datasets|sheet music|score|scores|manuscript|manuscripts|archive|book|books|epub|download)\b/i.test(raw);
  const showVerb = /^(please\s+)?(can you\s+|could you\s+|would you\s+)?(show me|display|find me|pull up|let me see|let me hear|play me)\b/i.test(raw);
  const needed = Boolean(wantImages || wantVideos || wantAudio || wantFiles || showVerb);
  if (!needed) {
    return { needed: false, query: "", wantImages: false, wantVideos: false, wantAudio: false, wantFiles: false };
  }
  const anySpecific = wantImages || wantVideos || wantAudio || wantFiles;
  return {
    needed: true,
    query: cleanMediaQuery(raw),
    wantImages: wantImages || !anySpecific,
    wantVideos,
    wantAudio,
    wantFiles,
  };
}

async function fetchJsonTimeout(urlStr, timeoutMs = 8000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(urlStr, {
      headers: { "User-Agent": MEDIA_USER_AGENT, Accept: "application/json" },
      signal: ac.signal,
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function stripHtmlSimple(str) {
  return String(str || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

async function fetchWebImages(query, limit = 6) {
  const q = String(query || "").trim();
  if (!q) return [];
  const results = [];
  const seen = new Set();

  const addItem = (item) => {
    if (!item || !item.url || seen.has(item.url) || results.length >= limit) return;
    if (/\.(svg|tif|tiff|pdf|djvu|ogg|ogv|webm|mp3|wav)$/i.test(item.url)) return;
    seen.add(item.url);
    results.push(item);
  };

  const wpUrl = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrlimit=6&prop=pageimages|info&inprop=url&pithumbsize=900&piprop=thumbnail|original&format=json&origin=*`;
  const cmUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(q + " filetype:bitmap")}&gsrlimit=${Math.max(limit * 2, 10)}&prop=imageinfo&iiprop=url|extmetadata|mime&iiurlwidth=900&format=json&origin=*`;

  const [wpData, cmData] = await Promise.all([fetchJsonTimeout(wpUrl), fetchJsonTimeout(cmUrl)]);

  if (wpData?.query?.pages) {
    const pages = Object.values(wpData.query.pages).sort((a, b) => (a.index || 99) - (b.index || 99));
    for (const p of pages) {
      const thumb = p.thumbnail?.source || "";
      const full = p.original?.source || thumb;
      if (!full) continue;
      addItem({
        url: full,
        thumbUrl: thumb || full,
        title: String(p.title || q),
        description: "",
        sourceUrl: p.fullurl || `https://en.wikipedia.org/wiki/${encodeURIComponent(String(p.title || "").replace(/ /g, "_"))}`,
        credit: "Wikipedia",
      });
    }
  }

  if (cmData?.query?.pages) {
    const pages = Object.values(cmData.query.pages).sort((a, b) => (a.index || 99) - (b.index || 99));
    for (const p of pages) {
      const info = Array.isArray(p.imageinfo) ? p.imageinfo[0] : null;
      if (!info || !info.url) continue;
      const mime = String(info.mime || "");
      if (!mime.startsWith("image/") || mime.includes("svg") || mime.includes("tiff")) continue;
      const meta = info.extmetadata || {};
      const title = String(p.title || "").replace(/^File:/i, "").replace(/\.[^.]+$/, "").replace(/_/g, " ").trim() || q;
      const desc = stripHtmlSimple(meta.ImageDescription?.value || "").slice(0, 180);
      const artist = stripHtmlSimple(meta.Artist?.value || "").slice(0, 80);
      addItem({
        url: info.url,
        thumbUrl: info.thumburl || info.url,
        title,
        description: desc,
        sourceUrl: info.descriptionurl || info.url,
        credit: artist ? `${artist} · Wikimedia Commons` : "Wikimedia Commons",
      });
    }
  }

  return results;
}

async function fetchWebVideos(query, limit = 4) {
  const q = String(query || "").trim();
  if (!q) return [];
  const results = [];
  const seen = new Set();

  const cmUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(q + " filetype:video")}&gsrlimit=${Math.max(limit * 2, 8)}&prop=imageinfo&iiprop=url|mime|extmetadata&iiurlwidth=640&format=json&origin=*`;
  const iaUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(`(${q}) AND mediatype:movies`)}&fl[]=identifier&fl[]=title&fl[]=description&fl[]=creator&rows=${limit}&page=1&output=json`;

  const [cmData, iaData] = await Promise.all([fetchJsonTimeout(cmUrl), fetchJsonTimeout(iaUrl)]);

  if (cmData?.query?.pages) {
    const pages = Object.values(cmData.query.pages).sort((a, b) => (a.index || 99) - (b.index || 99));
    for (const p of pages) {
      if (results.length >= limit) break;
      const info = Array.isArray(p.imageinfo) ? p.imageinfo[0] : null;
      if (!info || !info.url || seen.has(info.url)) continue;
      const mime = String(info.mime || "video/webm");
      if (!mime.startsWith("video/") && !/\.(webm|mp4|ogv)$/i.test(info.url)) continue;
      seen.add(info.url);
      const meta = info.extmetadata || {};
      const title = String(p.title || "").replace(/^File:/i, "").replace(/\.[^.]+$/, "").replace(/_/g, " ").trim() || q;
      results.push({
        videoUrl: info.url,
        mimeType: mime.startsWith("video/") ? mime : "video/webm",
        thumbUrl: info.thumburl || "",
        title,
        channel: stripHtmlSimple(meta.Artist?.value || "").slice(0, 80) || "Wikimedia Commons",
        description: stripHtmlSimple(meta.ImageDescription?.value || "").slice(0, 180),
        url: info.descriptionurl || info.url,
        credit: "Wikimedia Commons",
      });
    }
  }

  const docs = iaData?.response?.docs;
  if (Array.isArray(docs)) {
    for (const d of docs) {
      if (results.length >= limit) break;
      const id = String(d.identifier || "").trim();
      if (!id) continue;
      const pageUrl = `https://archive.org/details/${encodeURIComponent(id)}`;
      if (seen.has(pageUrl)) continue;
      seen.add(pageUrl);
      const rawDesc = Array.isArray(d.description) ? d.description[0] : d.description;
      const rawCreator = Array.isArray(d.creator) ? d.creator[0] : d.creator;
      results.push({
        embedUrl: `https://archive.org/embed/${encodeURIComponent(id)}`,
        thumbUrl: `https://archive.org/services/img/${encodeURIComponent(id)}`,
        title: String(d.title || id).slice(0, 140),
        channel: String(rawCreator || "Internet Archive").slice(0, 80),
        description: stripHtmlSimple(rawDesc || "").slice(0, 180),
        url: pageUrl,
        credit: "Internet Archive",
      });
    }
  }

  return results;
}

async function fetchWebAudio(query, limit = 4) {
  const q = String(query || "").trim();
  if (!q) return [];
  const results = [];
  const seen = new Set();

  const cmUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(q + " filetype:audio")}&gsrlimit=${Math.max(limit * 2, 8)}&prop=imageinfo&iiprop=url|mime|extmetadata&format=json&origin=*`;
  const cmData = await fetchJsonTimeout(cmUrl);

  if (cmData?.query?.pages) {
    const pages = Object.values(cmData.query.pages).sort((a, b) => (a.index || 99) - (b.index || 99));
    for (const p of pages) {
      if (results.length >= limit) break;
      const info = Array.isArray(p.imageinfo) ? p.imageinfo[0] : null;
      if (!info || !info.url || seen.has(info.url)) continue;
      const mime = String(info.mime || "");
      if (!mime.startsWith("audio/") && !/\.(ogg|oga|mp3|wav|flac|opus)$/i.test(info.url)) continue;
      seen.add(info.url);
      const meta = info.extmetadata || {};
      const title = String(p.title || "").replace(/^File:/i, "").replace(/\.[^.]+$/, "").replace(/_/g, " ").trim() || q;
      const artist = stripHtmlSimple(meta.Artist?.value || "").slice(0, 80);
      results.push({
        url: info.url,
        mimeType: mime.startsWith("audio/") ? mime : "audio/ogg",
        title,
        description: stripHtmlSimple(meta.ImageDescription?.value || "").slice(0, 180),
        sourceUrl: info.descriptionurl || info.url,
        credit: artist ? `${artist} · Wikimedia Commons` : "Wikimedia Commons",
      });
    }
  }

  return results;
}

async function fetchWebFiles(query, limit = 4) {
  const q = String(query || "").trim();
  if (!q) return [];
  const results = [];
  const seen = new Set();

  const cmUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(q + " filetype:office")}&gsrlimit=${Math.max(limit * 2, 8)}&prop=imageinfo&iiprop=url|mime|extmetadata&format=json&origin=*`;
  const iaUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(`(${q}) AND mediatype:texts`)}&fl[]=identifier&fl[]=title&fl[]=description&fl[]=creator&rows=${limit}&page=1&output=json`;

  const [cmData, iaData] = await Promise.all([fetchJsonTimeout(cmUrl), fetchJsonTimeout(iaUrl)]);

  if (cmData?.query?.pages) {
    const pages = Object.values(cmData.query.pages).sort((a, b) => (a.index || 99) - (b.index || 99));
    for (const p of pages) {
      if (results.length >= limit) break;
      const info = Array.isArray(p.imageinfo) ? p.imageinfo[0] : null;
      if (!info || !info.url || seen.has(info.url)) continue;
      seen.add(info.url);
      const extMatch = info.url.match(/\.([a-z0-9]{2,5})(?:$|\?)/i);
      const fileType = extMatch ? extMatch[1].toUpperCase() : "FILE";
      const meta = info.extmetadata || {};
      const title = String(p.title || "").replace(/^File:/i, "").replace(/_/g, " ").trim() || q;
      results.push({
        url: info.url,
        title,
        fileType,
        description: stripHtmlSimple(meta.ImageDescription?.value || "").slice(0, 180),
        sourceUrl: info.descriptionurl || info.url,
        credit: "Wikimedia Commons",
      });
    }
  }

  const docs = iaData?.response?.docs;
  if (Array.isArray(docs)) {
    for (const d of docs) {
      if (results.length >= limit) break;
      const id = String(d.identifier || "").trim();
      if (!id) continue;
      const pageUrl = `https://archive.org/details/${encodeURIComponent(id)}`;
      if (seen.has(pageUrl)) continue;
      seen.add(pageUrl);
      const rawDesc = Array.isArray(d.description) ? d.description[0] : d.description;
      const rawCreator = Array.isArray(d.creator) ? d.creator[0] : d.creator;
      results.push({
        url: pageUrl,
        title: String(d.title || id).slice(0, 140),
        fileType: "ARCHIVE",
        description: stripHtmlSimple(rawDesc || "").slice(0, 180),
        sourceUrl: pageUrl,
        credit: String(rawCreator || "Internet Archive").slice(0, 80),
      });
    }
  }

  return results;
}

async function fetchMediaForPrompt(prompt) {
  const req = detectMediaRequest(prompt);
  if (!req.needed || !req.query) return null;
  const [images, videos, audio, files] = await Promise.all([
    req.wantImages ? fetchWebImages(req.query, 4).catch(() => []) : Promise.resolve([]),
    req.wantVideos ? fetchWebVideos(req.query, 3).catch(() => []) : Promise.resolve([]),
    req.wantAudio ? fetchWebAudio(req.query, 3).catch(() => []) : Promise.resolve([]),
    req.wantFiles ? fetchWebFiles(req.query, 3).catch(() => []) : Promise.resolve([]),
  ]);
  if (!images.length && !videos.length && !audio.length && !files.length) return null;
  return { query: req.query, images, videos, audio, files };
}

function extractMediaTags(text, modelLabel = "") {
  const picks = [];
  const re = /\[MEDIA_PICK:\s*(image|video|audio|file)\s*\|\s*([^|\]]+?)(?:\s*\|\s*([^\]]+))?\]/gi;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    const type = String(m[1] || "image").toLowerCase();
    const query = String(m[2] || "").trim().slice(0, 120);
    const note = String(m[3] || "").trim().slice(0, 220);
    if (query) picks.push({ type, query, note, chosenBy: modelLabel });
    if (picks.length >= 3) break;
  }
  return picks;
}

function stripMediaTags(text) {
  return String(text || "")
    .replace(/^\s*\[MEDIA_PICK:[^\]]+\]\s*$/gim, "")
    .replace(/\[MEDIA_PICK:[^\]]+\]/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function mediaCurationHint(mediaReq, isDirector = false) {
  if (!mediaReq || !mediaReq.needed) return "";
  const kinds = [];
  if (mediaReq.wantImages) kinds.push("image");
  if (mediaReq.wantVideos) kinds.push("video");
  if (mediaReq.wantAudio) kinds.push("audio");
  if (mediaReq.wantFiles) kinds.push("file");
  const kindStr = kinds.length ? kinds.join(", ") : "image";
  if (isDirector) {
    return `\n\nThe user asked to see ${kindStr} examples. Feel free to add one [MEDIA_PICK: type | search phrase | brief caption] line at the end for your own pick, and organize and describe each model's chosen item clearly.`;
  }
  return `\n\nThe user asked to see ${kindStr} examples. At the end of your reply, include one line for your own distinct pick:\n[MEDIA_PICK: type | search phrase | brief caption]\n(where type is image, video, audio, or file).`;
}

async function resolveModelMediaPicks(picks, fallbackQuery = "") {
  const bundle = { query: fallbackQuery, images: [], videos: [], audio: [], files: [] };
  if (!Array.isArray(picks) || !picks.length) return bundle;
  const usedUrls = new Set();

  const resolvedList = await Promise.all(
    picks.slice(0, 8).map(async (pick) => {
      const q = pick.query || fallbackQuery;
      if (!q) return null;
      if (pick.type === "video") {
        const items = await fetchWebVideos(q, 3).catch(() => []);
        return { pick, items };
      }
      if (pick.type === "audio") {
        const items = await fetchWebAudio(q, 3).catch(() => []);
        return { pick, items };
      }
      if (pick.type === "file") {
        const items = await fetchWebFiles(q, 3).catch(() => []);
        return { pick, items };
      }
      const items = await fetchWebImages(q, 4).catch(() => []);
      return { pick, items };
    })
  );

  for (const entry of resolvedList) {
    if (!entry || !entry.items || !entry.items.length) continue;
    const { pick, items } = entry;
    const chosen = items.find((it) => {
      const key = it.url || it.videoUrl || it.embedUrl || "";
      return key && !usedUrls.has(key);
    }) || items[0];
    const key = chosen.url || chosen.videoUrl || chosen.embedUrl || "";
    if (!key || usedUrls.has(key)) continue;
    usedUrls.add(key);
    const tagged = {
      ...chosen,
      note: pick.note || chosen.description || "",
      chosenBy: pick.chosenBy || "",
    };
    if (pick.type === "video") bundle.videos.push(tagged);
    else if (pick.type === "audio") bundle.audio.push(tagged);
    else if (pick.type === "file") bundle.files.push(tagged);
    else bundle.images.push(tagged);
  }

  return bundle;
}

function mergeMediaBundles(primary, fallback) {
  const out = {
    query: (primary && primary.query) || (fallback && fallback.query) || "",
    images: [],
    videos: [],
    audio: [],
    files: [],
  };
  const seen = new Set();
  const pushList = (target, list, cap) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (target.length >= cap) break;
      const k = item?.url || item?.videoUrl || item?.embedUrl || "";
      if (!k || seen.has(k)) continue;
      seen.add(k);
      target.push(item);
    }
  };
  pushList(out.images, primary?.images, 6);
  pushList(out.videos, primary?.videos, 4);
  pushList(out.audio, primary?.audio, 4);
  pushList(out.files, primary?.files, 4);
  if (out.images.length < 2) pushList(out.images, fallback?.images, 4);
  if (out.videos.length < 1) pushList(out.videos, fallback?.videos, 3);
  if (out.audio.length < 1) pushList(out.audio, fallback?.audio, 3);
  if (out.files.length < 1) pushList(out.files, fallback?.files, 3);
  const total = out.images.length + out.videos.length + out.audio.length + out.files.length;
  return total > 0 ? out : null;
}

function formatCuratedMediaForDirector(bundle) {
  if (!bundle) return "";
  const lines = [];
  const addLines = (kind, arr) => {
    for (const it of arr || []) {
      const who = it.chosenBy ? ` (${it.chosenBy})` : "";
      const note = it.note ? ` — ${it.note}` : "";
      lines.push(`- [${kind}] ${it.title || "Untitled"}${who}${note}`);
    }
  };
  addLines("image", bundle.images);
  addLines("video", bundle.videos);
  addLines("audio", bundle.audio);
  addLines("file", bundle.files);
  if (!lines.length) return "";
  return `\n\nMedia items chosen by the team (displayed below your answer; please sort them out and describe each one):\n${lines.join("\n")}`;
}

const LINEUP_MEDIA_PREFIXES = [
  "google/",
  "openai/",
  "x-ai/",
  "amazon/",
  "mistralai/",
  "deepseek/",
  "anthropic/",
  "moonshotai/",
  "perplexity/",
];

const FALLBACK_IMAGE_MODELS = [
  { id: "google/gemini-3.1-flash-image-preview", label: "Gemini Image" },
  { id: "google/gemini-2.5-flash-image", label: "Gemini Flash Image" },
  { id: "openai/gpt-image-1", label: "OpenAI Image" },
  { id: "x-ai/grok-2-image-1212", label: "Grok Image" },
];

const FALLBACK_VIDEO_MODELS = [
  { id: "google/gemini-omni-1.2-flash", label: "Gemini Video" },
  { id: "google/veo-3.1", label: "Google Veo" },
  { id: "openai/sora-2", label: "OpenAI Sora" },
];

const FALLBACK_AUDIO_MODELS = [
  { id: "openai/gpt-audio-mini", label: "OpenAI Audio" },
  { id: "openai/gpt-4o-audio-preview", label: "OpenAI Audio Studio" },
];

let cachedImageModels = { ts: 0, models: [] };
let cachedVideoModels = { ts: 0, models: [] };
let cachedAudioModels = { ts: 0, models: [] };

function cleanAutoMediaQuery(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return "";
  return text
    .replace(/\b(please|can you|could you|would you|tell me|explain|describe|write|help me|what is|what are|who is|who was|how do|how does|why is|why are|give me|show me)\b/gi, " ")
    .replace(/[^a-zA-Z0-9\s'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90) || text.slice(0, 90);
}

function buildAutoMediaVisualPrompt(prompt, variantIndex = 0) {
  const topic = String(prompt || "").trim().slice(0, 260);
  const angles = [
    "Create a high-craft editorial still illustration visually inspired by this topic",
    "Create an atmospheric cinematic photograph visually interpreting this topic from a fresh perspective",
    "Create an artistic studio-lit visual composition capturing the mood and subject of this topic",
    "Create a detailed fine-art visual scene evoking the setting and ideas of this topic",
  ];
  const lead = angles[Math.abs(Number(variantIndex || 0)) % angles.length];
  return `${lead}: ${topic}. No watermarks or overlaid text.`;
}

const MEDIA_META_STOPWORDS = new Set([
  "gemini", "claude", "chatgpt", "codex", "mistral", "deepseek", "grok", "perplexity", "kimi", "ergo", "amazon ergo",
  "openrouter", "model collab", "model collab studio", "primary ai", "primary models", "secondary models",
  "core synthesis", "consensus", "where each primary ai stands", "part i", "part ii", "part iii", "part iv",
  "introduction", "conclusion", "overview", "summary", "sources", "director", "fable", "astra", "carbon", "neon", "sonar",
]);

function extractAnswerExcerptForMedia(answerText, maxChars = 5400) {
  let s = String(answerText || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[MEDIA_PICK:[^\]]+\]/gi, " ")
    .replace(/\*\*Sources:\*\*[\s\S]*$/i, " ")
    .replace(/\s+\n/g, "\n")
    .trim();
  if (!s) return "";
  if (s.length <= maxChars) return s;
  const headLen = Math.floor(maxChars * 0.52);
  const tailStart = Math.min(s.length - (maxChars - headLen), Math.floor(s.length * 0.42));
  return `${s.slice(0, headLen)}\n\n[...]\n\n${s.slice(Math.max(headLen, tailStart), Math.max(headLen, tailStart) + (maxChars - headLen))}`;
}

function buildFallbackAnswerMediaPlan(userPrompt, answerText = "", roundOffset = 0, avoidTitles = []) {
  const rawAns = String(answerText || "").trim();
  const avoidLower = new Set((Array.isArray(avoidTitles) ? avoidTitles : []).map((t) => String(t || "").toLowerCase()));
  const titleMatch = rawAns.match(/^\s*#\s+([^\n#]+)/m);
  const essayHeading = titleMatch ? titleMatch[1].replace(/[*_`"“”]/g, "").trim() : "";
  const subHeadings = [...rawAns.matchAll(/^\s*#{2,3}\s+(?:\d+\.\s*)?([^\n#]+)/gm)]
    .map((m) => m[1].replace(/[*_`]/g, "").trim())
    .filter((h) => h.length >= 5 && h.length <= 90 && !MEDIA_META_STOPWORDS.has(h.toLowerCase()) && !/^(part\s+[ivx0-9]+|where each|core synthesis|consensus|secondary)/i.test(h));

  const plainAns = rawAns
    .replace(/^\s*#{1,4}\s+.*$/gm, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`>#]/g, " ");

  const entityCounts = new Map();
  const entityRe = /\b([A-Z][a-zA-Z'’-]{2,}(?:\s+(?:of|the|in|on|at|de|von|van|du|la|le|and|&)\s+[A-Z][a-zA-Z'’-]{2,}|\s+[A-Z][a-zA-Z'’-]{2,}){0,3})\b/g;
  const commonSentenceStarts = new Set(["The", "This", "That", "These", "Those", "When", "Where", "While", "What", "Why", "How", "First", "Second", "Third", "Finally", "However", "Moreover", "Furthermore", "Instead", "Rather", "Although", "Because", "Unlike", "Within", "Between", "Through", "Across", "Beyond", "Here", "There", "Both", "Each", "Every", "Many", "Most", "Some", "Such"]);
  let em;
  while ((em = entityRe.exec(plainAns)) !== null) {
    const cand = em[1].trim();
    if (commonSentenceStarts.has(cand)) continue;
    const low = cand.toLowerCase();
    if (low.length < 4 || MEDIA_META_STOPWORDS.has(low)) continue;
    if (/^(gemini|claude|chatgpt|mistral|deepseek|grok|perplexity|kimi|ergo)\b/i.test(cand)) continue;
    entityCounts.set(cand, (entityCounts.get(cand) || 0) + (cand.includes(" ") ? 2 : 1));
  }
  const topEntities = [...entityCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name)
    .slice(0, 8);

  const sentences = plainAns
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 48 && s.length <= 240 && !/\b(primary ai|primary models|secondary model|consensus|gemini|claude|chatgpt)\b/i.test(s));

  const pickSentence = (idx) => sentences.length ? sentences[(idx + Math.max(0, roundOffset) * 2) % sentences.length] : "";
  const mainAnchor = essayHeading || subHeadings[0] || topEntities.slice(0, 2).join(" — ") || cleanAutoMediaQuery(userPrompt) || String(userPrompt || "").slice(0, 90);
  const detailA = pickSentence(1) || subHeadings[1] || topEntities[1] || mainAnchor;
  const detailB = pickSentence(Math.max(2, Math.floor(sentences.length / 2))) || subHeadings[2] || topEntities[2] || mainAnchor;
  const entitiesTag = topEntities.slice(0, 4).join(", ");

  const mkTitle = (prefix, fallback) => {
    const base = String(prefix || fallback || mainAnchor).replace(/\s+/g, " ").trim().slice(0, 82);
    return avoidLower.has(base.toLowerCase()) ? `${base.slice(0, 68)} (Detail ${roundOffset + 1})` : base;
  };

  const images = [
    {
      title: mkTitle(essayHeading || topEntities[0], mainAnchor),
      prompt: `Create a richly specific, concrete editorial photograph or fine-art illustration capturing the central scene, setting, or dramatic thesis of: ${mainAnchor}${entitiesTag ? ` (featuring concrete physical details associated with ${entitiesTag})` : ""}. Avoid generic open books, desks, or abstract icons; depict tangible physical objects, architecture, atmosphere, and period/contextual detail. No overlaid text or watermarks.`,
    },
    {
      title: mkTitle(subHeadings[0] || topEntities[1] || detailA.slice(0, 64), mainAnchor),
      prompt: `Create a surprising, close-observed visual composition focused on a specific concrete detail, object, or telling moment evoked by this passage: "${detailA}". Focus on tactile physical reality, unexpected framing, and vivid lighting rather than generic clichés. No overlaid text or watermarks.`,
    },
    {
      title: mkTitle(subHeadings[1] || topEntities[2] || detailB.slice(0, 64), mainAnchor),
      prompt: `Create an atmospheric, oblique-angle fine-art visual scene inspired by this specific thread: "${detailB}". Emphasize concrete setting, period/material texture, and an unexpected visual perspective. No overlaid text or watermarks.`,
    },
  ];
  const rot = Math.abs(Number(roundOffset || 0)) % images.length;
  const rotatedImages = [...images.slice(rot), ...images.slice(0, rot)];
  const webQ1 = (topEntities.slice(0, 2).join(" ") || cleanAutoMediaQuery(essayHeading) || cleanAutoMediaQuery(userPrompt)).slice(0, 90);
  const webQ2 = (topEntities.slice(1, 3).join(" ") || cleanAutoMediaQuery(subHeadings[0] || "") || webQ1).slice(0, 90);
  return {
    images: rotatedImages,
    video: {
      title: mkTitle(topEntities[0] ? `${topEntities[0]} — atmospheric study` : essayHeading, mainAnchor),
      prompt: `Create a concrete cinematic motion shot with subtle natural movement and camera drift evoking the physical setting and central atmosphere of: ${detailA || mainAnchor}. Depict real tangible scenery, light, weather, or period objects in motion—never generic books or floating text. No watermarks or overlaid text.`,
    },
    audio: {
      title: mkTitle(topEntities[0] || essayHeading, mainAnchor),
      prompt: `Perform a specific 10-second acoustic, period-instrument, or atmospheric soundscape vignette capturing the mood, era, and setting of: ${mainAnchor}${detailA ? ` — ${detailA.slice(0, 120)}` : ""}.`,
    },
    webQueries: [webQ1, webQ2].filter(Boolean),
    costUsd: 0,
  };
}

async function planAnswerDrivenMedia({ userPrompt, answerText = "", fileContextSnippet = "", apiKey = "", roundOffset = 0, avoidTitles = [] }) {
  const fallback = buildFallbackAnswerMediaPlan(userPrompt, answerText || fileContextSnippet, roundOffset, avoidTitles);
  const excerpt = extractAnswerExcerptForMedia(answerText || fileContextSnippet, 5400);
  if (!apiKey || excerpt.length < 60) return fallback;

  const avoidBlock = Array.isArray(avoidTitles) && avoidTitles.length
    ? `\nALREADY USED MEDIA ANGLES (do NOT repeat these; pick different specific details/scenes from the answer):\n- ${avoidTitles.slice(0, 10).join("\n- ")}\n`
    : "";

  const directorPrompt = `You are a sharp, imaginative Art, Film & Sound Director illustrating an essay in Model Collab Studio.
Read the ANSWER (your primary source — ~85% weight) and the USER PROMPT (~15% context), then design concrete, surprising, specific media briefs.

CRITICAL RULES:
1. GENERATE FROM THE ANSWER, NOT VAGUE PROMPT GENERALITIES: The user prompt may simply say "Read this book" or ask an abstract question. Base your scenes on the ACTUAL concrete contents, named places, characters, historical episodes, objects, architecture, landscapes, rituals, mechanisms, or vivid metaphors inside the ANSWER.
2. BAN DUMB GENERIC CLICHÉS: Never depict generic "a book on a table", "an open book", "someone reading or writing at a desk", "library shelves", "glowing brains", or generic stock tropes. Step INSIDE the world, argument, or historical/literary setting of the answer.
3. MAIN THRUST + SURPRISING LITTLE DETAILS:
   - images[0] (THE CORE THRUST): Dramatize the central thesis, defining dramatic scene, or core tension of the answer through tangible physical specifics (exact setting, period texture, lighting, composition).
   - images[1] (SURPRISING MICRO-DETAIL): Zoom in on an unexpected, intriguing little detail, specific physical artifact, side anecdote, or telling sensory contrast mentioned in the answer.
   - images[2] (UNEXPECTED OBLIQUE ANGLE): Capture an evocative oblique perspective, secondary setting, natural/architectural detail, or concrete visual metaphor rooted in the answer.
   - video: A concrete cinematic motion shot (real physical movement + subtle camera motion) depicting a specific scene, place, or phenomenon from the answer.
   - audio: A specific 10-second musical motif (name exact instruments/style/tempo) or atmospheric soundscape evocative of the exact era, place, and mood of the answer.
   - webQueries: 2 concise (2-5 word) archival/Wikimedia search queries naming real historical people, specific places, buildings, artworks, or artifacts discussed in the answer.
4. Give every item a crisp 4-10 word editorial "title" naming the concrete subject (never start a title with "Create..." or "An image of..."). End visual prompts with "No overlaid text or watermarks."
${roundOffset > 0 ? `5. VARIATION ROUND ${roundOffset + 1}: Dig deeper into fresh, overlooked concrete details in the answer.` : ""}${avoidBlock}
USER PROMPT:
${String(userPrompt || "").trim().slice(0, 500)}

ANSWER:
${excerpt}

Return ONLY valid JSON matching this exact shape (no markdown fences, no commentary):
{"images":[{"title":"...","prompt":"..."},{"title":"...","prompt":"..."},{"title":"...","prompt":"..."}],"video":{"title":"...","prompt":"..."},"audio":{"title":"...","prompt":"..."},"webQueries":["...","..."]}`;

  const plannerModels = ["google/gemini-2.5-flash", "openai/gpt-4o-mini"];
  let totalCost = 0;
  for (const modelId of plannerModels) {
    try {
      const resp = await fetch(`${OR_API_BASE}/chat/completions`, {
        method: "POST",
        headers: openrouterHeaders(apiKey),
        body: JSON.stringify({
          model: modelId,
          temperature: 0.85,
          max_tokens: 950,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: directorPrompt }],
          usage: { include: true },
        }),
        signal: AbortSignal.timeout(11000),
      });
      if (!resp.ok) continue;
      const data = await resp.json().catch(() => null);
      totalCost += Number(data?.usage?.cost || 0);
      let raw = String(data?.choices?.[0]?.message?.content || "").trim();
      if (!raw) continue;
      raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      const firstBrace = raw.indexOf("{");
      const lastBrace = raw.lastIndexOf("}");
      if (firstBrace >= 0 && lastBrace > firstBrace) raw = raw.slice(firstBrace, lastBrace + 1);
      const parsed = JSON.parse(raw);
      const cleanBrief = (obj, fb) => {
        const p = String(obj?.prompt || "").trim();
        const t = String(obj?.title || "").trim();
        if (p.length < 24) return fb;
        const safePrompt = /no overlaid text|no watermarks/i.test(p) ? p : `${p.replace(/\.?$/, ".")} No overlaid text or watermarks.`;
        return { title: (t || fb.title || p.slice(0, 72)).slice(0, 100), prompt: safePrompt.slice(0, 700) };
      };
      const imgs = Array.isArray(parsed?.images) ? parsed.images : [];
      const finalImages = [
        cleanBrief(imgs[0], fallback.images[0]),
        cleanBrief(imgs[1], fallback.images[1]),
        cleanBrief(imgs[2], fallback.images[2]),
      ];
      const finalVideo = cleanBrief(parsed?.video, fallback.video);
      const audP = String(parsed?.audio?.prompt || "").trim();
      const audT = String(parsed?.audio?.title || "").trim();
      const finalAudio = audP.length >= 16
        ? { title: (audT || fallback.audio.title).slice(0, 90), prompt: audP.slice(0, 420) }
        : fallback.audio;
      const wq = Array.isArray(parsed?.webQueries)
        ? parsed.webQueries.map((q) => String(q || "").trim().slice(0, 90)).filter((q) => q.length >= 3)
        : [];
      return {
        images: finalImages,
        video: finalVideo,
        audio: finalAudio,
        webQueries: wq.length ? wq.slice(0, 3) : fallback.webQueries,
        costUsd: totalCost,
      };
    } catch {}
  }
  return { ...fallback, costUsd: totalCost };
}

function detectImageGenRequest(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return false;
  if (
    /\b(video|videos|film|films|movie|movies|clip|clips|animation|footage)\b/i.test(text) &&
    !/\b(image|images|picture|pictures|photo|photos|painting|drawing|illustration|portrait|artwork|poster|logo|sketch|wallpaper)\b/i.test(text)
  ) {
    return false;
  }
  const genVerb = /\b(generate|create|make|draw|paint|render|illustrate|design|sketch|produce|craft|imagine|visualize|depict|invent|conjure|synthesize|photoshop)\b/i;
  const imgNoun = /\b(image|images|picture|pictures|pic|pics|photo|photos|photograph|photographs|painting|drawing|illustration|portrait|artwork|art|poster|logo|icon|sketch|wallpaper|scene|cartoon|comic|diagram|cover|avatar|graphic|render|visual)\b/i;
  if (genVerb.test(text) && imgNoun.test(text)) return true;
  if (/^\s*(draw|paint|sketch|illustrate|render)\s+(me\s+)?(a|an|the|some)?\s*\S+/i.test(text)) return true;
  if (/\b(picture|image|photo|painting|drawing|portrait|illustration)\s+of\b/i.test(text) && /\b(make|create|generate|draw|paint|render|give me|show me)\b/i.test(text)) return true;
  return false;
}

function detectVideoGenRequest(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return { needed: false, explicitGen: false, warranted: false, query: "" };
  const vidNoun = /\b(video|videos|film|films|movie|movies|clip|clips|footage|animation|reel|short film)\b/i;
  const genVerb = /\b(generate|create|make|animate|render|produce|film|shoot|craft|synthesize)\b/i;
  const explicitGen = genVerb.test(text) && vidNoun.test(text);
  const directVidReq =
    vidNoun.test(text) &&
    (/\b(show|watch|play|find|get|give|see|look at|display|pull up|of|about)\b/i.test(text) || /^\s*(a\s+)?(short\s+)?(video|film|clip|movie|footage|animation)\b/i.test(text));
  const warranted =
    !explicitGen &&
    !directVidReq &&
    /\b(meowing|barking|roaring|singing|dancing|erupting|launching|rocket launch|playing the|concert|symphony|choreography|timelapse|time-lapse|slow motion|how .* moves|how .* works|demonstration|gameplay|highlights)\b/i.test(text);
  const cleanQuery = text
    .replace(/\b(please|can you|could you|would you|show me|give me|find me|play me|generate|create|make|render|animate|produce|a|an|the|some|short|video|videos|film|films|movie|movies|clip|clips|footage|animation|of|about|me)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || text.slice(0, 120);
  return {
    needed: explicitGen || directVidReq,
    explicitGen,
    warranted: explicitGen || directVidReq || warranted,
    query: cleanQuery,
  };
}

function friendlyGenModelLabel(modelId, rawName) {
  const id = String(modelId || "");
  if (rawName && typeof rawName === "string" && rawName.trim().length > 2) {
    return rawName.trim().slice(0, 48);
  }
  const parts = id.split("/");
  const slug = parts[1] || id;
  return slug.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 48);
}

function pruneGeneratedDir(maxBytes = 150 * 1024 * 1024) {
  try {
    if (!fs.existsSync(GENERATED_DIR)) return;
    const entries = fs.readdirSync(GENERATED_DIR, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const full = path.join(GENERATED_DIR, e.name);
        const st = fs.statSync(full);
        return { full, size: st.size, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = entries.reduce((s, e) => s + e.size, 0);
    for (const item of entries) {
      if (total <= maxBytes) break;
      try {
        fs.unlinkSync(item.full);
        total -= item.size;
      } catch {}
    }
  } catch {}
}

const OR_API_BASE = "https://openrouter.ai/api/v1";

function openrouterHeaders(apiKey) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    "HTTP-Referer": process.env.PUBLIC_URL || `http://localhost:${PORT}`,
    "X-Title": "Model Collab Studio",
  };
}

async function saveGeneratedMediaAsset(rawUrlOrDataUri, extHint = "png", useOrKey = "") {
  if (!rawUrlOrDataUri || typeof rawUrlOrDataUri !== "string") return null;
  let buf = null;
  let ext = String(extHint || "png").toLowerCase().replace(/[^a-z0-9]/g, "") || "png";
  if (rawUrlOrDataUri.startsWith("data:")) {
    const m = rawUrlOrDataUri.match(/^data:([^;]+);base64,(.+)$/s);
    if (!m) return null;
    const mime = m[1].toLowerCase();
    if (mime.includes("jpeg") || mime.includes("jpg")) ext = "jpg";
    else if (mime.includes("webp")) ext = "webp";
    else if (mime.includes("png")) ext = "png";
    else if (mime.includes("mp4")) ext = "mp4";
    else if (mime.includes("webm")) ext = "webm";
    else if (mime.includes("mpeg") || mime.includes("mp3")) ext = "mp3";
    else if (mime.includes("wav")) ext = "wav";
    else if (mime.includes("ogg")) ext = "ogg";
    else if (mime.includes("m4a") || mime.includes("audio/mp4")) ext = "m4a";
    buf = Buffer.from(m[2], "base64");
  } else if (/^https?:\/\//i.test(rawUrlOrDataUri)) {
    let parsedUrl = null;
    try { parsedUrl = new URL(rawUrlOrDataUri); } catch { return null; }
    const headers = {};
    if (useOrKey && (parsedUrl.hostname === "openrouter.ai" || parsedUrl.hostname.endsWith(".openrouter.ai"))) {
      headers.Authorization = `Bearer ${useOrKey}`;
    }
    const resp = await fetch(rawUrlOrDataUri, { headers, signal: AbortSignal.timeout(45000) });
    if (!resp.ok) return null;
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("jpeg") || ct.includes("jpg")) ext = "jpg";
    else if (ct.includes("webp")) ext = "webp";
    else if (ct.includes("png")) ext = "png";
    else if (ct.includes("mp4")) ext = "mp4";
    else if (ct.includes("webm")) ext = "webm";
    else if (ct.includes("mpeg") || ct.includes("mp3")) ext = "mp3";
    else if (ct.includes("wav")) ext = "wav";
    else if (ct.includes("ogg")) ext = "ogg";
    buf = Buffer.from(await resp.arrayBuffer());
  }
  if (!buf || buf.length < 256) return null;
  if (!fs.existsSync(GENERATED_DIR)) fs.mkdirSync(GENERATED_DIR, { recursive: true });
  const filename = `gen_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}.${ext}`;
  fs.writeFileSync(path.join(GENERATED_DIR, filename), buf);
  pruneGeneratedDir();
  return {
    localUrl: `/api/generated/${filename}`,
    filename,
    mimeType:
      ext === "mp4" ? "video/mp4" :
      ext === "webm" ? "video/webm" :
      ext === "mp3" ? "audio/mpeg" :
      ext === "wav" ? "audio/wav" :
      ext === "ogg" ? "audio/ogg" :
      ext === "m4a" ? "audio/mp4" :
      ext === "jpg" ? "image/jpeg" :
      ext === "webp" ? "image/webp" : "image/png",
  };
}

function extractImageRefFromCompletion(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) return null;
  if (Array.isArray(msg.images)) {
    for (const img of msg.images) {
      const u = img?.image_url?.url || img?.url || (typeof img === "string" ? img : "");
      if (u) return u;
    }
  }
  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      const u = part?.image_url?.url || part?.url || "";
      if (u && (part.type === "image_url" || part.type === "image" || u.startsWith("data:image/"))) return u;
    }
  }
  if (typeof msg.content === "string") {
    const m = msg.content.match(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/);
    if (m) return m[0];
  }
  return null;
}

async function getLineupImageModels(apiKey) {
  const now = Date.now();
  if (cachedImageModels.models.length && now - cachedImageModels.ts < 6 * 60 * 60 * 1000) {
    return cachedImageModels.models;
  }
  const headers = { Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const collected = [];
  for (const endpoint of [`${OR_API_BASE}/models?output_modalities=image`, `${OR_API_BASE}/images/models`]) {
    try {
      const resp = await fetch(endpoint, { headers, signal: AbortSignal.timeout(8000) });
      if (!resp.ok) continue;
      const data = await resp.json().catch(() => null);
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      for (const m of list) {
        if (m && typeof m.id === "string" && !m.id.includes(":free")) collected.push(m);
      }
    } catch {}
  }
  const byPrefix = new Map();
  for (const m of collected) {
    const prefix = LINEUP_MEDIA_PREFIXES.find((p) => m.id.toLowerCase().startsWith(p));
    if (!prefix) continue;
    const prev = byPrefix.get(prefix);
    if (!prev || Number(m.created || 0) > Number(prev.created || 0)) byPrefix.set(prefix, m);
  }
  const selected = [];
  const seen = new Set();
  for (const prefix of LINEUP_MEDIA_PREFIXES) {
    const m = byPrefix.get(prefix);
    if (m && !seen.has(m.id)) {
      seen.add(m.id);
      selected.push({ id: m.id, label: friendlyGenModelLabel(m.id, m.name) });
    }
  }
  for (const fb of FALLBACK_IMAGE_MODELS) {
    if (!seen.has(fb.id) && selected.length < 5) {
      seen.add(fb.id);
      selected.push(fb);
    }
  }
  const result = selected.length ? selected.slice(0, 6) : FALLBACK_IMAGE_MODELS;
  cachedImageModels = { ts: now, models: result };
  return result;
}

async function generateSingleModelImage(entry, prompt, apiKey, imageParts = [], timeoutMs = 45000, titleOverride = "") {
  if (!apiKey || !entry?.id) return null;
  const headers = openrouterHeaders(apiKey);
  const displayTitle = String(titleOverride || prompt || "").trim().slice(0, 100);
  const userContent =
    Array.isArray(imageParts) && imageParts.length
      ? [{ type: "text", text: prompt }, ...imageParts.slice(0, 2)]
      : prompt;
  try {
    const resp = await fetch(`${OR_API_BASE}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: entry.id, messages: [{ role: "user", content: userContent }], modalities: ["image", "text"] }),
      ...(Number(timeoutMs) > 0 ? { signal: AbortSignal.timeout(Number(timeoutMs)) } : {}),
    });
    if (resp.ok) {
      const data = await resp.json().catch(() => null);
      const rawRef = extractImageRefFromCompletion(data);
      if (rawRef) {
        const saved = await saveGeneratedMediaAsset(rawRef, "png", apiKey);
        if (saved) {
          return {
            title: displayTitle,
            url: saved.localUrl,
            thumbUrl: saved.localUrl,
            mimeType: saved.mimeType,
            chosenBy: entry.label,
            credit: `Generated by ${entry.label}`,
            mediaPrompt: String(prompt || "").trim(),
            generated: true,
            costUsd: Number(data?.usage?.cost || 0),
          };
        }
      }
    }
  } catch {}
  try {
    const resp2 = await fetch(`${OR_API_BASE}/images`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: entry.id, prompt }),
      ...(Number(timeoutMs) > 0 ? { signal: AbortSignal.timeout(Number(timeoutMs)) } : {}),
    });
    if (resp2.ok) {
      const data2 = await resp2.json().catch(() => null);
      const first = Array.isArray(data2?.data) ? data2.data[0] : null;
      const rawRef = first?.url || (first?.b64_json ? `data:image/png;base64,${first.b64_json}` : "");
      if (rawRef) {
        const saved = await saveGeneratedMediaAsset(rawRef, "png", apiKey);
        if (saved) {
          return {
            title: displayTitle,
            url: saved.localUrl,
            thumbUrl: saved.localUrl,
            mimeType: saved.mimeType,
            chosenBy: entry.label,
            credit: `Generated by ${entry.label}`,
            mediaPrompt: String(prompt || "").trim(),
            generated: true,
            costUsd: Number(data2?.usage?.cost || 0),
          };
        }
      }
    }
  } catch {}
  return null;
}

async function generateLineupImages(prompt, apiKey, imageParts = [], opts = {}) {
  if (!apiKey) return { images: [], totalCostUsd: 0 };
  const allModels = await getLineupImageModels(apiKey);
  const offset = Math.max(0, Number(opts.offset || 0));
  const limit = Number(opts.limit || 0) > 0 ? Number(opts.limit) : allModels.length;
  const timeoutMs = opts.timeoutMs === 0 ? 0 : Number(opts.timeoutMs || 90000);
  const rotated = allModels.length ? [...allModels.slice(offset % allModels.length), ...allModels.slice(0, offset % allModels.length)] : [];
  const models = rotated.slice(0, limit);
  const briefs = Array.isArray(opts.briefs) && opts.briefs.length ? opts.briefs : null;
  const settled = await Promise.allSettled(
    models.map((entry, idx) => {
      const b = briefs ? briefs[idx % briefs.length] : null;
      const effPrompt = (b && b.prompt) ? b.prompt : prompt;
      const effTitle = (b && b.title) ? b.title : (opts.title || "");
      return generateSingleModelImage(entry, effPrompt, apiKey, imageParts, timeoutMs, effTitle);
    })
  );
  const images = [];
  let totalCostUsd = 0;
  for (const s of settled) {
    if (s.status === "fulfilled" && s.value) {
      totalCostUsd += Number(s.value.costUsd || 0);
      const { costUsd, ...clean } = s.value;
      images.push(clean);
    }
  }
  return { images, totalCostUsd };
}

async function getLineupVideoModels(apiKey) {
  const now = Date.now();
  if (cachedVideoModels.models.length && now - cachedVideoModels.ts < 6 * 60 * 60 * 1000) {
    return cachedVideoModels.models;
  }
  const headers = { Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const collected = [];
  for (const endpoint of [`${OR_API_BASE}/videos/models`, `${OR_API_BASE}/models?output_modalities=video`]) {
    try {
      const resp = await fetch(endpoint, { headers, signal: AbortSignal.timeout(8000) });
      if (!resp.ok) continue;
      const data = await resp.json().catch(() => null);
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      for (const m of list) {
        if (m && typeof m.id === "string" && !m.id.includes(":free") && !/upscale/i.test(m.id)) {
          collected.push(m);
        }
      }
    } catch {}
  }
  const selected = [];
  const seen = new Set();
  for (const prefix of LINEUP_MEDIA_PREFIXES) {
    const matches = collected
      .filter((m) => m.id.toLowerCase().startsWith(prefix))
      .sort((a, b) => Number(b.created || 0) - Number(a.created || 0));
    if (matches[0] && !seen.has(matches[0].id)) {
      seen.add(matches[0].id);
      selected.push({ id: matches[0].id, label: friendlyGenModelLabel(matches[0].id, matches[0].name) });
    }
  }
  if (selected.length < 3) {
    const extras = collected
      .filter((m) => !seen.has(m.id))
      .sort((a, b) => Number(b.created || 0) - Number(a.created || 0));
    for (const m of extras) {
      if (selected.length >= 3) break;
      seen.add(m.id);
      selected.push({ id: m.id, label: friendlyGenModelLabel(m.id, m.name) });
    }
  }
  const result = selected.length ? selected.slice(0, 3) : FALLBACK_VIDEO_MODELS.slice(0, 2);
  cachedVideoModels = { ts: now, models: result };
  return result;
}

async function generateSingleModelVideo(entry, prompt, apiKey, timeoutMs = 95000, titleOverride = "") {
  if (!apiKey || !entry?.id) return null;
  const headers = openrouterHeaders(apiKey);
  const displayTitle = String(titleOverride || prompt || "").trim().slice(0, 100);
  const noTimeout = Number(timeoutMs) === 0;
  const deadline = noTimeout ? Infinity : Date.now() + Number(timeoutMs);
  try {
    const submitResp = await fetch(`${OR_API_BASE}/videos`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: entry.id, prompt }),
      ...(noTimeout ? {} : { signal: AbortSignal.timeout(Math.min(45000, Math.max(20000, Number(timeoutMs)))) }),
    });
    if (!submitResp.ok) return null;
    const job = await submitResp.json().catch(() => null);
    const jobId = job?.id;
    let pollUrl = "";
    if (typeof job?.polling_url === "string") {
      try {
        const pu = new URL(job.polling_url);
        if (pu.hostname === "openrouter.ai" || pu.hostname.endsWith(".openrouter.ai")) {
          pollUrl = job.polling_url;
        }
      } catch {}
    }
    if (!pollUrl && jobId) {
      pollUrl = `${OR_API_BASE}/videos/${encodeURIComponent(jobId)}`;
    }
    if (!pollUrl) return null;
    let finalData = job;
    while (Date.now() < deadline) {
      const st = String(finalData?.status || "").toLowerCase();
      if (st === "completed" || st === "succeeded") break;
      if (st === "failed" || st === "cancelled" || st === "expired" || st === "error") return null;
      await new Promise((r) => setTimeout(r, 5000));
      const pollResp = await fetch(pollUrl, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
        ...(noTimeout ? {} : { signal: AbortSignal.timeout(25000) }),
      });
      if (!pollResp.ok) continue;
      finalData = await pollResp.json().catch(() => null);
    }
    const finalStatus = String(finalData?.status || "").toLowerCase();
    if (finalStatus !== "completed" && finalStatus !== "succeeded") return null;
    const unsignedUrl = Array.isArray(finalData?.unsigned_urls) ? finalData.unsigned_urls[0] : "";
    const signedUrl = Array.isArray(finalData?.urls) ? finalData.urls[0] : "";
    const contentFallback = jobId ? `${OR_API_BASE}/videos/${encodeURIComponent(jobId)}/content` : "";
    const downloadUrl = unsignedUrl || signedUrl || contentFallback;
    if (!downloadUrl) return null;
    const saved = await saveGeneratedMediaAsset(downloadUrl, "mp4", unsignedUrl || !signedUrl ? apiKey : "");
    if (!saved) return null;
    return {
      title: displayTitle,
      videoUrl: saved.localUrl,
      url: saved.localUrl,
      mimeType: saved.mimeType,
      chosenBy: entry.label,
      credit: `Generated by ${entry.label}`,
      mediaPrompt: String(prompt || "").trim(),
      generated: true,
      costUsd: Number(finalData?.usage?.cost || 0),
    };
  } catch {
    return null;
  }
}

async function generateLineupVideos(prompt, apiKey, opts = {}) {
  if (!apiKey) return { videos: [], totalCostUsd: 0 };
  const allModels = await getLineupVideoModels(apiKey);
  const offset = Math.max(0, Number(opts.offset || 0));
  const limit = Number(opts.limit || 0) > 0 ? Number(opts.limit) : allModels.length;
  const timeoutMs = opts.timeoutMs === 0 ? 0 : Number(opts.timeoutMs || 180000);
  const rotated = allModels.length ? [...allModels.slice(offset % allModels.length), ...allModels.slice(0, offset % allModels.length)] : [];
  const models = rotated.slice(0, limit);
  const singleBrief = opts.brief && typeof opts.brief === "object" ? opts.brief : null;
  const briefs = Array.isArray(opts.briefs) && opts.briefs.length ? opts.briefs : (singleBrief ? [singleBrief] : null);
  const settled = await Promise.allSettled(
    models.map((entry, idx) => {
      const b = briefs ? briefs[idx % briefs.length] : null;
      const effPrompt = (b && b.prompt) ? b.prompt : prompt;
      const effTitle = (b && b.title) ? b.title : (opts.title || "");
      return generateSingleModelVideo(entry, effPrompt, apiKey, timeoutMs, effTitle);
    })
  );
  const videos = [];
  let totalCostUsd = 0;
  for (const s of settled) {
    if (s.status === "fulfilled" && s.value) {
      totalCostUsd += Number(s.value.costUsd || 0);
      const { costUsd, ...clean } = s.value;
      videos.push(clean);
    }
  }
  return { videos, totalCostUsd };
}

async function getLineupAudioModels(apiKey) {
  const now = Date.now();
  if (cachedAudioModels.models.length && now - cachedAudioModels.ts < 6 * 60 * 60 * 1000) {
    return cachedAudioModels.models;
  }
  const headers = { Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const collected = [];
  try {
    const resp = await fetch(`${OR_API_BASE}/models?output_modalities=audio`, { headers, signal: AbortSignal.timeout(8000) });
    if (resp.ok) {
      const data = await resp.json().catch(() => null);
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      for (const m of list) {
        if (m && typeof m.id === "string" && !m.id.includes(":free")) collected.push(m);
      }
    }
  } catch {}
  const selected = [];
  const seen = new Set();
  for (const prefix of LINEUP_MEDIA_PREFIXES) {
    const match = collected
      .filter((m) => m.id.toLowerCase().startsWith(prefix))
      .sort((a, b) => Number(b.created || 0) - Number(a.created || 0))[0];
    if (match && !seen.has(match.id)) {
      seen.add(match.id);
      selected.push({ id: match.id, label: friendlyGenModelLabel(match.id, match.name) });
    }
  }
  for (const fb of FALLBACK_AUDIO_MODELS) {
    if (!seen.has(fb.id) && selected.length < 3) {
      seen.add(fb.id);
      selected.push(fb);
    }
  }
  const result = selected.length ? selected.slice(0, 3) : FALLBACK_AUDIO_MODELS.slice(0, 2);
  cachedAudioModels = { ts: now, models: result };
  return result;
}

async function generateSingleModelAudio(entry, prompt, apiKey, timeoutMs = 28000, titleOverride = "", isDirectBrief = false) {
  if (!apiKey || !entry?.id) return null;
  const headers = openrouterHeaders(apiKey);
  const audioPrompt = isDirectBrief
    ? `Create a short, expressive 10-second musical or atmospheric audio vignette: ${String(prompt || "").slice(0, 380)}`
    : `Create a short, expressive 10-second musical or atmospheric audio vignette (humming a brief motif or evocative musical narration) inspired by: ${String(prompt || "").slice(0, 220)}`;
  const displayTitle = titleOverride
    ? (/^audio:/i.test(titleOverride) ? titleOverride.slice(0, 90) : `Audio: ${String(titleOverride).slice(0, 82)}`)
    : `Audio: ${String(prompt).slice(0, 72)}`;
  try {
    const resp = await fetch(`${OR_API_BASE}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: entry.id,
        modalities: ["text", "audio"],
        audio: { voice: "alloy", format: "mp3" },
        messages: [{ role: "user", content: audioPrompt }],
      }),
      ...(Number(timeoutMs) > 0 ? { signal: AbortSignal.timeout(Number(timeoutMs)) } : {}),
    });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    const msg = data?.choices?.[0]?.message;
    const b64 = msg?.audio?.data || "";
    if (!b64 || typeof b64 !== "string" || b64.length < 200) return null;
    const saved = await saveGeneratedMediaAsset(`data:audio/mpeg;base64,${b64}`, "mp3", apiKey);
    if (!saved) return null;
    return {
      title: displayTitle,
      url: saved.localUrl,
      mimeType: saved.mimeType,
      chosenBy: entry.label,
      credit: `Generated by ${entry.label}`,
      mediaPrompt: String(prompt || "").trim(),
      generated: true,
      costUsd: Number(data?.usage?.cost || 0),
    };
  } catch {
    return null;
  }
}

async function generateLineupAudio(prompt, apiKey, opts = {}) {
  if (!apiKey) return { audio: [], totalCostUsd: 0 };
  const allModels = await getLineupAudioModels(apiKey);
  const offset = Math.max(0, Number(opts.offset || 0));
  const limit = Number(opts.limit || 0) > 0 ? Number(opts.limit) : 1;
  const timeoutMs = opts.timeoutMs === 0 ? 0 : Number(opts.timeoutMs || 90000);
  const rotated = allModels.length ? [...allModels.slice(offset % allModels.length), ...allModels.slice(0, offset % allModels.length)] : [];
  const models = rotated.slice(0, limit);
  const brief = opts.brief && typeof opts.brief === "object" ? opts.brief : null;
  const settled = await Promise.allSettled(
    models.map((entry) => generateSingleModelAudio(
      entry,
      (brief && brief.prompt) ? brief.prompt : prompt,
      apiKey,
      timeoutMs,
      (brief && brief.title) ? brief.title : (opts.title || ""),
      Boolean(brief && brief.prompt)
    ))
  );
  const audio = [];
  let totalCostUsd = 0;
  for (const s of settled) {
    if (s.status === "fulfilled" && s.value) {
      totalCostUsd += Number(s.value.costUsd || 0);
      const { costUsd, ...clean } = s.value;
      audio.push(clean);
    }
  }
  return { audio, totalCostUsd };
}

function settleWithBudget(promise, fallbackVal, budgetMs) {
  if (!budgetMs || Number(budgetMs) <= 0) {
    return Promise.resolve(promise).catch(() => fallbackVal);
  }
  return Promise.race([
    Promise.resolve(promise).catch(() => fallbackVal),
    new Promise((resolve) => setTimeout(() => resolve(fallbackVal), Number(budgetMs))),
  ]);
}

function mediaItemUrl(item) {
  return String(item?.url || item?.videoUrl || item?.embedUrl || item?.thumbUrl || "").trim();
}

function normalizeMediaKey(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    u.hash = "";
    const normPath = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${normPath}${u.search}`;
  } catch {
    return s.replace(/#.*$/, "").replace(/\/+$/, "");
  }
}

function collectMediaItemKeys(item) {
  if (!item || typeof item !== "object") return [];
  const fields = [item.url, item.videoUrl, item.embedUrl, item.thumbUrl, item.sourceUrl, item.pageUrl];
  const keys = new Set();
  for (const raw of fields) {
    const s = String(raw || "").trim();
    if (!s) continue;
    keys.add(s);
    const nk = normalizeMediaKey(s);
    if (nk) keys.add(nk);
  }
  return [...keys];
}

function pickDiverseMediaSlots(candidates, maxCount = 3, seenSet = new Set(), existingCounts = { images: 0, videos: 0, audio: 0 }) {
  const out = { images: [], videos: [], audio: [] };
  if (maxCount <= 0) return out;
  const pools = {
    images: Array.isArray(candidates?.images) ? candidates.images : [],
    videos: Array.isArray(candidates?.videos) ? candidates.videos : [],
    audio: Array.isArray(candidates?.audio) ? candidates.audio : [],
  };
  const cursors = { images: 0, videos: 0, audio: 0 };
  let total = 0;

  const takeOne = (kind) => {
    const arr = pools[kind];
    while (cursors[kind] < arr.length) {
      const it = arr[cursors[kind]++];
      const keys = collectMediaItemKeys(it);
      if (!keys.length || keys.some((k) => seenSet.has(k))) continue;
      for (const k of keys) seenSet.add(k);
      out[kind].push(it);
      total++;
      return true;
    }
    return false;
  };

  // Pass 1: prioritize whichever of the 3 diverse modalities (still, movie, audio) is missing
  const priorityOrder = ["images", "videos", "audio"].sort((a, b) => (existingCounts[a] || 0) - (existingCounts[b] || 0));
  for (const kind of priorityOrder) {
    if (total >= maxCount) break;
    if ((existingCounts[kind] || 0) === 0) {
      takeOne(kind);
    }
  }

  // Pass 2: round-robin backfill so we fill all requested slots (e.g. 3) whenever possible
  let progress = true;
  while (total < maxCount && progress) {
    progress = false;
    for (const kind of ["images", "videos", "audio"]) {
      if (total >= maxCount) break;
      if (takeOne(kind)) progress = true;
    }
  }
  return out;
}

async function generateMoreMediaForPrompt(prompt, apiKey, existingMedia = null, opts = {}) {
  const openSlots = Math.max(1, Math.min(3, Number(opts.openSlots || 3)));
  const roundOffset = Math.max(1, Number(opts.roundOffset || 1));
  const seen = new Set();
  for (const raw of (Array.isArray(opts.seenUrls) ? opts.seenUrls : [])) {
    const s = String(raw || "").trim();
    if (!s) continue;
    seen.add(s);
    const nk = normalizeMediaKey(s);
    if (nk) seen.add(nk);
  }
  const existingCounts = {
    images: existingMedia?.images?.length || 0,
    videos: existingMedia?.videos?.length || 0,
    audio: existingMedia?.audio?.length || 0,
  };
  const avoidTitles = [];
  for (const k of ["images", "videos", "audio", "files"]) {
    for (const it of existingMedia?.[k] || []) {
      for (const mk of collectMediaItemKeys(it)) seen.add(mk);
      if (it && it.title) avoidTitles.push(String(it.title));
    }
  }
  const mediaPlan = await planAnswerDrivenMedia({
    userPrompt: prompt,
    answerText: String(opts.answerText || ""),
    fileContextSnippet: String(opts.fileContextSnippet || ""),
    apiKey,
    roundOffset,
    avoidTitles,
  });
  const primaryWebQ = (mediaPlan.webQueries && mediaPlan.webQueries[0]) || cleanAutoMediaQuery(prompt);
  const secondaryWebQ = (mediaPlan.webQueries && mediaPlan.webQueries[1]) || "";
  const preferredKind = String(opts.preferredKind || "");
  const needImg = true;
  const needVid = existingCounts.videos === 0 || preferredKind === "videos" || openSlots > 1;
  const needAud = existingCounts.audio === 0 || preferredKind === "audio" || openSlots > 1;

  const [imgRes, vidRes, audRes, webImgsA, webImgsB, webVids, webAuds] = await Promise.all([
    apiKey && needImg
      ? generateLineupImages(prompt, apiKey, [], { limit: openSlots === 1 ? 1 : Math.min(3, openSlots + 1), offset: roundOffset, timeoutMs: 38000, briefs: mediaPlan.images }).catch(() => ({ images: [], totalCostUsd: 0 }))
      : Promise.resolve({ images: [], totalCostUsd: 0 }),
    apiKey && needVid
      ? generateLineupVideos(prompt, apiKey, { limit: 1, offset: roundOffset, timeoutMs: 45000, brief: mediaPlan.video }).catch(() => ({ videos: [], totalCostUsd: 0 }))
      : Promise.resolve({ videos: [], totalCostUsd: 0 }),
    apiKey && needAud
      ? generateLineupAudio(prompt, apiKey, { limit: 1, offset: roundOffset, timeoutMs: 26000, brief: mediaPlan.audio }).catch(() => ({ audio: [], totalCostUsd: 0 }))
      : Promise.resolve({ audio: [], totalCostUsd: 0 }),
    primaryWebQ && needImg ? fetchWebImages(primaryWebQ, 6).catch(() => []) : Promise.resolve([]),
    secondaryWebQ && secondaryWebQ !== primaryWebQ && needImg ? fetchWebImages(secondaryWebQ, 4).catch(() => []) : Promise.resolve([]),
    primaryWebQ && needVid ? fetchWebVideos(primaryWebQ, 6).catch(() => []) : Promise.resolve([]),
    primaryWebQ && needAud ? fetchWebAudio(primaryWebQ, 6).catch(() => []) : Promise.resolve([]),
  ]);

  const picked = pickDiverseMediaSlots(
    {
      images: [...(imgRes.images || []), ...(webImgsA || []), ...(webImgsB || [])],
      videos: [...(vidRes.videos || []), ...(webVids || [])],
      audio: [...(audRes.audio || []), ...(webAuds || [])],
    },
    openSlots,
    seen,
    existingCounts
  );
  return {
    images: picked.images,
    videos: picked.videos,
    audio: picked.audio,
    totalCostUsd: Number(mediaPlan.costUsd || 0) + Number(imgRes.totalCostUsd || 0) + Number(vidRes.totalCostUsd || 0) + Number(audRes.totalCostUsd || 0),
  };
}

function depthInstruction(depth) {
  if (depth === "brief") {
    return "\n\nLENGTH & SPEED REQUIREMENT — BRIEF: Prioritize speed, efficiency, and conciseness. Strip out all non-essential background, filler, throat-clearing, and repetition. Deliver the sharpest, briefest answer that is still accurate and directly useful.";
  }
  if (depth === "exhaustive") {
    return "\n\nLENGTH & THOROUGHNESS REQUIREMENT — EXHAUSTIVE: Take all the time and space needed with zero concern for speed or brevity. Maximize depth, rigor, and completeness. Unpack every key concept, distinction, historical or philosophical context, primary argument, counterargument, objection, reply, nuance, and implication in full detail. Trace the complete chain of reasoning step by step, and never summarize, compress, or abbreviate where a full explanation adds rigor or insight.";
  }
  return "\n\nDEPTH & COMPLETENESS GUIDANCE — AUTO: Err generously on the side of flexibility, clarity, and completeness rather than rushing or cutting corners. Give the question the full, well-structured treatment it naturally deserves.";
}

function formatNaturalNameList(items) {
  const arr = (Array.isArray(items) ? items : []).filter(Boolean);
  if (arr.length <= 1) return arr[0] || "";
  if (arr.length === 2) return `${arr[0]} and ${arr[1]}`;
  return `${arr.slice(0, -1).join(", ")}, and ${arr[arr.length - 1]}`;
}

function parseQualifiedTertiaryTag(rawText, candidateTertiaryKeys = []) {
  const src = String(rawText || "");
  const validMap = new Map();
  for (const k of (Array.isArray(candidateTertiaryKeys) ? candidateTertiaryKeys : [])) {
    const ck = String(k || "").trim();
    if (ck) validMap.set(ck.toLowerCase(), ck);
  }
  const cleanText = src.replace(/\n*\[\[QUALIFIED_TERTIARY:[^\]]*\]\]\s*/gi, "").trim();
  if (validMap.size === 0) {
    return { cleanText, qualifiedSet: new Set() };
  }
  const tagMatches = [...src.matchAll(/\[\[QUALIFIED_TERTIARY:\s*([^\]]*)\]\]/gi)];
  if (!tagMatches.length) {
    return { cleanText, qualifiedSet: null };
  }
  const lastRaw = String(tagMatches[tagMatches.length - 1][1] || "").trim();
  const qualifiedSet = new Set();
  if (lastRaw && !/^(none|nil|empty|-|n\/a)$/i.test(lastRaw)) {
    for (const token of lastRaw.split(/[,;|]+/)) {
      const low = token.trim().toLowerCase().replace(/^key\s*=\s*/, "");
      if (validMap.has(low)) qualifiedSet.add(validMap.get(low));
    }
  }
  return { cleanText, qualifiedSet };
}

function modelMentionedInBody(bodyText, shortName) {
  const body = String(bodyText || "");
  const name = String(shortName || "").trim();
  if (!body || !name || name.length < 2) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(body);
}

function scorePeerRedTeamRelevanceForPrompt(modelKey, promptText = "", tierSets = {}, customMetaMap = {}) {
  const txt = String(promptText || "").toLowerCase();
  const secSet = tierSets.tier2Set instanceof Set ? tierSets.tier2Set : new Set();
  const tertSet = tierSets.tier3Set instanceof Set ? tierSets.tier3Set : new Set();
  // Base tier weight: Secondary gets slight presumptive advantage over Tertiary
  let score = secSet.has(modelKey) ? 1.30 : (tertSet.has(modelKey) ? 1.00 : 1.15);

  const countHits = (re) => {
    const matches = txt.match(re);
    return matches ? Math.min(4, matches.length) : 0;
  };

  // Domain 1: Humanities, European intellectual history, literature, philosophy, theology, classics, language, political & legal theory
  const humanitiesHits = countHits(/\b(?:histor\w*|philosoph\w*|literat\w*|novel\w*|poem\w*|poet\w*|theolog\w*|religio\w*|church|catholic\w*|protestant\w*|classic\w*|latin|greek|french|german|europ\w*|renaissance|enlightenment|ethic\w*|moral\w*|politic\w*|jurisprudence|constitutional|esthetic\w*|aesthetic\w*|art|music\w*|mozart\w*|shakespeare\w*|cultur\w*|tradition\w*|metaphysic\w*)\b/g);
  if (humanitiesHits > 0) {
    if (modelKey === "mistral") score += 1.65 + humanitiesHits * 0.45;
    if (modelKey === "claude") score += 1.20 + humanitiesHits * 0.35;
    if (modelKey === "custom_muse") score += 0.70 + humanitiesHits * 0.22;
  }

  // Domain 2: Formal logic, mathematics, physics, proofs, economics, statistics, game theory, analytical paradoxes
  const formalStemHits = countHits(/\b(?:math\w*|theorem\w*|proof\w*|logic\w*|paradox\w*|physic\w*|quantum|relativit\w*|statist\w*|probabilit\w*|econom\w*|financ\w*|market\w*|valuation|game\s+theory|optimiz\w*|equation\w*|calcul\w*|formal\w*|axiom\w*|deduct\w*|epistemolog\w*|scientific|biolog\w*|chemist\w*|medicin\w*|clinical)\b/g);
  if (formalStemHits > 0) {
    if (modelKey === "deepseek") score += 1.65 + formalStemHits * 0.45;
    if (modelKey === "custom_qwen") score += 1.40 + formalStemHits * 0.38;
    if (modelKey === "custom_glm") score += 1.15 + formalStemHits * 0.32;
    if (modelKey === "codex") score += 1.10 + formalStemHits * 0.30;
    if (modelKey === "custom_nemotron") score += 1.10 + formalStemHits * 0.30;
  }

  // Domain 3: Software engineering, coding, architecture, systems, debugging, long manuscripts, full books, archival PDFs
  const codeAndDocHits = countHits(/\b(?:code|coding|program\w*|software|app\b|api\b|architect\w*|system\w*|database\w*|sql|javascript|typescript|python|rust|server\w*|debug\w*|bug\w*|manuscript\w*|chapter\w*|book\b|pdf\b|folio\w*|document\w*|contract\w*|bill\b|statute\w*|transcript\w*|attached\s+workspace\s+file)\b/g);
  if (codeAndDocHits > 0) {
    if (modelKey === "kimi") score += 1.65 + codeAndDocHits * 0.45;
    if (modelKey === "codex") score += 1.35 + codeAndDocHits * 0.36;
    if (modelKey === "ergo") score += 1.30 + codeAndDocHits * 0.35;
    if (modelKey === "custom_minimax") score += 1.05 + codeAndDocHits * 0.28;
    if (modelKey === "custom_qwen") score += 0.95 + codeAndDocHits * 0.25;
  }

  // Domain 4: Empirical fact-checking, live/current events, dates, citations, bibliography, scholarship verification
  const empiricalHits = countHits(/\b(?:cit(?:e|ation\w*)|source\w*|bibliograph\w*|verif\w*|fact[- ]?check\w*|evidence|stud(?:y|ies)|data|statistic\w*|202[4-9]|recent\w*|current\w*|news|today|latest|election\w*|policy|court|ruling|edition\w*|attribut\w*|primary\s+source\w*|url\w*)\b/g);
  if (empiricalHits > 0) {
    if (modelKey === "perplexity") score += 1.85 + empiricalHits * 0.50;
    else if (modelKey === "gemini") score += 0.95 + empiricalHits * 0.25;
  } else if (modelKey === "perplexity") {
    // Keep Perplexity focused primarily as constructive citation scout when prompt isn't an empirical dispute
    score -= 0.35;
  }

  // Domain 5: Creative strategy, design, psychology, social/cultural critique, broad lateral framing
  const lateralHits = countHits(/\b(?:creativ\w*|design\w*|strateg\w*|psycholog\w*|societ\w*|social\w*|media|film\w*|narrativ\w*|story\w*|future|predict\w*|trend\w*|ai\b|artificial\s+intelligence|ethos|rhetoric\w*|persua\w*|debate|contrarian|critique)\b/g);
  if (lateralHits > 0) {
    if (modelKey === "custom_muse") score += 1.45 + lateralHits * 0.38;
    if (modelKey === "custom_minimax") score += 1.25 + lateralHits * 0.34;
    if (modelKey === "gemini") score += 1.15 + lateralHits * 0.30;
    if (modelKey === "claude") score += 1.05 + lateralHits * 0.28;
  }

  // Dynamic specialty-note matching for any custom OpenRouter model
  const customMeta = customMetaMap[modelKey];
  if (customMeta && customMeta.note && txt) {
    const tokens = String(customMeta.note)
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4 && !/^(model|family|context|open|weight|weights|reasoning|frontier|specialist|default)$/.test(w));
    let noteHits = 0;
    for (const tk of tokens) {
      if (txt.includes(tk)) noteHits++;
    }
    if (noteHits > 0) score += Math.min(2.2, noteHits * 0.65);
  }

  // Subtle tie-break jitter (0..0.22) so clear domain matches always win while near-ties vary naturally
  score += Math.random() * 0.22;
  return score;
}

function pickSynthesisRedTeamModels(candidatePeers, redTeamMode = "auto", redTeamModels = [], tierSets = {}, promptText = "", customSecList = []) {
  const peers = Array.isArray(candidatePeers) ? candidatePeers.filter(Boolean) : [];
  // Bare-minimum Synthesis rule: at least 2 models total (the Director + at least 1 constructive peer) must build the synthesis.
  // Therefore if peers.length <= 1 (only 1 or 2 models active total), maxRedTeam is 0.
  const maxRedTeam = Math.max(0, peers.length - 1);
  if (maxRedTeam === 0) return [];
  const cleanMode = String(redTeamMode || "auto").toLowerCase();
  if (cleanMode === "none") return [];
  if (cleanMode === "manual" && Array.isArray(redTeamModels) && redTeamModels.length) {
    const validManual = [];
    for (const k of redTeamModels) {
      const ck = String(k || "").trim();
      if (ck && peers.includes(ck) && !validManual.includes(ck)) validManual.push(ck);
      if (validManual.length >= maxRedTeam) break;
    }
    if (validManual.length > 0) return validManual;
  }

  // Two-Pronged Auto Red Team selection:
  // 1. Prong 1 — Grok defaults into Red Team whenever active in peers (Conceptual Contrarian / "Legalized Scoffer").
  // 2. Prong 2 — Perplexity defaults into Red Team whenever active in peers (Live-Source & Evidentiary Fact-Check Auditor).
  // 3. Prong 3 — Pair with 1 prompt-relevant domain specialist (or 1–2 when one/both default anchors are turned off),
  //    always respecting maxRedTeam so at least 2 models remain building the constructive Synthesis.
  const customMetaMap = {};
  for (const c of (Array.isArray(customSecList) ? customSecList : [])) {
    if (c && c.key) customMetaMap[c.key] = c;
  }
  const chosen = [];
  if (peers.includes("grok") && chosen.length < maxRedTeam) {
    chosen.push("grok");
  }
  if (peers.includes("perplexity") && chosen.length < maxRedTeam) {
    chosen.push("perplexity");
  }
  const remainingSlots = maxRedTeam - chosen.length;
  if (remainingSlots <= 0) return chosen;

  const scoredPool = peers
    .filter((k) => !chosen.includes(k))
    .map((k) => ({
      key: k,
      score: scorePeerRedTeamRelevanceForPrompt(k, promptText, tierSets, customMetaMap),
    }))
    .sort((a, b) => b.score - a.score);

  if (!scoredPool.length) return chosen;

  let extraTarget = 0;
  if (chosen.length >= 2) {
    // Both Grok and Perplexity are active: add 1 prompt-fit domain specialist whenever 4+ peers (5+ total models) are active
    // so at least 2–3+ models still build the constructive Synthesis.
    extraTarget = peers.length >= 4 ? 1 : 0;
  } else if (chosen.length === 1) {
    // Only one default anchor is active: add 1–2 prompt-fit specialists.
    const secondStrong = scoredPool.length >= 2 && (scoredPool[1].score >= 2.25 || peers.length >= 8);
    extraTarget = (peers.length >= 6 && remainingSlots >= 2 && secondStrong) ? 2 : 1;
  } else {
    // Both Grok and Perplexity are turned off: select 1–2 prompt-fit specialists.
    extraTarget = (peers.length >= 6 && remainingSlots >= 2) ? 2 : 1;
  }
  const takeCount = Math.min(remainingSlots, extraTarget, scoredPool.length);
  for (let i = 0; i < takeCount; i++) {
    chosen.push(scoredPool[i].key);
  }
  return chosen;
}

function buildPrompts(mode, userPrompt, fileContext, historyContext, director, depth = "auto", teamFlags = {}) {
  const { includeGemini = true, includeClaude = true, includeCodex = true, includeMistral, includeDeepSeek, includeGrok, includePerplexity, includeKimi, includeErgo, redTeamMode = "auto", redTeamModels = [], resolvedRedTeamModels = null, secondaryOrder = DEFAULT_SECONDARY_ORDER, tertiaryOrder = DEFAULT_TERTIARY_ORDER, customSecondaries = [] } = teamFlags || {};
  const contextBlock = fileContext ? `\n\nAttached workspace file(s):\n${fileContext}` : "";
  const fullTask = `${historyContext}Current user message:\n${userPrompt}${contextBlock}`;
  const lengthNote = depthInstruction(depth);
  const isExhaustive = depth === "exhaustive";

  const enabledCore = [];
  if (includeGemini !== false) enabledCore.push("gemini");
  if (includeCodex !== false) enabledCore.push("codex");
  if (includeClaude !== false) enabledCore.push("claude");

  const rawSecondaryKeys = [];
  if (includeMistral) rawSecondaryKeys.push("mistral");
  if (includeDeepSeek) rawSecondaryKeys.push("deepseek");
  if (includeGrok) rawSecondaryKeys.push("grok");
  if (includePerplexity) rawSecondaryKeys.push("perplexity");
  if (includeKimi) rawSecondaryKeys.push("kimi");
  if (includeErgo) rawSecondaryKeys.push("ergo");
  const customSecList = Array.isArray(customSecondaries) ? customSecondaries.filter((c) => c && c.key && c.modelId) : [];
  for (const c of customSecList) rawSecondaryKeys.push(c.key);

  const rawSecOrderList = Array.isArray(secondaryOrder) && secondaryOrder.length ? secondaryOrder : DEFAULT_SECONDARY_ORDER;
  const rawTertOrderList = Array.isArray(tertiaryOrder) && tertiaryOrder.length ? tertiaryOrder : DEFAULT_TERTIARY_ORDER;
  const cfgSecSet = new Set(rawSecOrderList);
  const cfgTertSet = new Set(rawTertOrderList.filter((k) => !cfgSecSet.has(k)));
  const activeNonPrimarySet = new Set(rawSecondaryKeys);

  const tier2Keys = [];
  const tier3Keys = [];
  const placedNonPrimary = new Set();
  for (const k of rawSecOrderList) {
    if (activeNonPrimarySet.has(k) && !placedNonPrimary.has(k)) {
      placedNonPrimary.add(k);
      tier2Keys.push(k);
    }
  }
  for (const k of rawTertOrderList) {
    if (activeNonPrimarySet.has(k) && !placedNonPrimary.has(k)) {
      placedNonPrimary.add(k);
      tier3Keys.push(k);
    }
  }
  for (const k of rawSecondaryKeys) {
    if (!placedNonPrimary.has(k)) {
      placedNonPrimary.add(k);
      if (cfgTertSet.has(k) || (DEFAULT_TERTIARY_ORDER.includes(k) && !DEFAULT_SECONDARY_ORDER.includes(k))) {
        tier3Keys.push(k);
      } else {
        tier2Keys.push(k);
      }
    }
  }
  const secondaryKeys = [...tier2Keys, ...tier3Keys];
  const tier2Set = new Set(tier2Keys);
  const tier3Set = new Set(tier3Keys);

  const primaryNameMap = { gemini: "Gemini", claude: "Claude", codex: "ChatGPT", mistral: "Mistral", deepseek: "DeepSeek", grok: "Grok", perplexity: "Perplexity", kimi: "Kimi", ergo: "Ergo" };
  for (const c of customSecList) primaryNameMap[c.key] = c.familyLabel || c.label || c.modelId;
  const effectiveDirector = enabledCore.length > 0
    ? (enabledCore.includes(director) ? director : enabledCore[0])
    : (secondaryKeys.includes(director) ? director : (secondaryKeys[0] || director));
  const directorName = primaryNameMap[effectiveDirector] || "Gemini";
  const corePeers = enabledCore.filter((k) => k !== effectiveDirector);
  const peers = [...corePeers, ...secondaryKeys.filter((k) => k !== effectiveDirector)];

  const maxAllowedRedTeam = Math.max(0, peers.length - 1);
  const redTeamPromptSignal = `${userPrompt || ""}${fileContext ? `\nattached workspace file ${fileContext.slice(0, 1200)}` : ""}`;
  const activeRedTeamKeys = (mode === "ask" && maxAllowedRedTeam > 0)
    ? (Array.isArray(resolvedRedTeamModels)
        ? resolvedRedTeamModels.filter((k) => peers.includes(k)).slice(0, maxAllowedRedTeam)
        : pickSynthesisRedTeamModels(peers, redTeamMode, redTeamModels, { tier2Set, tier3Set }, redTeamPromptSignal, customSecList))
    : [];
  const redTeamSet = new Set(activeRedTeamKeys);
  const activeRedTeamNames = activeRedTeamKeys.map((k) => primaryNameMap[k] || k);
  const constructivePeers = peers.filter((k) => !redTeamSet.has(k));
  const constructiveBuilderNames = [effectiveDirector, ...constructivePeers].map((k) => primaryNameMap[k] || k);

  const enabledPrimaryNames = enabledCore.map((k) => primaryNameMap[k] || k);
  const primaryLabel =
    enabledPrimaryNames.length <= 1
      ? (enabledPrimaryNames[0] || "the Primary Model")
      : enabledPrimaryNames.length === 2
        ? `the Primary Models (${enabledPrimaryNames[0]} and ${enabledPrimaryNames[1]})`
        : `the Primary Models (${enabledPrimaryNames.slice(0, -1).join(", ")}, and ${enabledPrimaryNames[enabledPrimaryNames.length - 1]})`;
  const otherCountWords = ["zero", "other", "other two", "other three"];
  const otherPrimaryCount = otherCountWords[Math.max(0, enabledCore.length - 1)] || `other ${enabledCore.length - 1}`;
  const hasSecondary = secondaryKeys.length > 0;
  const secNameMap = { mistral: "Mistral", deepseek: "DeepSeek", grok: "Grok", perplexity: "Perplexity", kimi: "Kimi", ergo: "Ergo" };
  const customRoleTags = {};
  for (const c of customSecList) {
    secNameMap[c.key] = c.familyLabel || c.label || c.modelId;
    customRoleTags[c.key] = c.note || "Specialist";
  }
  const tier2Names = tier2Keys.map((k) => secNameMap[k] || k);
  const tier3Names = tier3Keys.map((k) => secNameMap[k] || k);
  const secondaryNames = secondaryKeys.map((k) => secNameMap[k] || k);
  const secondarySet = new Set(["mistral", "deepseek", "grok", "perplexity", "kimi", "ergo", ...customSecList.map((c) => c.key)]);

  const roleTags = {
    mistral: "Continental European Historical, Literary & Philosophical Specialist",
    deepseek: "Independent Deep-Reasoning & Analytical Specialist",
    grok: "Candid Analytical & Public-Discourse Specialist",
    perplexity: "Live Web Fact-Check & Citation Scout",
    kimi: "Long-Manuscript & Coding Specialist",
    ergo: "Systems Engineering & Deep Reasoning Specialist",
    ...customRoleTags,
  };

  const formatPanelBlock = (results) => {
    const coreResults = results.filter((r) => !secondarySet.has(r.model));
    const t2Results = results.filter((r) => tier2Set.has(r.model));
    const t3Results = results.filter((r) => tier3Set.has(r.model));
    let block = coreResults
      .map((r) => `=== TIER I · PRIMARY MODEL: ${r.label}${redTeamSet.has(r.model) ? " [DESIGNATED RED TEAM / LEGALIZED SCOFFER]" : ""} ===\n${r.text}`)
      .join("\n\n");
    const redTeamRoleBadge = (mKey) => mKey === "perplexity"
      ? `MANDATORY EVIDENTIARY RED TEAM / LIVE-SOURCE AUDITOR · ${roleTags[mKey] || "Specialist"}`
      : `MANDATORY RED TEAM / LEGALIZED SCOFFER · ${roleTags[mKey] || "Specialist"}`;
    if (t2Results.length) {
      block +=
        "\n\n--- TIER II · SECONDARY MODELS (FAVORED SPECIALISTS — PRESUMPTIVE RELEVANCE ADVANTAGE) ---\n\n" +
        t2Results
          .map((r) => `=== TIER II · SECONDARY MODEL [key=${r.model}]: ${r.label} (${redTeamSet.has(r.model) ? redTeamRoleBadge(r.model) : `FAVORED SPECIALIST · ${roleTags[r.model] || "Specialist"}`}) ===\n${r.text}`)
          .join("\n\n");
    }
    if (t3Results.length) {
      block +=
        "\n\n--- TIER III · TERTIARY MODELS (SCANNED UNDER HEIGHTENED RELEVANCE SCRUTINY) ---\n\n" +
        t3Results
          .map((r) => `=== TIER III · TERTIARY MODEL [key=${r.model}]: ${r.label} (${redTeamSet.has(r.model) ? redTeamRoleBadge(r.model) : `HEIGHTENED SCRUTINY · ${roleTags[r.model] || "Specialist"}`}) ===\n${r.text}`)
          .join("\n\n");
    }
    return block;
  };

  const hasPerplexityOnRedTeam = redTeamSet.has("perplexity");
  const conceptualRedTeamNames = activeRedTeamKeys.filter((k) => k !== "perplexity").map((k) => primaryNameMap[k] || k);
  const redTeamDirectorRule = activeRedTeamNames.length
    ? `\n\nINNATE TWO-PRONGED RED TEAM RULE: For this Synthesis consultation, ${formatNaturalNameList(constructiveBuilderNames)} built the constructive synthesis while ${formatNaturalNameList(activeRedTeamNames)} served as the designated Red Team${hasPerplexityOnRedTeam && conceptualRedTeamNames.length ? ` (${formatNaturalNameList(conceptualRedTeamNames)} as conceptual "legalized ${conceptualRedTeamNames.length === 1 ? "scoffer" : "scoffers"}" stress-testing framing and hidden assumptions, paired with Perplexity as Live-Source & Evidentiary Fact-Check Auditor checking external reality, dates, attributions, and citations)` : (hasPerplexityOnRedTeam ? " (Perplexity serving as Live-Source & Evidentiary Fact-Check Auditor checking external reality, dates, attributions, and citations)" : ` ("legalized ${activeRedTeamNames.length === 1 ? "scoffer" : "scoffers"}" charged with stress-testing polite consensus, exposing hidden assumptions, and pressing the strongest counterarguments)`)}. Regardless of whether a Red Team model comes from Tier I, Tier II, or Tier III, engaging its Red Team audit is MANDATORY: directly confront and answer the sharpest conceptual objections${hasPerplexityOnRedTeam ? ", verify all factual claims, dates, editions, quotes, and scholarship against Perplexity's live-source evidentiary audit (correcting any shared LLM memory error and integrating verified citations)," : ""} and explain clearly where the core thesis holds up or must be qualified.`
    : "";

  const scrutinizedTertiaryKeys = tier3Keys.filter((k) => !(mode === "ask" && redTeamSet.has(k)));
  const scrutinizedTertiaryDescriptors = scrutinizedTertiaryKeys.map((k) => `${secNameMap[k] || k} [key=${k}]`);

  const tier2Clause = tier2Names.length
    ? `\n- TIER II — SECONDARY MODELS (${tier2Names.join(", ")}): Consulted with a PRESUMPTIVE RELEVANCE ADVANTAGE (slightly higher editorial weight). Whenever a Secondary Model adds something unique—a distinct angle, domain nuance, primary citation, or constructive counterpoint—include and credit its contribution.`
    : "";
  const tier3Clause = tier3Names.length
    ? `\n- TIER III — TERTIARY MODELS (${tier3Names.join(", ")}): Scanned as well, but under HEIGHTENED EDITORIAL SCRUTINY (no presumptive advantage). Aside from any Tertiary model explicitly serving as Red Team (which is mandatory), ONLY include or mention a Tertiary Model if its contribution rises to the SAME high level of relevance as a strong Secondary Model—for instance, surfacing a genuinely novel insight, decisive counterargument, missed flaw, or verifiable primary source not already covered by the Primary or Secondary models. If a Tertiary reply merely repeats points already covered, offers minor color, or returned an error, IGNORE it completely without any placeholder mention.`
    : "";
  const tertAuditInstruction = scrutinizedTertiaryKeys.length
    ? `\n- TERTIARY GATEKEEPER TAG (INTERNAL — MANDATORY FINAL LINE): On the very last line of your response, output an internal audit tag listing ONLY the exact key(s) from [${scrutinizedTertiaryKeys.join(", ")}] (${scrutinizedTertiaryDescriptors.join(", ")}) whose contributions cleared heightened scrutiny and earned inclusion in your synthesis (or "none" if none cleared the bar), formatted verbatim as: [[QUALIFIED_TERTIARY: key1, key2]] or [[QUALIFIED_TERTIARY: none]]. Do not add any prose after this tag.`
    : "";

  const secondaryRule = hasSecondary
    ? `\n\nTHREE-TIER RELEVANCE & SCRUTINY HIERARCHY:\n- TIER I — PRIMARY MODELS (${enabledPrimaryNames.join(", ") || directorName}): Literally primary—${primaryLabel} anchor the core response and have their individual stances represented.${tier2Clause}${tier3Clause}${tertAuditInstruction}`
    : "";

  const directorVoiceRule = `\n\nIMPORTANT DIRECTOR ROLE: You are ${directorName}, acting as BOTH an independent thinker and the Director of ${primaryLabel}. Do NOT act as a faceless neutral moderator who only summarizes the ${otherPrimaryCount} primary AIs. Structure your reply so that:\n1. First, ${primaryLabel} do the heavy lifting: deliver the substantive synthesis and consensus points shared across them.\n2. Then, in a clearly labeled section (e.g., "Where Each Primary AI Stands"), explicitly give ${directorName}'s OWN particular read, original emphasis, or independent argument alongside where each of the ${otherPrimaryCount} primary AIs diverges or adds a distinct angle—so the user can clearly see ${directorName}'s own voice as well as the others.${redTeamDirectorRule}${secondaryRule}`;

  const secNoteStyle = isExhaustive
    ? "Be thorough where your special lens genuinely adds insight, and concise if it only partially applies"
    : "Keep it sharp, focused, and concise (around 150-300 words)";

  const secondaryPrompts = {
    mistral: `You are being consulted as a specialist appendix for your Continental European historical, philosophical, literary, and multilingual perspective. Do NOT duplicate a generic summary—focus strictly on distinct European intellectual, historical, cultural, literary, or linguistic nuances and counterpoints that enrich or challenge standard Anglo-American framing. If the topic genuinely has little dimension where that lens adds distinct value, keep your note to 2-3 crisp sentences. ${secNoteStyle}:${lengthNote}\n\n${fullTask}`,
    deepseek: `You are being consulted as a specialist appendix for your own independent reasoning, analytical rigor, and fresh perspective. Answer naturally in your own voice without adopting any prescribed cultural persona or self-consciously framing your reply as a "non-Western lens." Do NOT duplicate a generic summary—focus strictly on substantive insights, overlooked nuances, structural distinctions, or historical, philosophical, literary, or technical angles that add genuine value beyond a standard overview. If you have nothing genuinely distinct to add beyond the obvious, keep your note to 2-3 crisp sentences. ${secNoteStyle}:${lengthNote}\n\n${fullTask}`,
    grok: `You are being consulted as a specialist appendix for your candid, independent analytical judgment and live public-discourse insight. Give your sharpest honest assessment in your own natural voice: agree where the strongest evidence points, refine where standard framing misses real-world nuance, push back only where a premise genuinely fails, and note any public-discourse or cultural dimension only when it naturally applies. Do NOT manufacture contrarian opposition for its own sake and do NOT write a generic summary. ${secNoteStyle}:${lengthNote}\n\n${fullTask}`,
    perplexity: `You are being consulted as a specialist appendix as a live web-grounded fact-checker and bibliography/citation scout. Verify key historical dates, primary texts, editions, attributions, or recent scholarship relevant to the user's question, and supply concrete verifiable sources/URLs. Flag any common myths or easy-to-hallucinate details. Keep it tight, factual, and source-backed:${lengthNote}\n\n${fullTask}`,
    kimi: `You are being consulted as a specialist appendix for deep long-document structural synthesis and technical/app-building rigor. Focus strictly on subtle structural patterns, cross-textual connections, or architectural/coding insights that other models might miss. If the topic doesn't call for long-text synthesis or technical depth, keep your note to 2-3 crisp sentences. ${secNoteStyle}:${lengthNote}\n\n${fullTask}`,
    ergo: `You are being consulted as a specialist appendix for rigorous systems engineering, app-building architecture, and structured logical verification. Focus strictly on concrete technical edge cases, implementation architecture, or formal logical gaps. If the topic is purely literary, historical, or non-technical, keep your note to 2-3 crisp sentences. ${secNoteStyle}:${lengthNote}\n\n${fullTask}`,
  };
  for (const c of customSecList) {
    const lens = c.note
      ? `your designated specialty lens: ${c.note}`
      : `a distinct, non-redundant perspective, overlooked detail, or analytical counterpoint that complements the Primary Models`;
    secondaryPrompts[c.key] = `You are being consulted as a specialist appendix (${c.familyLabel || c.label || c.modelId}) for ${lens}. Do NOT duplicate a generic summary—focus strictly on what adds genuine value beyond a standard answer. ${secNoteStyle}:${lengthNote}\n\n${fullTask}`;
  }

  const specialistHeaderSummary = [
    tier2Names.length ? `favored Secondary specialists (${tier2Names.join(", ")})` : "",
    tier3Names.length ? `high-scrutiny Tertiary scans (${tier3Names.join(", ")})` : "",
  ].filter(Boolean).join(" and ");

  if (mode === "debate") {
    const style = isExhaustive ? "Develop every argument thoroughly and at full length" : "Be crisp and direct";
    return {
      director: effectiveDirector,
      peers,
      tier2Keys,
      tier3Keys,
      peerPrompts: {
        codex: `You are part of the Primary AI debate team. Argue the strongest counterpoints, hidden risks, logic gaps, and practical edge cases on the following. ${style}:${lengthNote}\n\n${fullTask}`,
        claude: `You are part of the Primary AI debate team. Offer a sharp, nuanced perspective highlighting editorial, philosophical, strategic, or human trade-offs on the following. ${style}:${lengthNote}\n\n${fullTask}`,
        gemini: `You are part of the Primary AI debate team. Offer alternative framing, structural options, and overlooked creative angles on the following. ${style}:${lengthNote}\n\n${fullTask}`,
        ...secondaryPrompts,
      },
      synthPrompt: (results) =>
        `You are ${directorName} (Director) synthesizing a Debate led by ${primaryLabel}${hasSecondary ? ` with ${specialistHeaderSummary}` : ""}.\n\n${fullTask}\n\n${formatPanelBlock(results)}\n\nDeliver a clear synthesis with:\n1. Consensus points where the Primary Models agree\n2. Where each Primary AI stands—explicitly giving ${directorName}'s own particular position alongside the ${otherPrimaryCount} primary AIs' distinct arguments and disagreements\n3. Your recommended verdict and what would change your mind${hasSecondary ? "\n4. Specialist Notes—give Secondary Models presumptive relevance weight when they add something unique, and include a Tertiary Model ONLY if it clears heightened scrutiny with a Secondary-caliber insight (omit completely if none qualify)" : ""}${directorVoiceRule}${lengthNote}`,
    };
  }

  if (mode === "review") {
    const style = isExhaustive ? "Give an exhaustive, deeply reasoned analysis with full explanations and examples" : "Give concise, specific bullet points";
    return {
      director: effectiveDirector,
      peers,
      tier2Keys,
      tier3Keys,
      peerPrompts: {
        codex: `Review the following for logic gaps, factual or internal inconsistencies, weak arguments, and edge cases. ${style}:${lengthNote}\n\n${fullTask}`,
        claude: `Review the following for prose quality, voice, pacing, and editorial polish. ${style}:${lengthNote}\n\n${fullTask}`,
        gemini: `Review the following for overall structure, clarity, flow, and missed opportunities. ${style}:${lengthNote}\n\n${fullTask}`,
        ...secondaryPrompts,
      },
      synthPrompt: (results) =>
        `You are ${directorName} (Director) combining a Review led by ${primaryLabel}${hasSecondary ? ` with ${specialistHeaderSummary}` : ""}.\n\n${fullTask}\n\n${formatPanelBlock(results)}\n\nCombine the Primary Models' perspectives into ONE prioritized revision list from highest impact to lowest, then clearly note where each Primary AI—explicitly including ${directorName}'s own editorial read—diverged or pushed harder, weaving in unique Secondary notes and any Tertiary note that clears heightened scrutiny.${directorVoiceRule}${lengthNote}`,
    };
  }

  if (mode === "brainstorm") {
    const style = isExhaustive ? "Develop each idea in rich, thorough detail" : "Keep each to 1-2 sentences";
    return {
      director: effectiveDirector,
      peers,
      tier2Keys,
      tier3Keys,
      peerPrompts: {
        codex: `Generate 5 sharp, practical, or unconventional ideas for the following. ${style}:${lengthNote}\n\n${fullTask}`,
        claude: `Generate 5 witty, resonant, or finely crafted ideas for the following. ${style}:${lengthNote}\n\n${fullTask}`,
        gemini: `Generate 5 imaginative, structural, or lateral-thinking ideas for the following. ${style}:${lengthNote}\n\n${fullTask}`,
        ...secondaryPrompts,
      },
      synthPrompt: (results) =>
        `You are ${directorName} (Director) synthesizing a Brainstorm led by ${primaryLabel}${hasSecondary ? ` with ${specialistHeaderSummary}` : ""}.\n\n${fullTask}\n\n${formatPanelBlock(results)}\n\nSynthesize the best shared themes from the Primary Models, explicitly highlight ${directorName}'s own original ideas alongside the ${otherPrimaryCount} primary AIs' standouts, weave in unique Secondary pitches and any Tertiary pitch that clears heightened scrutiny, and pick the Top 3 overall with why each works.${directorVoiceRule}${lengthNote}`,
    };
  }

  const contribStyle = isExhaustive
    ? "Provide an exhaustive, deeply reasoned, full-length contribution"
    : depth === "brief"
    ? "Provide the briefest complete contribution"
    : "Provide a clear, insightful contribution";

  const askPeerPrompts = {
    codex: `${contribStyle} focused on logic, precision, and accuracy for:${lengthNote}\n\n${fullTask}`,
    claude: `${contribStyle} focused on nuance, clarity, and philosophical/editorial depth for:${lengthNote}\n\n${fullTask}`,
    gemini: `${contribStyle} focused on structure, big-picture framing, and creative angles for:${lengthNote}\n\n${fullTask}`,
    ...secondaryPrompts,
  };
  // If all Primary peers were placed onto Red Team so a Secondary/Tertiary peer is serving as the required constructive co-builder alongside the Director, give it a full constructive co-builder prompt
  const hasConstructivePrimaryPeer = constructivePeers.some((k) => !secondarySet.has(k));
  if (!hasConstructivePrimaryPeer) {
    for (const cpKey of constructivePeers) {
      if (secondarySet.has(cpKey)) {
        const cpName = primaryNameMap[cpKey] || cpKey;
        askPeerPrompts[cpKey] = `${contribStyle} as ${cpName}, serving alongside ${directorName} as a core constructive Synthesis co-builder on this prompt (while the rest of the panel acts as Red Team). Build a rigorous, well-structured, comprehensive positive analysis:${lengthNote}\n\n${fullTask}`;
      }
    }
  }
  for (const rtKey of activeRedTeamKeys) {
    const rtName = primaryNameMap[rtKey] || rtKey;
    if (rtKey === "perplexity") {
      const pxRtStyle = isExhaustive
        ? "Conduct a thorough, exhaustive evidentiary audit with complete citations and primary-source verification"
        : "Keep it tight, surgical, and source-backed (around 160-320 words)";
      askPeerPrompts[rtKey] = `For this Synthesis consultation, you (Perplexity) have been designated as the panel's EVIDENTIARY RED TEAM ("Live-Source & Fact-Check Auditor"). Unlike the parametric LLMs building the synthesis from training memory, your job is to audit the question and conventional LLM wisdom against live web retrieval, primary sources, verifiable dates, editions, attributions, empirical statistics, and recent scholarship. Focus strictly on: (1) catching shared LLM myths, misattributed quotes, wrong dates/editions, outdated figures, or superseded claims that a panel of LLMs is likely to repeat uncritically, (2) surfacing hard empirical counter-evidence, disputed scholarship, or recent real-world developments that complicate or overturn a neat consensus, and (3) supplying concrete, verifiable citations and URLs that the Director MUST reckon with. Do NOT manufacture theatrical contrarianism on purely fictional, creative, or abstract prompts—if there are no external facts to debunk, state that cleanly in 2-3 crisp sentences and note only any real-world historical, technical, or bibliographical anchor the synthesis must get right. ${pxRtStyle}:${lengthNote}\n\n${fullTask}`;
    } else if (!secondarySet.has(rtKey)) {
      askPeerPrompts[rtKey] = `${contribStyle} as ${rtName}, while ALSO serving for this Synthesis consultation as a designated RED TEAM ("Legalized Scoffer"). Alongside your substantive primary analysis, explicitly challenge polite consensus: expose fragile assumptions, unexamined sacred cows, steelmanned counterarguments, overlooked historical or empirical counter-evidence, and real-world failure modes so the Director cannot settle for a complacent answer:${lengthNote}\n\n${fullTask}`;
    } else {
      const rtStyle = isExhaustive
        ? "Develop your Red Team stress-test thoroughly and rigorously at full length"
        : "Keep it sharp, incisive, and high-signal (around 180-340 words)";
      askPeerPrompts[rtKey] = `For this Synthesis consultation, you (${rtName}) have been designated as part of the panel's RED TEAM ("Legalized Scoffer"). Your job is NOT to write a generic overview or nod along with conventional wisdom—it is to pressure-test what a polite consensus is most likely to get wrong, gloss over, or take for granted. Strike straight at hidden assumptions, sacred cows, fragile inferences, overlooked counter-evidence, and the strongest public or scholarly counterarguments (without manufacturing theatrical contrarianism where a fact is indisputable—aim for the sharpest honest dissent and stress-test). ${rtStyle}:${lengthNote}\n\n${fullTask}`;
    }
  }

  return {
    director: effectiveDirector,
    peers,
    tier2Keys,
    tier3Keys,
    redTeamModels: activeRedTeamKeys,
    peerPrompts: askPeerPrompts,
    synthPrompt: (results) =>
      `You are ${directorName} (Director) answering the user's message with ${primaryLabel} as the primary core${hasSecondary ? ` alongside ${specialistHeaderSummary}` : ""}.\n\n${fullTask}\n\n${formatPanelBlock(results)}\n\nDeliver a cohesive response that first lays out the core synthesis built by ${formatNaturalNameList(constructiveBuilderNames)}, directly tests that thesis against the strongest Red Team counterarguments${activeRedTeamNames.length ? ` raised by ${formatNaturalNameList(activeRedTeamNames)}` : ""}, and then explicitly gives ${directorName}'s own particular take alongside where the other participating AIs diverge or add distinct angles.${directorVoiceRule}${lengthNote}`,
  };
}

function getNetworkAddresses() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of list || []) {
      if (info.family === "IPv4" && !info.internal) {
        ips.push({ iface: name, ip: info.address });
      }
    }
  }
  return ips;
}

let activeRuns = 0;
let pendingRestart = false;
const cancelledChats = new Set();
const cancelledClientRunIds = new Set();
const stoppedForProgressChats = new Set();
const activeRunningChats = new Set();
const activeRunMeta = new Map();
const activeRunControllers = new Map();
const activeRunLiveState = new Map();

function buildStoppedProgressAssistantMessage({
  chat,
  run,
  liveState,
  clientPartialPeers,
}) {
  const nowIso = new Date().toISOString();
  const mode = (liveState && liveState.mode) || (run && run.mode) || "ask";
  const depth = (liveState && liveState.depth) || (run && run.depth) || "auto";
  const scope = (liveState && liveState.scope) || (run && run.scope) || "all3";
  const submodels = (liveState && liveState.submodels) || (run && run.submodels) || {};
  const files = (liveState && liveState.files) || (run && run.files) || [];
  const billingSource = (liveState && liveState.billingSource) || "host";
  const elapsedMs = (liveState && liveState.runStartedAt) ? Math.max(0, Date.now() - liveState.runStartedAt) : 0;
  const customList = Array.isArray(run && run.customSecondaries) ? run.customSecondaries : [];
  const customSecMap = { ...((liveState && liveState.customSecMap) || {}) };
  for (const c of customList) {
    if (c && c.key && c.modelId) customSecMap[c.key] = c;
  }
  const secSet = new Set(["mistral", "deepseek", "grok", "perplexity", "kimi", "ergo", ...Object.keys(customSecMap)]);
  const prettyName = (p) => {
    if (customSecMap[p]) return customSecMap[p].label || customSecMap[p].modelId;
    const names = { gemini: "Gemini", claude: "Claude", codex: "ChatGPT", mistral: "Mistral", deepseek: "DeepSeek", grok: "Grok", perplexity: "Perplexity", kimi: "Kimi", ergo: "Amazon Ergo" };
    const sub = resolveSubmodel(p, submodels[p]);
    return `${names[p] || p} · ${sub.label}`;
  };

  const droppedSet = (liveState && liveState.droppedModels instanceof Set)
    ? liveState.droppedModels
    : new Set(Array.isArray(run && run.droppedModels) ? run.droppedModels : []);
  const mergedPeers = {};
  const ingestPeerMap = (srcMap) => {
    if (!srcMap || typeof srcMap !== "object") return;
    for (const [k, v] of Object.entries(srcMap)) {
      if (droppedSet.has(k)) continue;
      if (!v || typeof v !== "object" || v.droppedByUser) continue;
      const txt = typeof v.text === "string" ? stripMediaTags(v.text).trim() : "";
      if (!txt && !v.ok) continue;
      const prev = mergedPeers[k];
      if (!prev || (txt.length > (prev.text || "").length) || (v.ok && !v.partial && prev.partial)) {
        mergedPeers[k] = {
          ok: true,
          partial: Boolean(v.partial),
          model: v.model || k,
          submodel: v.submodel || undefined,
          submodelKey: v.submodelKey || submodels[k] || undefined,
          label: v.label || prettyName(k),
          elapsedMs: v.elapsedMs || elapsedMs,
          text: txt,
        };
      }
    }
  };
  ingestPeerMap(clientPartialPeers);
  ingestPeerMap(run && run.completedPeers);
  ingestPeerMap(liveState && liveState.livePartials);
  ingestPeerMap(liveState && liveState.completedMap);

  const liveDir = liveState && liveState.liveDirector;
  const liveDirText = liveDir && typeof liveDir.text === "string" ? stripMediaTags(liveDir.text).trim() : "";

  if (scope !== "all3") {
    const soloLabel = (liveDir && liveDir.label) || (mergedPeers[scope] && mergedPeers[scope].label) || prettyName(scope);
    const rawBody = liveDirText || (mergedPeers[scope] && mergedPeers[scope].text) || "";
    const bodyWithNote = rawBody
      ? `${rawBody}

*(Stopped early — showing current progress.)*`
      : `*(Stopped early before ${soloLabel} produced output.)*`;
    return {
      id: crypto.randomUUID(),
      role: "assistant",
      mode,
      depth,
      scope,
      director: scope,
      directorLabel: soloLabel,
      billingSource,
      essayTitle: "",
      essaySubtitle: "",
      text: bodyWithNote,
      ok: true,
      stoppedEarly: true,
      panelists: [],
      ensemble: {
        scope,
        director: scope,
        directorLabel: soloLabel,
        models: [scope],
        labels: [soloLabel],
        includeGemini: scope === "gemini",
        includeClaude: scope === "claude",
        includeCodex: scope === "codex",
        includeMistral: scope === "mistral",
        includeDeepSeek: scope === "deepseek",
        includeGrok: scope === "grok",
        includePerplexity: scope === "perplexity",
        includeKimi: scope === "kimi",
        includeErgo: scope === "ergo",
        customSecondaryKeys: customSecMap[scope] ? [scope] : [],
        customSecondaries: customSecMap[scope] ? [{ ...customSecMap[scope] }] : [],
        submodels: { ...submodels },
      },
      taskHistory: {
        mode,
        depth,
        fileCount: Array.isArray(files) ? files.length : 0,
        totalElapsedMs: elapsedMs,
        director: { key: scope, label: soloLabel, role: "solo", phase: "done", elapsedMs },
        models: [],
      },
      timestamp: nowIso,
    };
  }

  const isSophistStop = mode === "sophist";
  const dirRoleWord = isSophistStop ? "First Speaker" : "Director";
  const dirKey = (liveDir && liveDir.key) || (liveState && liveState.director) || (run && run.director) || "gemini";
  const dirLabel = (liveDir && liveDir.label) || `${prettyName(dirKey)} (${dirRoleWord})`;
  const plannedPeers = Array.isArray(liveState && liveState.plannedPeers)
    ? liveState.plannedPeers
    : Object.keys(mergedPeers);
  const allPeerKeys = [...new Set([...plannedPeers, ...Object.keys(mergedPeers)])].filter((k) => k && k !== dirKey);
  const respondingPeers = allPeerKeys.map((k) => mergedPeers[k]).filter((r) => r && r.text);

  let essayTitle = "";
  let essaySubtitle = "";
  let mainText = "";
  const sState = (liveState && liveState.sophistState) || (run && run.sophistState) || null;
  if (isSophistStop && (sState || liveDirText || respondingPeers.length > 0)) {
    const cleanHeadingText = (raw) => {
      let t = stripMediaTags(String(raw || "")).trim();
      const hm = t.match(/^\s*#\s+([^\n#][^\n]*)\s*(?:\n+|$)/);
      if (hm) {
        if (!essayTitle && depth !== "brief") {
          const full = hm[1].trim().replace(/^\*\*(.+)\*\*$/, "$1").replace(/^["“”]+|["“”]+$/g, "").trim();
          const cIdx = full.indexOf(": ");
          if (cIdx >= 3 && full.length - cIdx - 2 >= 3) {
            essayTitle = full.slice(0, cIdx).trim();
            essaySubtitle = full.slice(cIdx + 2).trim();
          } else {
            essayTitle = full;
          }
        }
        t = t.slice(hm[0].length).trim();
      }
      return t;
    };
    const openerCleanLbl = String(dirLabel).replace(/\s*\((?:First Speaker|Director)[^)]*\)\s*$/i, "").trim() || prettyName(dirKey);
    const roundsOut = [];
    const r1Txt = (sState && sState.round1 && sState.round1.text) ? cleanHeadingText(sState.round1.text) : (!sState?.round1 && liveDirText ? cleanHeadingText(liveDirText) : "");
    if (r1Txt) {
      roundsOut.push(`## Round I — Opening Case\n\n### ${openerCleanLbl} *(First Speaker)*${(!sState?.round1 && liveDirText) ? " *(partial)*" : ""}\n\n${r1Txt}`);
    }
    const r2Entries = [];
    for (const k of allPeerKeys) {
      const savedR2 = sState && sState.round2 && sState.round2[k];
      const liveP = !savedR2 && (!sState || !sState.round3) ? mergedPeers[k] : null;
      const item = (savedR2 && savedR2.text) ? savedR2 : liveP;
      if (item && item.text) {
        r2Entries.push(`### ${item.label || prettyName(k)}${item.partial ? " *(partial)*" : ""}\n\n${cleanHeadingText(item.text)}`);
      }
    }
    if (r2Entries.length) {
      roundsOut.push(`## Round II — Disproof & Contrary Cases\n\n${r2Entries.join("\n\n")}`);
    }
    const r3Txt = (sState && sState.round3 && sState.round3.text)
      ? cleanHeadingText(sState.round3.text)
      : (sState && sState.round1 && !sState.round3 && liveDirText ? cleanHeadingText(liveDirText) : "");
    if (r3Txt) {
      roundsOut.push(`## Round III — First Speaker’s Rejoinder\n\n### ${openerCleanLbl} *(First Speaker)*${(!sState?.round3 && liveDirText) ? " *(partial)*" : ""}\n\n${r3Txt}`);
    }
    const r4Entries = [];
    if (sState && (sState.round3 || (sState.round4 && Object.keys(sState.round4).length))) {
      for (const k of allPeerKeys) {
        const savedR4 = sState.round4 && sState.round4[k];
        const liveP4 = (!savedR4 && sState.round3 && liveState?.livePartials?.[k]) ? liveState.livePartials[k] : null;
        const item = (savedR4 && savedR4.text) ? savedR4 : liveP4;
        if (item && item.text) {
          r4Entries.push(`### ${item.label || prettyName(k)}${item.partial ? " *(partial)*" : ""}\n\n${cleanHeadingText(item.text)}`);
        }
      }
    }
    if (r4Entries.length) {
      roundsOut.push(`## Round IV — Closing Counter-Rebuttals\n\n${r4Entries.join("\n\n")}`);
    }
    mainText = roundsOut.length
      ? `${roundsOut.join("\n\n")}\n\n*(Stopped early — showing Sophist clash progress captured so far.)*`
      : `*(Stopped early before any model produced output.)*`;
  } else if (liveDirText) {
    const m = liveDirText.match(/^\s*#\s+([^\n#][^\n]*)\s*(?:\n+|$)/);
    if (m && depth !== "brief") {
      const full = m[1].trim().replace(/^\*\*(.+)\*\*$/, "$1").trim();
      const cIdx = full.indexOf(": ");
      if (cIdx >= 3 && full.length - cIdx - 2 >= 3) {
        essayTitle = full.slice(0, cIdx).trim();
        essaySubtitle = full.slice(cIdx + 2).trim();
      } else {
        essayTitle = full;
      }
      mainText = `${liveDirText.slice(m[0].length).trim()}

*(Stopped early — showing synthesis and model progress captured so far.)*`;
    } else {
      mainText = `${liveDirText}

*(Stopped early — showing synthesis and model progress captured so far.)*`;
    }
  } else if (respondingPeers.length > 0) {
    const countNote = `*Stopped early — showing current progress from ${respondingPeers.length} ${respondingPeers.length === 1 ? "model" : "models"} captured so far.*`;
    const sections = respondingPeers.map((r) => {
      const tag = r.partial ? " *(partial)*" : "";
      return `## ${r.label}${tag}

${r.text}`;
    });
    mainText = `${countNote}

${sections.join("\n\n---\n\n")}`;
  } else {
    mainText = `*(Stopped early before any model produced output.)*`;
  }

  const involvedSet = new Set([dirKey, ...respondingPeers.map((r) => r.model)]);
  return {
    id: crypto.randomUUID(),
    role: "assistant",
    mode,
    depth,
    scope: "all3",
    director: dirKey,
    directorLabel: dirLabel,
    billingSource,
    essayTitle,
    essaySubtitle,
    text: mainText,
    ok: true,
    stoppedEarly: true,
    panelists: respondingPeers,
    ensemble: {
      scope: "all3",
      director: dirKey,
      directorLabel: dirLabel,
      models: [...involvedSet],
      labels: [dirLabel, ...respondingPeers.map((r) => r.label)],
      includeGemini: involvedSet.has("gemini") || Boolean(run && run.includeGemini),
      includeClaude: involvedSet.has("claude") || Boolean(run && run.includeClaude),
      includeCodex: involvedSet.has("codex") || Boolean(run && run.includeCodex),
      includeMistral: involvedSet.has("mistral"),
      includeDeepSeek: involvedSet.has("deepseek"),
      includeGrok: involvedSet.has("grok"),
      includePerplexity: involvedSet.has("perplexity"),
      includeKimi: involvedSet.has("kimi"),
      includeErgo: involvedSet.has("ergo"),
      customSecondaryKeys: Object.keys(customSecMap).filter((k) => involvedSet.has(k)),
      customSecondaries: Object.values(customSecMap).filter((c) => c && involvedSet.has(c.key)),
      submodels: { ...submodels },
    },
    taskHistory: {
      mode,
      depth,
      fileCount: Array.isArray(files) ? files.length : 0,
      totalElapsedMs: elapsedMs,
      director: { key: dirKey, label: dirLabel, role: "director", phase: "done", elapsedMs },
      models: allPeerKeys.map((k) => {
        const p = mergedPeers[k];
        if (p && p.text) {
          return {
            key: k,
            label: p.label,
            role: secSet.has(k) ? "secondary" : "primary",
            status: "done",
            partial: Boolean(p.partial),
            elapsedMs: p.elapsedMs || elapsedMs,
          };
        }
        return {
          key: k,
          label: prettyName(k),
          role: secSet.has(k) ? "secondary" : "primary",
          status: droppedSet.has(k) ? "dropped" : "stopped",
          elapsedMs,
        };
      }),
    },
    timestamp: nowIso,
  };
}

function isNetworkError(text) {
  const str = String(text || "");
  // An HTTP status error from the provider proves the internet connection is live.
  if (/returned an error \(\d{3}\):/i.test(str)) return false;
  return /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|fetch failed|getaddrinfo|could not resolve host|socket hang up|network error|connection error|unable to connect|ERR_INTERNET_DISCONNECTED/i.test(
    str
  );
}

function saveChatPending(chatId, updater, user = null) {
  if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) return null;
  const s = loadStore(user);
  if (s.deletedIds?.chats?.[chatId]) return null;
  const c = s.chats.find((x) => x.id === chatId);
  if (!c || !c.pendingRun) return null;
  if (c.pendingRun.clientRunId && cancelledClientRunIds.has(c.pendingRun.clientRunId)) return null;
  updater(c);
  c.updatedAt = new Date().toISOString();
  saveStore(s, user);
  return { store: s, chat: c };
}

async function executeRunWithCheckpoints(chatId, res, user = null, authCtx = null) {
  const runAuthCtx = authCtx || resolveAuthRunContext(user);
  if (!runAuthCtx.ok) {
    sendJson(res, runAuthCtx.status || 403, { error: runAuthCtx.error, code: runAuthCtx.code || "" });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const persistTaskSnapshotToPending = (snap) => {
    if (!snap) return;
    try {
      saveChatPending(chatId, (c) => {
        if (c && c.pendingRun) {
          c.pendingRun.taskSnapshot = JSON.parse(JSON.stringify(snap));
          if (!c.pendingRun.startedAt) c.pendingRun.startedAt = runStartedAt;
        }
      }, user);
    } catch {}
  };

  const emit = (event, data) => {
    const meta = activeRunMeta.get(chatId);
    if (meta) {
      meta.lastActivityAt = Date.now();
      if (event === "plan" && data) {
        meta.taskSnapshot = {
          mode: data.mode || "ask",
          depth: data.depth || "auto",
          fileCount: Number(data.fileCount || 0),
          director: data.director ? { ...data.director, phase: data.director.phase || "coordinator" } : null,
          models: Array.isArray(data.models) ? data.models.map((m) => ({ ...m })) : [],
          step: meta.stage || "Analyzing your prompt…",
        };
        meta.totalPeers = meta.taskSnapshot.models.length;
        meta.completedPeers = meta.taskSnapshot.models.filter((m) => m.status === "done").length;
        persistTaskSnapshotToPending(meta.taskSnapshot);
      } else if (event === "status" && data && data.step) {
        meta.stage = String(data.step);
        if (meta.taskSnapshot) meta.taskSnapshot.step = meta.stage;
      } else if (event === "model_fallback" && data && data.model && meta.taskSnapshot) {
        if ((data.role === "director" || data.role === "solo") && meta.taskSnapshot.director && meta.taskSnapshot.director.key === data.model) {
          if (data.label) meta.taskSnapshot.director.label = data.label;
        } else {
          const found = meta.taskSnapshot.models.find((m) => m.key === data.model);
          if (found) {
            if (data.label) found.label = data.label;
            found.status = "waiting";
          }
        }
        if (data.step) {
          meta.stage = String(data.step);
          meta.taskSnapshot.step = meta.stage;
        }
      } else if (event === "peer" && data && data.model) {
        if (meta.taskSnapshot) {
          const found = meta.taskSnapshot.models.find((m) => m.key === data.model);
          if (found) {
            if (data.label) found.label = data.label;
            found.status = data.droppedByUser
              ? "dropped"
              : (data.bootedForTimeout ? "booted" : (data.ok === false ? "error" : "done"));
            found.partial = Boolean(data.partial);
            found.bootLimitSec = Number(data.bootLimitSec || 0);
            found.elapsedMs = Number(data.elapsedMs || 0);
          }
          const activeM = meta.taskSnapshot.models.filter((m) => m.status !== "dropped");
          meta.totalPeers = activeM.length;
          meta.completedPeers = activeM.filter((m) => m.status === "done").length;
          if (data.label) {
            meta.stage = data.ok === false
              ? (data.droppedByUser ? `${data.label} dropped — continuing…` : `${data.label} returned an error.`)
              : `${data.label} finished (${Math.round((data.elapsedMs || 0) / 1000)}s) — done and saved.`;
            meta.taskSnapshot.step = meta.stage;
          }
          persistTaskSnapshotToPending(meta.taskSnapshot);
        }
      } else if (event === "model_dropped" && data && data.model && meta.taskSnapshot) {
        const foundPeer = meta.taskSnapshot.models.find((m) => m.key === data.model);
        if (foundPeer) foundPeer.status = "dropped";
        if (data.nextDirector && meta.taskSnapshot.director && meta.taskSnapshot.director.key === data.model) {
          meta.taskSnapshot.director.key = data.nextDirector.key;
          meta.taskSnapshot.director.label = data.nextDirector.label;
          meta.taskSnapshot.models = meta.taskSnapshot.models.filter((m) => m.key !== data.nextDirector.key);
        }
        if (data.step) {
          meta.stage = String(data.step);
          meta.taskSnapshot.step = meta.stage;
        }
        persistTaskSnapshotToPending(meta.taskSnapshot);
      } else if (event === "synth_start" && data) {
        const stepTxt = data.step || `${data.directorLabel || "Director"} is synthesizing…`;
        meta.stage = stepTxt;
        if (meta.taskSnapshot) {
          if (data.directorKey) {
            meta.taskSnapshot.models = meta.taskSnapshot.models.filter((m) => m.key !== data.directorKey);
          }
          if (meta.taskSnapshot.director) {
            if (data.directorKey) meta.taskSnapshot.director.key = data.directorKey;
            if (data.directorLabel) meta.taskSnapshot.director.label = data.directorLabel;
            meta.taskSnapshot.director.phase = "synthesizing";
          }
          meta.taskSnapshot.step = stepTxt;
          persistTaskSnapshotToPending(meta.taskSnapshot);
        }
      } else if (event === "peer_start" && data && Array.isArray(data.peers)) {
        meta.totalPeers = data.peers.length;
      } else if (event === "peer_done") {
        meta.completedPeers = (meta.completedPeers || 0) + 1;
        if (data && data.label) meta.stage = `${data.label} finished`;
      } else if (event === "director_start") {
        meta.stage = "Director synthesizing final reply…";
      } else if (event === "media_start") {
        meta.stage = "Generating media…";
      }
    }
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {}
  };

  stoppedForProgressChats.delete(chatId);
  const runAbortController = new AbortController();
  activeRunControllers.set(chatId, runAbortController);
  activeRunningChats.add(chatId);
  const runStartedAt = Date.now();
  activeRunMeta.set(chatId, {
    startedAt: runStartedAt,
    lastActivityAt: runStartedAt,
    stage: "Starting team run…",
    completedPeers: 0,
    totalPeers: 0,
    taskSnapshot: null,
  });
  activeRuns += 1;
  try {
    const initialStore = loadStore(user);
    const chat = initialStore.chats.find((c) => c.id === chatId);
    if (!chat || !chat.pendingRun || cancelledChats.has(chatId) || (chat.pendingRun.clientRunId && cancelledClientRunIds.has(chat.pendingRun.clientRunId))) {
      if (!cancelledChats.has(chatId)) emit("done", { chatId, error: "No pending run found." });
      if (!res.writableEnded) res.end();
      return;
    }

    const run = chat.pendingRun;
    const disabledSet = resolveEffectiveDisabledSet(user, loadSettings(), {
      disabledModels: Array.isArray(run.disabledModels) ? run.disabledModels : undefined,
      submodels: run.submodels,
      skipPersist: true,
    });
    runAuthCtx.disabledModels = disabledSet;
    const { mode, depth, submodels, prompt, files, redTeamMode = "auto", redTeamModels = [], disableAutoMedia = false } = run;
    const includeGemini = !disabledSet.has("gemini") && (run.includeGemini !== false);
    const includeClaude = !disabledSet.has("claude") && (run.includeClaude !== false);
    const includeCodex = !disabledSet.has("codex") && (run.includeCodex !== false);
    const includeMistral = !disabledSet.has("mistral") && Boolean(run.includeMistral);
    const includeDeepSeek = !disabledSet.has("deepseek") && Boolean(run.includeDeepSeek);
    const includeGrok = !disabledSet.has("grok") && Boolean(run.includeGrok);
    const includePerplexity = !disabledSet.has("perplexity") && Boolean(run.includePerplexity);
    const includeKimi = !disabledSet.has("kimi") && Boolean(run.includeKimi);
    const includeErgo = !disabledSet.has("ergo") && Boolean(run.includeErgo);
    const customSecondaries = (Array.isArray(run.customSecondaries) ? run.customSecondaries : []).filter((c) => c && c.key && !disabledSet.has(c.key));
    const scope = (mode === "sophist" || mode === "games")
      ? "all3"
      : ((run.scope && run.scope !== "all3" && disabledSet.has(run.scope)) ? "all3" : (run.scope || "all3"));
    const rawRequestedLead = (mode === "sophist" && run.scope && run.scope !== "all3" && !disabledSet.has(run.scope))
      ? run.scope
      : (run.director || "gemini");
    const director = disabledSet.has(rawRequestedLead)
      ? (["gemini", "codex", "claude"].find((k) => !disabledSet.has(k)) || rawRequestedLead || "gemini")
      : rawRequestedLead;
    const customSecMap = {};
    for (const c of (Array.isArray(customSecondaries) ? customSecondaries : [])) {
      if (c && c.key && c.modelId) customSecMap[c.key] = c;
    }
    const isExhaustive = depth === "exhaustive";
    const isBrief = depth === "brief";
    // Exhaustive: NO app-mandated timeout or stall limits of any kind (0 = unlimited; only model/provider limits apply).
    // Auto: Dynamic data-volume zero-response boot (6m minimum floor up to 15m for full manuscripts).
    // Brief: Strict 90s-240s timetable prioritizing speed and efficiency.
    const timeoutSec = isExhaustive ? 0 : isBrief ? 90 : 900;

    const prettyProviderName = (p) => {
      if (customSecMap[p]) {
        const c = customSecMap[p];
        if (c.familyLabel && c.variantLabel) return `${c.familyLabel} · ${c.variantLabel}`;
        return parseSecondaryModelParts(c.modelId, c.label || "").fullLabel;
      }
      const names = { gemini: "Gemini", claude: "Claude", codex: "ChatGPT", mistral: "Mistral", deepseek: "DeepSeek", grok: "Grok", perplexity: "Perplexity", kimi: "Kimi", ergo: "Ergo" };
      const sub = resolveSubmodel(p, submodels[p]);
      return `${names[p] || p} · ${sub.label}`;
    };

    const runModelWithPrimaryGuard = async (mKey, mPrompt, mSub, mTimeoutSec, mAuthCtx, mImages, mCustom, mOpts) => {
      const effDepth = String(mOpts?.depth || depth || "").toLowerCase();
      const isExhaustiveRun = effDepth === "exhaustive";
      const imgCount = Array.isArray(mImages) ? mImages.length : 0;
      const zeroRespSec = isExhaustiveRun ? 0 : computeDynamicPrimaryZeroResponseSeconds(mPrompt, imgCount, mOpts);
      const effTimeout = isExhaustiveRun
        ? 0
        : (Number(mTimeoutSec) > 0 ? Math.max(Number(mTimeoutSec), zeroRespSec) : zeroRespSec);

      let lastProgressEmitAt = 0;
      const modelStartAt = Date.now();
      const roleForLive = String(mOpts?.role || "primary");
      const leadRoleTag = mode === "sophist" ? "First Speaker" : "Director";
      const liveLabelInit = roleForLive === "director"
        ? `${prettyProviderName(mKey)} (${leadRoleTag})`
        : prettyProviderName(mKey);
      const liveInit = activeRunLiveState.get(chatId);
      if (liveInit && liveInit.droppedModels instanceof Set && liveInit.droppedModels.has(mKey)) {
        return {
          ok: false,
          droppedByUser: true,
          model: mKey,
          label: liveLabelInit,
          elapsedMs: 0,
          text: `${liveLabelInit} was dropped from this prompt.`,
        };
      }
      const modelAbortController = new AbortController();
      const onParentAbort = () => {
        try { modelAbortController.abort(runAbortController.signal.reason || "run_aborted"); } catch {}
      };
      if (runAbortController.signal.aborted) {
        onParentAbort();
      } else {
        runAbortController.signal.addEventListener("abort", onParentAbort, { once: true });
      }
      let resolveDropNow = null;
      const dropNowPromise = new Promise((resolve) => {
        resolveDropNow = () => resolve({
          ok: false,
          droppedByUser: true,
          model: mKey,
          label: liveLabelInit,
          elapsedMs: Date.now() - modelStartAt,
          text: `${liveLabelInit} was dropped from this prompt.`,
        });
      });
      if (liveInit) {
        liveInit.modelControllers.set(mKey, modelAbortController);
        liveInit.dropTriggers.set(mKey, resolveDropNow);
      }
      const isModelDroppedNow = () => Boolean(activeRunLiveState.get(chatId)?.droppedModels?.has(mKey));
      const mergedOpts = {
        ...(mOpts || {}),
        depth: effDepth || depth,
        primaryZeroRespSec: zeroRespSec,
        disabledModels: disabledSet,
        abortSignal: modelAbortController.signal,
        isCancelled: () => cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId) || runAbortController.signal.aborted || modelAbortController.signal.aborted || isModelDroppedNow(),
        onPartialProgress: (accText, hasVisible) => {
          if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId) || isModelDroppedNow()) return;
          const live = activeRunLiveState.get(chatId);
          const cleanTxt = typeof accText === "string" ? accText : "";
          if (live && hasVisible && cleanTxt.trim().length > 0) {
            const elapsed = Date.now() - modelStartAt;
            if (roleForLive === "director" || roleForLive === "solo") {
              live.liveDirector = {
                key: mKey,
                label: live.liveDirector?.label || liveLabelInit,
                role: roleForLive,
                text: cleanTxt,
                elapsedMs: elapsed,
              };
            } else {
              live.livePartials[mKey] = {
                ok: true,
                partial: true,
                model: mKey,
                submodelKey: mSub,
                label: live.livePartials[mKey]?.label || liveLabelInit,
                role: roleForLive,
                text: cleanTxt,
                elapsedMs: elapsed,
              };
              const nowMs = Date.now();
              if (nowMs - lastProgressEmitAt >= 750) {
                lastProgressEmitAt = nowMs;
                emit("peer_progress", {
                  model: mKey,
                  label: live.livePartials[mKey].label,
                  text: cleanTxt,
                  partial: true,
                  elapsedMs: elapsed,
                });
              }
            }
          }
          if (typeof mOpts?.onPartialProgress === "function") {
            try { mOpts.onPartialProgress(accText, hasVisible); } catch {}
          }
        },
        onSubmodelFallback: (info) => {
          const live = activeRunLiveState.get(chatId);
          if (live) {
            if ((String(mOpts?.role || "") === "director" || String(mOpts?.role || "") === "solo") && live.liveDirector?.key === info.model) {
              live.liveDirector.label = String(mOpts?.role || "") === "director" ? `${info.displayName} · ${info.toSubmodel} (${leadRoleTag})` : info.toLabel;
            } else if (live.livePartials[info.model]) {
              live.livePartials[info.model].label = info.toLabel;
            }
          }
          const role = String(mOpts?.role || "primary");
          const roleLabel = role === "director"
            ? `${info.displayName} · ${info.toSubmodel} (${leadRoleTag})`
            : info.toLabel;
          const fromLabel = role === "director"
            ? `${info.displayName} · ${info.fromSubmodel} (${leadRoleTag})`
            : `${info.displayName} · ${info.fromSubmodel}`;
          const stepText = `${fromLabel} ${info.reason || "unresponsive"} — switching to ${roleLabel}...`;
          emit("model_fallback", {
            model: info.model,
            role,
            fromSubmodel: info.fromSubmodel,
            toSubmodel: info.toSubmodel,
            submodelKey: info.toSubmodelKey,
            label: roleLabel,
            step: stepText,
          });
          emit("status", { step: stepText });
          if (typeof mOpts?.onSubmodelFallback === "function") {
            try { mOpts.onSubmodelFallback(info); } catch {}
          }
        },
      };

      try {
        return await Promise.race([
          runModel(mKey, mPrompt, mSub, effTimeout, mAuthCtx, mImages, mCustom, mergedOpts),
          dropNowPromise,
        ]);
      } finally {
        runAbortController.signal.removeEventListener("abort", onParentAbort);
        const liveCleanup = activeRunLiveState.get(chatId);
        if (liveCleanup) {
          if (liveCleanup.modelControllers.get(mKey) === modelAbortController) {
            liveCleanup.modelControllers.delete(mKey);
          }
          if (liveCleanup.dropTriggers.get(mKey) === resolveDropNow) {
            liveCleanup.dropTriggers.delete(mKey);
          }
        }
      }
    };

    const initialDroppedSet = new Set(Array.isArray(run.droppedModels) ? run.droppedModels : []);
    activeRunLiveState.set(chatId, {
      chatId,
      clientRunId: run.clientRunId || "",
      mode,
      depth,
      scope,
      director,
      submodels,
      customSecMap,
      files,
      runStartedAt,
      billingSource: runAuthCtx.billingSource,
      plannedPeers: [],
      completedMap: { ...(run.completedPeers || {}) },
      livePartials: {},
      liveDirector: null,
      droppedModels: initialDroppedSet,
      modelControllers: new Map(),
      dropTriggers: new Map(),
      emit,
      prettyProviderName,
    });

    saveChatPending(chatId, (c) => {
      if (c.pendingRun) {
        c.pendingRun.status = "running";
        c.pendingRun.pauseReason = "";
      }
    }, user);

    emit("chat_meta", {
      chatId: chat.id,
      title: chat.title,
      projectId: chat.projectId,
      parentChatId: chat.parentChatId || null,
      projects: initialStore.projects,
      chats: summarizeChats(initialStore.chats),
    });

    let priorMsgsForContext = [];
    if (chat.parentChatId) {
      const ancestorChain = [];
      const seenChatIds = new Set([chat.id]);
      let cursorId = chat.followUpFromChatId || chat.parentChatId;
      while (cursorId && !seenChatIds.has(cursorId)) {
        seenChatIds.add(cursorId);
        const anc = initialStore.chats.find((c) => c.id === cursorId);
        if (!anc) break;
        ancestorChain.unshift(anc);
        cursorId = anc.followUpFromChatId || (anc.id !== chat.parentChatId ? anc.parentChatId : null);
      }
      if (!seenChatIds.has(chat.parentChatId)) {
        const rootParentChat = initialStore.chats.find((c) => c.id === chat.parentChatId);
        if (rootParentChat) ancestorChain.unshift(rootParentChat);
      }
      for (const anc of ancestorChain) {
        if (Array.isArray(anc.messages)) {
          priorMsgsForContext = priorMsgsForContext.concat(anc.messages);
        }
      }
    }
    priorMsgsForContext = priorMsgsForContext.concat(chat.messages.slice(0, -1));
    const rawHistoryContext = formatHistory(priorMsgsForContext);
    const historyContext = chat.parentChatId && rawHistoryContext
      ? `IMPORTANT — FOLLOW-UP REFINEMENT ('Ask More'): The user's current message is a direct follow-up asked strictly in relation to the previous post and answer below. Do NOT treat it as an unrelated standalone question — ground your answer directly in that prior discussion, refine or expand on it specifically, and resolve any implicit references using the previous post.\n\n${rawHistoryContext}`
      : rawHistoryContext;
    let effectiveFiles = Array.isArray(files) && files.length ? [...files] : [];
    if (!effectiveFiles.length && Array.isArray(priorMsgsForContext) && priorMsgsForContext.length) {
      const seenPriorFiles = new Set();
      for (let i = priorMsgsForContext.length - 1; i >= 0; i--) {
        const pm = priorMsgsForContext[i];
        if (pm && Array.isArray(pm.files) && pm.files.length) {
          for (const pf of pm.files) {
            if (pf && !seenPriorFiles.has(pf)) {
              seenPriorFiles.add(pf);
              effectiveFiles.push(pf);
            }
          }
          if (effectiveFiles.length >= 6) break;
        }
      }
    }
    const attachedPayload = extractAttachmentPayload(effectiveFiles, user);
    const fileContext = attachedPayload.textContext;
    const fileImages = attachedPayload.imageParts;
    const attachedBytes = Number(attachedPayload.totalBytes || 0);
    let modelsUsedKeys = [];
    let runCostUsd = 0;
    let hostCreditsExhausted = false;
    let openrouterLimitWarning = null;
    const recordOpenRouterLimit = (resObj) => {
      const lim = resObj && resObj.openrouterLimit;
      if (!lim) return;
      const modelLabel = String(resObj.label || resObj.model || "OpenRouter model").trim();
      if (!openrouterLimitWarning) {
        openrouterLimitWarning = {
          ...lim,
          billingSource: runAuthCtx.billingSource || "host",
          affectedModels: modelLabel ? [modelLabel] : [],
        };
      } else {
        if (lim.kind === "guardrail" && openrouterLimitWarning.kind !== "guardrail") {
          openrouterLimitWarning = {
            ...lim,
            billingSource: runAuthCtx.billingSource || "host",
            affectedModels: [...(openrouterLimitWarning.affectedModels || [])],
          };
        }
        if (modelLabel && !openrouterLimitWarning.affectedModels.includes(modelLabel)) {
          openrouterLimitWarning.affectedModels.push(modelLabel);
        }
      }
    };

    const mediaReq = detectMediaRequest(prompt);
    const wantImageGen = detectImageGenRequest(prompt);
    const videoGenReq = detectVideoGenRequest(prompt);
    const peerMediaHint = mediaCurationHint(mediaReq, false);
    const dirMediaHint = mediaCurationHint(mediaReq, true);
    const mediaPromise = mediaReq.needed ? fetchMediaForPrompt(prompt).catch(() => null) : Promise.resolve(null);
    const mediaOrKey = String(runAuthCtx.openrouterApiKeyOverride || loadSettings().openrouterApiKey || process.env.OPENROUTER_API_KEY || "").trim();
    const autoMediaEligible = !disableAutoMedia && !isBrief && mode !== "games" && String(prompt || "").trim().length >= 3;
    const autoMediaQuery = cleanAutoMediaQuery(prompt);
    const imgTimeoutMs = isExhaustive ? 0 : isBrief ? 35000 : (wantImageGen ? 180000 : 90000);
    const vidTimeoutMs = isExhaustive ? 0 : isBrief ? 60000 : (videoGenReq.needed ? 300000 : 120000);
    const audTimeoutMs = isExhaustive ? 0 : isBrief ? 20000 : 90000;

    // Only fire immediate prompt-direct generation when the user explicitly asked to draw/animate a prompt with no attached book/file.
    // Otherwise, wait until the actual answer has made progress and generate concrete, surprising media FROM THE ANSWER.
    const immediateExplicitImg = Boolean(mediaOrKey && wantImageGen && !fileContext);
    const immediateExplicitVid = Boolean(mediaOrKey && videoGenReq.needed && !fileContext);
    const directImageGenPromise = immediateExplicitImg
      ? generateLineupImages(prompt, mediaOrKey, fileImages, { timeoutMs: imgTimeoutMs }).catch(() => ({ images: [], totalCostUsd: 0 }))
      : Promise.resolve({ images: [], totalCostUsd: 0 });
    const directVideoGenPromise = immediateExplicitVid
      ? generateLineupVideos(prompt, mediaOrKey, { timeoutMs: vidTimeoutMs }).catch(() => ({ videos: [], totalCostUsd: 0 }))
      : Promise.resolve({ videos: [], totalCostUsd: 0 });

    let answerMediaStarted = false;
    let answerMediaPromise = null;
    const startAnswerDrivenMedia = (answerCorpus) => {
      if (answerMediaStarted) return answerMediaPromise;
      if (!autoMediaEligible && !(wantImageGen && fileContext) && !(videoGenReq.needed && fileContext)) return null;
      answerMediaStarted = true;
      answerMediaPromise = (async () => {
        const plan = await planAnswerDrivenMedia({
          userPrompt: prompt,
          answerText: answerCorpus,
          fileContextSnippet: fileContext ? fileContext.slice(0, 1400) : "",
          apiKey: mediaOrKey,
          roundOffset: 0,
        });
        const wq1 = (plan.webQueries && plan.webQueries[0]) || autoMediaQuery;
        const wq2 = (plan.webQueries && plan.webQueries[1]) || "";
        const needAnsImg = Boolean(mediaOrKey && !immediateExplicitImg && (autoMediaEligible || wantImageGen));
        const needAnsVid = Boolean(mediaOrKey && !immediateExplicitVid && (autoMediaEligible || videoGenReq.needed));
        const needAnsAud = Boolean(mediaOrKey && autoMediaEligible);
        const [imgRes, vidRes, audRes, webImgs1, webImgs2, webVids, webAuds] = await Promise.all([
          needAnsImg
            ? generateLineupImages(prompt, mediaOrKey, fileImages, wantImageGen ? { timeoutMs: imgTimeoutMs, briefs: plan.images } : { limit: 3, timeoutMs: imgTimeoutMs, briefs: plan.images }).catch(() => ({ images: [], totalCostUsd: 0 }))
            : Promise.resolve({ images: [], totalCostUsd: 0 }),
          needAnsVid
            ? generateLineupVideos(prompt, mediaOrKey, videoGenReq.needed ? { timeoutMs: vidTimeoutMs, brief: plan.video } : { limit: 1, timeoutMs: vidTimeoutMs, brief: plan.video }).catch(() => ({ videos: [], totalCostUsd: 0 }))
            : Promise.resolve({ videos: [], totalCostUsd: 0 }),
          needAnsAud
            ? generateLineupAudio(prompt, mediaOrKey, { limit: 1, timeoutMs: audTimeoutMs, brief: plan.audio }).catch(() => ({ audio: [], totalCostUsd: 0 }))
            : Promise.resolve({ audio: [], totalCostUsd: 0 }),
          wq1 ? fetchWebImages(wq1, 4).catch(() => []) : Promise.resolve([]),
          wq2 && wq2 !== wq1 ? fetchWebImages(wq2, 3).catch(() => []) : Promise.resolve([]),
          (videoGenReq.warranted || autoMediaEligible) && wq1 ? fetchWebVideos(wq1, videoGenReq.warranted ? 4 : 2).catch(() => []) : Promise.resolve([]),
          autoMediaEligible && wq1 ? fetchWebAudio(wq1, 2).catch(() => []) : Promise.resolve([]),
        ]);
        return {
          query: wq1 || prompt.slice(0, 140),
          genImages: imgRes.images || [],
          genVideos: vidRes.videos || [],
          genAudio: audRes.audio || [],
          webImages: [...(webImgs1 || []), ...(webImgs2 || [])],
          webVideos: webVids || [],
          webAudio: webAuds || [],
          totalCostUsd: Number(plan.costUsd || 0) + Number(imgRes.totalCostUsd || 0) + Number(vidRes.totalCostUsd || 0) + Number(audRes.totalCostUsd || 0),
        };
      })().catch(() => null);
      return answerMediaPromise;
    };
    const ESSAY_TITLE_INSTRUCTION = isBrief
      ? ""
      : "\n\nFormatting requirement for the final answer: On the very first line of your response, write a concise, publication-worthy title for the entire piece as a single level-1 Markdown heading (`# Title`). When appropriate, include a colon and a brief subtitle (`# Title: Subtitle`), e.g. `# The History of Islamic Toilet Etiquette: Making Sense of the Hadith in a Modern Context`. Follow it with a blank line and then the full body of your answer. Do not use `#` (level-1 heading) anywhere else in the body (use `##` or `###` for internal sections).";
    function extractEssayTitleAndBody(rawText) {
      const str = String(rawText || "");
      const m = str.match(/^\s*#\s+([^\n#][^\n]*)\s*(?:\n+|$)/);
      if (!m) return { essayTitle: "", essaySubtitle: "", bodyText: str };
      let full = m[1].trim().replace(/^\*\*(.+)\*\*$/, "$1").replace(/^["“”]+|["“”]+$/g, "").trim();
      let essayTitle = full;
      let essaySubtitle = "";
      const colonIdx = full.indexOf(": ");
      if (colonIdx >= 3 && full.length - colonIdx - 2 >= 3) {
        essayTitle = full.slice(0, colonIdx).trim();
        essaySubtitle = full.slice(colonIdx + 2).trim();
      }
      const bodyText = str.slice(m[0].length).replace(/^\s+/, "");
      return { essayTitle, essaySubtitle, bodyText };
    }
    let curatedMedia = null;
    let assistantMsg;
    if (scope !== "all3" && mode !== "sophist" && mode !== "games") {
      const singleLabel = prettyProviderName(scope);
      emit("plan", {
        chatId: chat.id,
        mode,
        depth,
        scope,
        fileCount: (files || []).length,
        director: { key: scope, label: singleLabel, role: "solo" },
        models: [],
      });
      emit("status", { step: `Asking ${singleLabel}...` });
      const soloSophistLead = mode === "sophist"
        ? "SOPHIST BRIEF: Argue like a master classical Greek sophist fighting to win the arena of persuasion rather than seeking neutral balance. Stake out a bold, unmistakable thesis on the user's prompt according to your own lights and mount the strongest, sharpest, most persuasive rhetorical case possible for it — zero committee hedging ('on the one hand / on the other hand').\n\n"
        : "";
      const fullPrompt = `${soloSophistLead}${historyContext}Current user message:\n${prompt}${
        fileContext ? `\n\nAttached workspace file(s):\n${fileContext}` : ""
      }${depthInstruction(depth)}${peerMediaHint}${ESSAY_TITLE_INSTRUCTION}`;
      modelsUsedKeys = [scope];
      const result = await runModelWithPrimaryGuard(scope, fullPrompt, submodels[scope], timeoutSec, runAuthCtx, fileImages, customSecMap[scope] || null, { depth, role: "solo", attachedBytes });
      runCostUsd = Number(result?.costUsd || 0);
      if (runAuthCtx.billingSource === "host" && result?.creditsExhausted) hostCreditsExhausted = true;
      recordOpenRouterLimit(result);

      if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (!result.ok && isNetworkError(result.text)) {
        const reason = `Connection lost while asking ${singleLabel}. Reconnect Wi-Fi to continue where we left off.`;
        const updated = saveChatPending(chatId, (c) => {
          if (c.pendingRun) {
            c.pendingRun.status = "paused";
            c.pendingRun.pauseReason = reason;
          }
        }, user);
        emit("paused", {
          chatId,
          reason,
          savedLabels: [],
          pendingRun: updated?.chat?.pendingRun || null,
        });
        if (!res.writableEnded) res.end();
        return;
      }

      const finalSoloLabel = (result && result.ok && result.label) ? result.label : singleLabel;
      if (mediaReq.needed && result.ok) {
        const soloPicks = extractMediaTags(result.text, finalSoloLabel);
        if (soloPicks.length) {
          curatedMedia = await resolveModelMediaPicks(soloPicks, mediaReq.query).catch(() => null);
        }
      }
      const soloCleanRaw = mediaReq.needed ? stripMediaTags(result.text) : result.text;
      const soloParsed = isBrief ? { essayTitle: "", essaySubtitle: "", bodyText: soloCleanRaw } : extractEssayTitleAndBody(soloCleanRaw);
      if (result.ok && soloParsed.bodyText && (autoMediaEligible || (wantImageGen && fileContext) || (videoGenReq.needed && fileContext))) {
        emit("media_start", {});
        emit("status", { step: "Curating specific media from the answer..." });
        startAnswerDrivenMedia([soloParsed.essayTitle, soloParsed.essaySubtitle, soloParsed.bodyText].filter(Boolean).join("\n\n"));
      }
      const soloElapsed = Date.now() - runStartedAt;
      assistantMsg = {
        id: crypto.randomUUID(),
        role: "assistant",
        mode,
        depth,
        scope,
        director: scope,
        directorLabel: finalSoloLabel,
        billingSource: runAuthCtx.billingSource,
        essayTitle: soloParsed.essayTitle,
        essaySubtitle: soloParsed.essaySubtitle,
        text: soloParsed.bodyText,
        ok: result.ok,
        panelists: [],
        ensemble: {
          scope,
          director: scope,
          directorLabel: finalSoloLabel,
          models: [scope],
          labels: [finalSoloLabel],
          includeGemini: scope === "gemini",
          includeClaude: scope === "claude",
          includeCodex: scope === "codex",
          includeMistral: scope === "mistral",
          includeDeepSeek: scope === "deepseek",
          includeGrok: scope === "grok",
          includePerplexity: scope === "perplexity",
          includeKimi: scope === "kimi",
          includeErgo: scope === "ergo",
          customSecondaryKeys: customSecMap[scope] ? [scope] : [],
          customSecondaries: customSecMap[scope] ? [{ ...customSecMap[scope] }] : [],
          submodels: { ...submodels },
        },
        taskHistory: {
          mode,
          depth,
          fileCount: (files || []).length,
          totalElapsedMs: soloElapsed,
          director: { key: scope, label: finalSoloLabel, role: "solo", phase: "done", elapsedMs: result.elapsedMs || soloElapsed },
          models: [],
        },
        timestamp: new Date().toISOString(),
      };
    } else if (mode === "sophist") {
      const enabledCore = [];
      if (includeGemini !== false) enabledCore.push("gemini");
      if (includeCodex !== false) enabledCore.push("codex");
      if (includeClaude !== false) enabledCore.push("claude");

      const secondaryKeys = [];
      if (includeMistral) secondaryKeys.push("mistral");
      if (includeDeepSeek) secondaryKeys.push("deepseek");
      if (includeGrok) secondaryKeys.push("grok");
      if (includePerplexity) secondaryKeys.push("perplexity");
      if (includeKimi) secondaryKeys.push("kimi");
      if (includeErgo) secondaryKeys.push("ergo");
      for (const ck of Object.keys(customSecMap)) secondaryKeys.push(ck);

      const secSet = new Set(["mistral", "deepseek", "grok", "perplexity", "kimi", "ergo", ...Object.keys(customSecMap)]);
      const sophistTierCfg = getUserSecondaryConfig(user);
      const sophistSecOrderSet = new Set(sophistTierCfg.secondaryOrder || DEFAULT_SECONDARY_ORDER);
      const sophistTertOrderSet = new Set((sophistTierCfg.tertiaryOrder || DEFAULT_TERTIARY_ORDER).filter((k) => !sophistSecOrderSet.has(k)));
      const getSophistTier = (mKey) => {
        if (!secSet.has(mKey)) return "primary";
        return sophistTertOrderSet.has(mKey) ? "tertiary" : "secondary";
      };
      const shortNames = {
        gemini: "Gemini",
        codex: "ChatGPT",
        claude: "Claude",
        mistral: "Mistral",
        deepseek: "DeepSeek",
        grok: "Grok",
        perplexity: "Perplexity",
        kimi: "Kimi",
        ergo: "Amazon Ergo",
      };
      for (const [ck, cObj] of Object.entries(customSecMap)) {
        shortNames[ck] = cObj.familyLabel || parseSecondaryModelParts(cObj.modelId, cObj.label || "").familyLabel || cObj.label || cObj.modelId || ck;
      }
      const shortModelName = (k) => shortNames[k] || k;

      const allRosterKeys = [...enabledCore, ...secondaryKeys].filter((k) => !disabledSet.has(k));
      const savedSophist = (run.sophistState && typeof run.sophistState === "object") ? run.sophistState : {};
      let activeOpener = (savedSophist.openerKey && allRosterKeys.includes(savedSophist.openerKey) && !initialDroppedSet.has(savedSophist.openerKey))
        ? savedSophist.openerKey
        : (allRosterKeys.includes(director) && !initialDroppedSet.has(director))
        ? director
        : (allRosterKeys.find((k) => !initialDroppedSet.has(k)) || enabledCore[0] || secondaryKeys[0] || director);
      let challengers = allRosterKeys.filter((k) => k !== activeOpener);

      const workingSubmodels = { ...submodels };
      let r1Result = (savedSophist.round1 && savedSophist.round1.ok && savedSophist.openerKey === activeOpener)
        ? { ...savedSophist.round1 }
        : null;
      if (r1Result && r1Result.submodelKey) workingSubmodels[activeOpener] = r1Result.submodelKey;

      const r2Map = {};
      if (savedSophist.round2 && typeof savedSophist.round2 === "object") {
        for (const [k, v] of Object.entries(savedSophist.round2)) {
          if (v && !disabledSet.has(k) && k !== activeOpener) {
            r2Map[k] = { ...v };
            if (v.ok && v.submodelKey) workingSubmodels[k] = v.submodelKey;
          }
        }
      }
      let r3Result = (savedSophist.round3 && savedSophist.round3.ok && savedSophist.openerKey === activeOpener)
        ? { ...savedSophist.round3 }
        : null;
      if (r3Result && r3Result.submodelKey) workingSubmodels[activeOpener] = r3Result.submodelKey;

      const r4Map = {};
      if (savedSophist.round4 && typeof savedSophist.round4 === "object") {
        for (const [k, v] of Object.entries(savedSophist.round4)) {
          if (v && !disabledSet.has(k) && k !== activeOpener) {
            r4Map[k] = { ...v };
            if (v.ok && v.submodelKey) workingSubmodels[k] = v.submodelKey;
          }
        }
      }

      const formatOpenerLabel = (oKey, fellBackFromLabel = "") => {
        if (customSecMap[oKey]) {
          return `${customSecMap[oKey].label || customSecMap[oKey].modelId} (First Speaker)`;
        }
        const oSub = resolveSubmodel(oKey, workingSubmodels[oKey] || submodels[oKey]);
        const baseName = shortModelName(oKey);
        return fellBackFromLabel
          ? `${baseName} · ${oSub.label} (First Speaker, fallback from ${fellBackFromLabel})`
          : `${baseName} · ${oSub.label} (First Speaker)`;
      };
      const formatSpeakerHeading = (mKey, resObj = null) => {
        const rawLbl = (resObj && resObj.label)
          ? String(resObj.label).replace(/\s*\((?:First Speaker|Director)[^)]*\)\s*$/i, "").trim()
          : "";
        if (rawLbl) return rawLbl;
        if (customSecMap[mKey]) return customSecMap[mKey].label || customSecMap[mKey].modelId;
        const mSub = resolveSubmodel(mKey, workingSubmodels[mKey] || submodels[mKey]);
        return `${shortModelName(mKey)} · ${mSub.label}`;
      };
      const sanitizeSophistSpeechBody = (rawText) => {
        let s = mediaReq.needed ? stripMediaTags(String(rawText || "")) : String(rawText || "");
        s = s.replace(/\n*\[\[QUALIFIED_TERTIARY:[^\]]*\]\]\s*/gi, "");
        s = s.trim();
        // Strip accidental echoed top-level round/speaker heading on line 1
        s = s.replace(/^\s*#{1,3}\s+(?:Round\s+[I1-4V]+\b[^\n]*|(?:Opening Case|Rejoinder|Counter-Rebuttal|Disproof)[^\n]*)\n+/i, "").trim();
        // Demote any stray H1 or H2 headings inside an individual speech to H4 so Round (H2) and Speaker (H3) hierarchy stays crisp
        s = s.replace(/^#{1,2}\s+/gm, "#### ");
        return s.trim();
      };

      const liveRef = activeRunLiveState.get(chatId);
      const syncLiveSophistState = () => {
        const lr = activeRunLiveState.get(chatId);
        if (lr) {
          lr.director = activeOpener;
          lr.plannedPeers = [...challengers];
          lr.sophistState = {
            openerKey: activeOpener,
            round1: r1Result,
            round2: { ...r2Map },
            round3: r3Result,
            round4: { ...r4Map },
          };
          const mergedForLive = {};
          for (const k of challengers) {
            if (r4Map[k] && r2Map[k]?.ok && r4Map[k]?.ok) {
              mergedForLive[k] = {
                ...r4Map[k],
                elapsedMs: Number(r2Map[k].elapsedMs || 0) + Number(r4Map[k].elapsedMs || 0),
                text: `### Round II — Disproof & Contrary Case\n\n${sanitizeSophistSpeechBody(r2Map[k].text)}\n\n### Round IV — Closing Counter-Rebuttal\n\n${sanitizeSophistSpeechBody(r4Map[k].text)}`,
              };
            } else if (r2Map[k]) {
              mergedForLive[k] = r2Map[k];
            }
          }
          lr.completedMap = mergedForLive;
        }
      };
      const persistSophistCheckpoint = () => {
        syncLiveSophistState();
        saveChatPending(chatId, (c) => {
          if (c.pendingRun) {
            c.pendingRun.sophistState = {
              openerKey: activeOpener,
              round1: r1Result,
              round2: { ...r2Map },
              round3: r3Result,
              round4: { ...r4Map },
            };
          }
        }, user);
      };
      if (liveRef) syncLiveSophistState();

      const pauseSophistOnNetworkLoss = (reasonText) => {
        const savedLabels = [
          ...(r1Result?.ok ? [`${formatSpeakerHeading(activeOpener, r1Result)} (Round I)`] : []),
          ...Object.values(r2Map).filter((x) => x && x.ok).map((x) => `${x.label} (Round II)`),
          ...(r3Result?.ok ? [`${formatSpeakerHeading(activeOpener, r3Result)} (Round III)`] : []),
          ...Object.values(r4Map).filter((x) => x && x.ok).map((x) => `${x.label} (Round IV)`),
        ];
        const savedPrefix = savedLabels.length ? `Saved ${savedLabels.length} completed Sophist ${savedLabels.length === 1 ? "speech" : "speeches"}. ` : "";
        const fullReason = `${savedPrefix}${reasonText}`;
        const updated = saveChatPending(chatId, (c) => {
          if (c.pendingRun) {
            c.pendingRun.sophistState = {
              openerKey: activeOpener,
              round1: r1Result,
              round2: { ...r2Map },
              round3: r3Result,
              round4: { ...r4Map },
            };
            c.pendingRun.status = "paused";
            c.pendingRun.pauseReason = fullReason;
          }
        }, user);
        emit("paused", {
          chatId,
          reason: fullReason,
          savedLabels,
          pendingRun: updated?.chat?.pendingRun || null,
        });
        if (!res.writableEnded) res.end();
      };

      const emitSophistPlanSnapshot = (openerPhase, peerMapForStatus) => {
        emit("plan", {
          chatId: chat.id,
          mode,
          depth,
          scope: "all3",
          fileCount: (files || []).length,
          director: {
            key: activeOpener,
            label: formatOpenerLabel(activeOpener, r3Result?.fellBackFrom || r1Result?.fellBackFrom || ""),
            role: "director",
            phase: openerPhase,
          },
          models: challengers.map((pKey) => {
            const droppedNow = Boolean(activeRunLiveState.get(chatId)?.droppedModels?.has(pKey) || initialDroppedSet.has(pKey) || r2Map[pKey]?.droppedByUser || r4Map[pKey]?.droppedByUser);
            const rec = peerMapForStatus ? peerMapForStatus[pKey] : null;
            return {
              key: pKey,
              label: r4Map[pKey]?.label || r2Map[pKey]?.label || prettyProviderName(pKey),
              role: getSophistTier(pKey),
              status: droppedNow
                ? "dropped"
                : rec
                ? (rec.bootedForTimeout ? "booted" : (rec.ok ? "done" : "error"))
                : "waiting",
              partial: Boolean(rec?.partial),
              bootLimitSec: Number(rec?.bootLimitSec || 0),
              elapsedMs: (Number(r2Map[pKey]?.elapsedMs || 0) + Number(r4Map[pKey]?.elapsedMs || 0)) || Number(rec?.elapsedMs || 0),
            };
          }),
        });
      };

      const fullTask = `${historyContext}Current user message:\n${prompt}${fileContext ? `\n\nAttached workspace file(s):\n${fileContext}` : ""}`;
      const lengthNote = depthInstruction(depth);
      const bootedOpenerKeys = new Set();

      emitSophistPlanSnapshot(r1Result ? "done" : "synthesizing", r2Map);

      // ── ROUND I: FIRST SPEAKER'S OPENING CASE ──────────────────────────────
      if (!r1Result) {
        const buildRound1Prompt = (openerKey) => {
          const oShort = shortModelName(openerKey);
          const rivalNames = challengers.filter((k) => k !== openerKey).map(shortModelName);
          const rivalClause = rivalNames.length
            ? ` against ${rivalNames.join(", ")}`
            : "";
          return (
            `You are ${oShort}, chosen to speak FIRST in a four-round SOPHIST rhetorical clash${rivalClause}.\n\n` +
            `SOPHIST ARENA RULES ("EACH MODEL FOR ITSELF" — ZERO SYNTHESIS):\n` +
            `- Unlike normal collaborative modes, there is NO synthesizing Director and NO search for polite compromise. Like the classical Greek sophists who prized rhetorical mastery and persuasion above all else, your goal is to WIN the battle of persuasion.\n` +
            `- Respond fully to the user's prompt according to your own lights, staking out a clear, bold, unmistakable thesis or approach and building the most forceful, persuasive rhetorical case possible for it.\n` +
            `- Do NOT hedge with bland committee prose ("on the one hand / on the other hand"). Commit completely to your strongest vision, marshal concrete evidence, sharp logic, vivid framing, and rhetorical force, and fortify your flanks — because every other model is about to read your Opening Case with one twofold job: to disprove you and champion a contrary approach.${lengthNote}${peerMediaHint}${ESSAY_TITLE_INSTRUCTION}\n\n` +
            `${fullTask}`
          );
        };

        let openerLbl = formatOpenerLabel(activeOpener);
        const r1Step = `Round I of IV · ${formatSpeakerHeading(activeOpener)} is presenting the Opening Case...`;
        emit("synth_start", { directorKey: activeOpener, directorLabel: openerLbl, step: r1Step });
        emit("status", { step: r1Step });

        let r1Attempt = await runModelWithPrimaryGuard(
          activeOpener,
          buildRound1Prompt(activeOpener),
          workingSubmodels[activeOpener] || submodels[activeOpener],
          timeoutSec,
          runAuthCtx,
          fileImages,
          customSecMap[activeOpener] || null,
          { depth, role: "director", attachedBytes }
        );

        while (!r1Attempt.ok && !cancelledChats.has(chatId) && !stoppedForProgressChats.has(chatId)) {
          if (isNetworkError(r1Attempt.text) && !r1Attempt.bootedForTimeout) {
            pauseSophistOnNetworkLoss(`Connection lost while ${formatSpeakerHeading(activeOpener)} was presenting Round I — reconnect Wi-Fi to continue.`);
            return;
          }
          bootedOpenerKeys.add(activeOpener);
          const liveDropped = activeRunLiveState.get(chatId)?.droppedModels || initialDroppedSet;
          if (r1Attempt.droppedByUser) liveDropped.add(activeOpener);
          const nextCandidates = challengers.filter((k) => !bootedOpenerKeys.has(k) && !liveDropped.has(k) && !disabledSet.has(k));
          // Prefer a surviving Primary Model first
          nextCandidates.sort((a, b) => Number(PRIMARY_MODEL_KEYS.has(b)) - Number(PRIMARY_MODEL_KEYS.has(a)));
          const nextOpener = nextCandidates[0];
          if (!nextOpener) {
            break;
          }
          const prevLabel = formatSpeakerHeading(activeOpener, r1Attempt);
          const failReason = r1Attempt.droppedByUser ? "was dropped" : "did not respond";
          activeOpener = nextOpener;
          challengers = challengers.filter((k) => k !== activeOpener);
          openerLbl = formatOpenerLabel(activeOpener);
          emitSophistPlanSnapshot("synthesizing", r2Map);
          const failoverStep = `${prevLabel} ${failReason}. Round I of IV · ${formatSpeakerHeading(activeOpener)} taking the podium as First Speaker...`;
          emit("synth_start", { directorKey: activeOpener, directorLabel: openerLbl, step: failoverStep });
          emit("status", { step: failoverStep });
          r1Attempt = await runModelWithPrimaryGuard(
            activeOpener,
            buildRound1Prompt(activeOpener),
            workingSubmodels[activeOpener] || submodels[activeOpener],
            timeoutSec,
            runAuthCtx,
            fileImages,
            customSecMap[activeOpener] || null,
            { depth, role: "director", attachedBytes }
          );
        }

        if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) {
          if (!res.writableEnded) res.end();
          return;
        }
        r1Result = r1Attempt;
        if (r1Result && r1Result.ok) {
          if (r1Result.submodelKey) workingSubmodels[activeOpener] = r1Result.submodelKey;
          persistSophistCheckpoint();
        }
      }

      const r1RawForParse = mediaReq.needed ? stripMediaTags(r1Result?.text || "") : String(r1Result?.text || "");
      const r1Parsed = isBrief
        ? { essayTitle: "", essaySubtitle: "", bodyText: r1RawForParse }
        : extractEssayTitleAndBody(r1RawForParse);
      const r1Speech = r1Result?.ok ? sanitizeSophistSpeechBody(r1Parsed.bodyText) : String(r1Result?.text || "");
      const openerHeading = formatSpeakerHeading(activeOpener, r1Result);

      if (!answerMediaStarted && r1Result?.ok && r1Speech.length >= 80) {
        startAnswerDrivenMedia([r1Parsed.essayTitle, r1Parsed.essaySubtitle, r1Speech].filter(Boolean).join("\n\n"));
      }

      // ── ROUND II: CHALLENGERS' DISPROOF & CONTRARY CASES (PARALLEL) ────────
      if (r1Result && r1Result.ok && challengers.length > 0) {
        const liveDroppedR2 = activeRunLiveState.get(chatId)?.droppedModels || initialDroppedSet;
        const r2Pending = challengers.filter((k) => !r2Map[k] && !liveDroppedR2.has(k));
        emitSophistPlanSnapshot("coordinator", r2Map);

        if (r2Pending.length > 0) {
          const r2Names = r2Pending.map(shortModelName).join(", ");
          emit("status", { step: `Round II of IV · ${r2Names} attacking ${shortModelName(activeOpener)}'s case & arguing contrary approaches...` });

          const buildRound2Prompt = (peerKey) => {
            const pShort = shortModelName(peerKey);
            const oShort = shortModelName(activeOpener);
            let specialWeaponNote = "";
            if (peerKey === "perplexity") {
              specialWeaponNote = "\n- Weaponize concrete, verifiable live-web facts, dates, primary texts, and citations to puncture weak claims in the Opening Case and fortify your contrary brief.";
            } else if (customSecMap[peerKey]?.note) {
              specialWeaponNote = `\n- Bring the full force of your distinctive angle (${customSecMap[peerKey].note}) to win the clash.`;
            }
            return (
              `You are ${pShort}, competing in ROUND II of IV of a SOPHIST rhetorical war ("each model for itself" — zero synthesis, zero compromise).\n\n` +
              `${fullTask}\n\n` +
              `=== ROUND I — OPENING CASE BY ${openerHeading} (FIRST SPEAKER) ===\n${r1Speech}\n=== END OF ROUND I OPENING CASE ===\n\n` +
              `YOUR STRICT TWOFOLD SOPHIST BRIEF:\n` +
              `1. DISPROVE ${oShort.toUpperCase()}'S IDEA: Dismantle ${oShort}'s Opening Case directly. Expose its fatal assumptions, logical gaps, empirical blind spots, or self-defeating consequences. Do NOT open with polite flattery or partial agreement ("While ${oShort} makes good points…") — strike straight at the weak joints of the case.\n` +
              `2. MAKE THE CASE FOR YOUR OWN CONTRARY APPROACH: Stake out a genuinely distinct, contrary thesis or rival approach to the user's prompt and mount the most forceful, persuasive rhetorical case possible for it. Like the ancient Greek sophists accused of "making the weaker argument the stronger," your sole objective is to triumph rhetorically and win the battle of persuasion for your own brief.${specialWeaponNote}\n\n` +
              `Formatting: Do NOT output a level-1 (\`# \`) title or a \`## Round\` header (your speech appears directly under your name in Round II). Write with high rhetorical energy, concrete specifics, and sharp structure.${lengthNote}${peerMediaHint}`
            );
          };

          const r2NewResults = await Promise.all(
            r2Pending.map(async (peerKey) => {
              const peerRole = secSet.has(peerKey) ? "secondary" : "primary";
              if (activeRunLiveState.get(chatId)) {
                delete activeRunLiveState.get(chatId).livePartials[peerKey];
              }
              const r = await runModelWithPrimaryGuard(
                peerKey,
                buildRound2Prompt(peerKey),
                workingSubmodels[peerKey] || submodels[peerKey],
                timeoutSec,
                runAuthCtx,
                fileImages,
                customSecMap[peerKey] || null,
                { depth, role: peerRole, attachedBytes }
              );
              if (r && r.ok && r.submodelKey) workingSubmodels[peerKey] = r.submodelKey;
              if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) return { peerKey, result: r };
              const lrNow = activeRunLiveState.get(chatId);
              const wasDropped = Boolean(r?.droppedByUser || lrNow?.droppedModels?.has(peerKey));
              if (wasDropped) {
                const dropObj = {
                  ok: false,
                  droppedByUser: true,
                  model: peerKey,
                  label: r?.label || prettyProviderName(peerKey),
                  elapsedMs: r?.elapsedMs || 0,
                  text: `${r?.label || prettyProviderName(peerKey)} was dropped from this prompt.`,
                };
                r2Map[peerKey] = dropObj;
                if (lrNow) delete lrNow.livePartials[peerKey];
                persistSophistCheckpoint();
                emit("peer", dropObj);
                return { peerKey, result: dropObj };
              }
              if (r.ok || r.bootedForTimeout) {
                r2Map[peerKey] = r;
                persistSophistCheckpoint();
                emit("peer", r);
              } else if (!isNetworkError(r.text)) {
                r2Map[peerKey] = r;
                emit("peer", r);
              }
              return { peerKey, result: r };
            })
          );

          if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) {
            if (!res.writableEnded) res.end();
            return;
          }

          const nonDroppedR2 = r2NewResults.filter(({ result }) => !result?.droppedByUser);
          const netFailedR2 = nonDroppedR2.filter(({ result }) => !result.ok && !result.bootedForTimeout && isNetworkError(result.text));
          const anyR2Succeeded = Object.values(r2Map).some((x) => x && x.ok);
          if (nonDroppedR2.length > 0 && netFailedR2.length === nonDroppedR2.length && !anyR2Succeeded) {
            pauseSophistOnNetworkLoss("Connection lost during Round II challenger speeches — reconnect Wi-Fi to continue where we left off.");
            return;
          }
          for (const { peerKey, result } of r2NewResults) {
            if (!r2Map[peerKey]) {
              r2Map[peerKey] = result;
              emit("peer", result);
            }
          }
        }
      }

      const liveDroppedAfterR2 = activeRunLiveState.get(chatId)?.droppedModels || initialDroppedSet;
      const survivingChallengers = challengers.filter((k) => r2Map[k] && r2Map[k].ok && !r2Map[k].droppedByUser && !liveDroppedAfterR2.has(k));

      // ── ROUND III: FIRST SPEAKER'S REJOINDER ───────────────────────────────
      if (r1Result && r1Result.ok && survivingChallengers.length > 0 && !liveDroppedAfterR2.has(activeOpener)) {
        if (!r3Result) {
          const r3CoreSecChallengers = survivingChallengers.filter((k) => getSophistTier(k) !== "tertiary");
          const r3TertiaryChallengers = survivingChallengers.filter((k) => getSophistTier(k) === "tertiary");
          const r3PrimaryTargetNames = (r3CoreSecChallengers.length ? r3CoreSecChallengers : survivingChallengers).map(shortModelName).join(", ");
          const openerLblNow = formatOpenerLabel(activeOpener, r1Result?.fellBackFrom || "");
          const r3Step = `Round III of IV · ${formatSpeakerHeading(activeOpener, r1Result)} is delivering a rejoinder against ${r3PrimaryTargetNames}${r3TertiaryChallengers.length && r3CoreSecChallengers.length ? ` (+ scanning ${r3TertiaryChallengers.length} tertiary)` : ""}...`;
          emit("synth_start", { directorKey: activeOpener, directorLabel: openerLblNow, step: r3Step });
          emit("status", { step: r3Step });

          const describeSophistChallengerTier = (k) => {
            const t = getSophistTier(k);
            if (t === "primary") return "TIER I · PRIMARY CHALLENGER";
            if (t === "secondary") return "TIER II · SECONDARY CHALLENGER — FAVORED SPECIALIST";
            return `TIER III · TERTIARY CHALLENGER — HIGH SCRUTINY [key=${k}]`;
          };
          const r2AttacksBlock = survivingChallengers
            .map((k) => `=== ROUND II CHALLENGER (${describeSophistChallengerTier(k)}): ${formatSpeakerHeading(k, r2Map[k])} ===\n${sanitizeSophistSpeechBody(r2Map[k].text)}`)
            .join("\n\n");
          const r3LengthGuide = isBrief
            ? "Keep your rejoinder razor-sharp and compact (around 130–220 words)."
            : isExhaustive
            ? "Deliver a full-dress, point-by-point rhetorical refutation and counter-offensive."
            : "Keep your rejoinder taut, high-impact, and decisive (around 320–600 words).";
          const oShort = shortModelName(activeOpener);
          const r3TierRule = r3TertiaryChallengers.length
            ? `2. THREE-TIER ENGAGEMENT RULE: Directly address and dismantle every Primary and Secondary challenger (${r3PrimaryTargetNames}) by name—Secondary challengers carry favored specialist weight. Scan the Tier III Tertiary challengers (${r3TertiaryChallengers.map((k) => `${shortModelName(k)} [key=${k}]`).join(", ")}) under HEIGHTENED SCRUTINY: engage a Tertiary challenger by name ONLY if its contrary brief lands a Secondary-caliber blow or introduces a genuinely distinct argument not already pressed by Primary or Secondary challengers (ignore redundant Tertiary attacks).\n`
            : `2. DISMANTLE EVERY CONTRARY APPROACH BY NAME: Address ${r3PrimaryTargetNames} directly and show why each of their rival proposals collapses under scrutiny or creates worse problems than it solves.\n`;
          const r3TertAuditLine = r3TertiaryChallengers.length
            ? `\nAt the very end on its own final line, output an internal audit tag listing ONLY the exact key(s) from [${r3TertiaryChallengers.join(", ")}] whose contrary brief cleared heightened scrutiny and earned direct engagement (or "none"), formatted verbatim as: [[QUALIFIED_TERTIARY: key1, key2]] or [[QUALIFIED_TERTIARY: none]].`
            : "";
          const r3Prompt =
            `You are ${oShort}, returning to the podium as FIRST SPEAKER for ROUND III of IV (The Rejoinder) in this SOPHIST rhetorical clash ("each model for itself" — zero synthesis).\n\n` +
            `${fullTask}\n\n` +
            `=== YOUR ROUND I OPENING CASE (${openerHeading}) ===\n${r1Speech}\n\n` +
            `=== ROUND II ATTACKS & CONTRARY APPROACHES FROM ALL CHALLENGERS ===\n${r2AttacksBlock}\n=== END OF ROUND II ATTACKS ===\n\n` +
            `YOUR ROUND III REJOINDER BRIEF:\n` +
            `1. DEFEND & COUNTER-PUNCH: Answer the sharpest blows aimed at your Opening Case, exposing where the challengers misread the stakes, relied on flawed premises, or walked into contradictions.\n` +
            r3TierRule +
            `3. NO COMPROMISE, NO SYNTHESIS: Do NOT split the difference or adopt a moderator voice. Fight rhetorically to hold the floor knowing the challengers get one final, shorter counter-rebuttal next.\n` +
            `${r3LengthGuide} Do NOT output a level-1 (\`# \`) title or \`## Round\` header.${dirMediaHint}${r3TertAuditLine}`;

          if (activeRunLiveState.get(chatId)) {
            activeRunLiveState.get(chatId).liveDirector = null;
          }
          const r3Attempt = await runModelWithPrimaryGuard(
            activeOpener,
            r3Prompt,
            workingSubmodels[activeOpener] || submodels[activeOpener],
            timeoutSec,
            runAuthCtx,
            fileImages,
            customSecMap[activeOpener] || null,
            { depth, role: "director", attachedBytes }
          );

          if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) {
            if (!res.writableEnded) res.end();
            return;
          }

          if (!r3Attempt.ok && !r3Attempt.bootedForTimeout && !r3Attempt.droppedByUser && isNetworkError(r3Attempt.text)) {
            pauseSophistOnNetworkLoss(`Connection lost while ${openerHeading} was delivering the Round III Rejoinder — reconnect Wi-Fi to continue.`);
            return;
          }
          if (r3Attempt.ok) {
            r3Result = r3Attempt;
            if (r3Result.submodelKey) workingSubmodels[activeOpener] = r3Result.submodelKey;
            persistSophistCheckpoint();
          }
        }
      }

      // ── ROUND IV: CHALLENGERS' SHORTER CROSS-AWARE COUNTER-REBUTTALS ───────
      const liveDroppedAfterR3 = activeRunLiveState.get(chatId)?.droppedModels || initialDroppedSet;
      const r4Challengers = survivingChallengers.filter((k) => !liveDroppedAfterR3.has(k));
      if (r1Result && r1Result.ok && r4Challengers.length > 0) {
        const r4Pending = r4Challengers.filter((k) => !r4Map[k]);
        if (r4Pending.length > 0) {
          emitSophistPlanSnapshot("done", r4Map);
          const r4Names = r4Pending.map(shortModelName).join(", ");
          emit("status", { step: `Round IV of IV · ${r4Names} delivering shorter cross-aware counter-rebuttals...` });

          const allR2Block = survivingChallengers
            .map((k) => `=== ROUND II SPEECH BY ${formatSpeakerHeading(k, r2Map[k])} ===\n${sanitizeSophistSpeechBody(r2Map[k].text)}`)
            .join("\n\n");
          const r3SpeechClean = (r3Result && r3Result.ok) ? sanitizeSophistSpeechBody(r3Result.text) : "";
          const r3Block = r3SpeechClean
            ? `\n\n=== ROUND III — FIRST SPEAKER'S REJOINDER BY ${formatSpeakerHeading(activeOpener, r3Result || r1Result)} ===\n${r3SpeechClean}`
            : "";
          const r4WordBudget = isBrief
            ? "Keep this final counter-rebuttal VERY short and lethal (80–140 words — 1 to 2 tight paragraphs max)."
            : isExhaustive
            ? "Keep this final counter-rebuttal noticeably tighter and punchier than Round II (around 300–550 words — pure closing-argument precision, zero repetition)."
            : "Keep this final counter-rebuttal noticeably SHORTER and punchier than Round II (around 160–280 words — closing-argument rapier thrusts, zero throat-clearing).";

          const buildRound4Prompt = (peerKey) => {
            const pShort = shortModelName(peerKey);
            const oShort = shortModelName(activeOpener);
            const fellowChallengers = survivingChallengers.filter((k) => k !== peerKey).map(shortModelName);
            const crossAwareInstruction = fellowChallengers.length > 0
              ? `2. ENGAGE FELLOW CHALLENGERS (${fellowChallengers.join(", ")}): You have now read every other challenger's Round II response as well as ${oShort}'s case. Explicitly agree with or sharpen a fellow challenger's point where they landed a telling blow, OR attack and differentiate yourself from rival challengers' contrary approaches where they went astray — while claiming final rhetorical victory for YOUR OWN brief.`
              : `2. DRIVE HOME YOUR CONTRARY BRIEF: Leave the reader with one unforgettable closing argument for why your contrary approach wins outright.`;
            return (
              `You are ${pShort}, delivering your ROUND IV CLOSING COUNTER-REBUTTAL — the final word in this SOPHIST war of all against all ("each model for itself," zero synthesis).\n\n` +
              `${fullTask}\n\n` +
              `=== ROUND I — OPENING CASE BY ${openerHeading} (FIRST SPEAKER) ===\n${r1Speech}\n\n` +
              `=== ROUND II — ALL CHALLENGERS' ATTACKS & CONTRARY CASES ===\n${allR2Block}${r3Block}\n=== END OF PRIOR ROUNDS ===\n\n` +
              `YOUR ROUND IV CLOSING BRIEF:\n` +
              `1. COUNTER ${oShort.toUpperCase()}: Answer ${oShort}'s${r3SpeechClean ? " Round III Rejoinder and" : ""} stance, exposing what ${oShort} evaded, conceded, or failed to save.\n` +
              `${crossAwareInstruction}\n` +
              `3. BREVITY & PUNCH: ${r4WordBudget} Do NOT output a level-1 (\`# \`) title or \`## Round\` header.`
            );
          };

          const r4NewResults = await Promise.all(
            r4Pending.map(async (peerKey) => {
              const peerRole = secSet.has(peerKey) ? "secondary" : "primary";
              if (activeRunLiveState.get(chatId)) {
                delete activeRunLiveState.get(chatId).livePartials[peerKey];
              }
              const r = await runModelWithPrimaryGuard(
                peerKey,
                buildRound4Prompt(peerKey),
                workingSubmodels[peerKey] || submodels[peerKey],
                timeoutSec,
                runAuthCtx,
                fileImages,
                customSecMap[peerKey] || null,
                { depth, role: peerRole, attachedBytes }
              );
              if (r && r.ok && r.submodelKey) workingSubmodels[peerKey] = r.submodelKey;
              if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) return { peerKey, result: r };
              const lrNow = activeRunLiveState.get(chatId);
              const wasDropped = Boolean(r?.droppedByUser || lrNow?.droppedModels?.has(peerKey));
              if (wasDropped) {
                const dropObj = {
                  ok: false,
                  droppedByUser: true,
                  model: peerKey,
                  label: r?.label || r2Map[peerKey]?.label || prettyProviderName(peerKey),
                  elapsedMs: r?.elapsedMs || 0,
                  text: `${r?.label || prettyProviderName(peerKey)} was dropped during Round IV.`,
                };
                r4Map[peerKey] = dropObj;
                if (lrNow) delete lrNow.livePartials[peerKey];
                persistSophistCheckpoint();
                emit("peer", dropObj);
                return { peerKey, result: dropObj };
              }
              if (r.ok || r.bootedForTimeout) {
                const combinedElapsed = Number(r2Map[peerKey]?.elapsedMs || 0) + Number(r.elapsedMs || 0);
                r4Map[peerKey] = r;
                persistSophistCheckpoint();
                emit("peer", { ...r, elapsedMs: combinedElapsed });
              } else if (!isNetworkError(r.text)) {
                r4Map[peerKey] = r;
                emit("peer", { ...r2Map[peerKey], ok: true });
              }
              return { peerKey, result: r };
            })
          );

          if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) {
            if (!res.writableEnded) res.end();
            return;
          }

          const nonDroppedR4 = r4NewResults.filter(({ result }) => !result?.droppedByUser);
          const netFailedR4 = nonDroppedR4.filter(({ result }) => !result.ok && !result.bootedForTimeout && isNetworkError(result.text));
          const anyR4Succeeded = Object.values(r4Map).some((x) => x && x.ok);
          if (nonDroppedR4.length > 0 && netFailedR4.length === nonDroppedR4.length && !anyR4Succeeded) {
            pauseSophistOnNetworkLoss("Connection lost during Round IV counter-rebuttals — reconnect Wi-Fi to finish the final round.");
            return;
          }
        }
      }

      // ── ASSEMBLE FULL 4-ROUND SOPHIST ARENA TRANSCRIPT & SPEAKER CARDS ─────
      const allSophistResults = [
        r1Result,
        ...Object.values(r2Map),
        r3Result,
        ...Object.values(r4Map),
      ].filter(Boolean);

      if (mediaReq.needed) {
        const arenaPicks = [];
        for (const sr of allSophistResults) {
          if (sr && sr.ok && sr.text) {
            arenaPicks.push(...extractMediaTags(sr.text, sr.label || sr.model));
          }
        }
        if (arenaPicks.length) {
          curatedMedia = await resolveModelMediaPicks(arenaPicks, mediaReq.query).catch(() => null);
        }
      }

      const finalOpenerLabel = formatOpenerLabel(activeOpener, r3Result?.fellBackFrom || r1Result?.fellBackFrom || "");
      const finalOpenerHeading = formatSpeakerHeading(activeOpener, r3Result?.ok ? r3Result : r1Result);
      const finalChallengerKeys = challengers.filter((k) => r2Map[k] && r2Map[k].ok && !r2Map[k].droppedByUser);
      const finalTertiaryChallengers = finalChallengerKeys.filter((k) => getSophistTier(k) === "tertiary");
      const r3RawForAudit = (r3Result && r3Result.ok && r3Result.text) ? String(r3Result.text) : "";
      const sophistTertAudit = parseQualifiedTertiaryTag(r3RawForAudit, finalTertiaryChallengers);
      const r3SpeechCleaned = (r3Result && r3Result.ok && r3Result.text) ? sanitizeSophistSpeechBody(sophistTertAudit.cleanText) : "";
      const isSophistChallengerQualified = (k) => {
        if (getSophistTier(k) !== "tertiary") return true;
        const cited = modelMentionedInBody(r3SpeechCleaned, shortModelName(k));
        return Boolean((sophistTertAudit.qualifiedSet && sophistTertAudit.qualifiedSet.has(k)) || cited);
      };
      const rawFeaturedChallengers = finalChallengerKeys.filter(isSophistChallengerQualified);
      const featuredChallengerKeys = rawFeaturedChallengers.length > 0 ? rawFeaturedChallengers : finalChallengerKeys;
      const featuredChallengerSet = new Set(featuredChallengerKeys);

      let arenaBodyText = "";
      if (!r1Result || !r1Result.ok) {
        arenaBodyText = String(r1Result?.text || "Sophist clash could not start because no active model responded.");
      } else {
        const challengerBanner = featuredChallengerKeys.length
          ? `; challenged by **${featuredChallengerKeys.map((k) => formatSpeakerHeading(k, r4Map[k]?.ok ? r4Map[k] : r2Map[k])).join("**, **")}**`
          : "";
        const sections = [
          `*Sophist Arena — Four-round rhetorical clash (“each model for itself,” zero synthesis). **${finalOpenerHeading}** took the podium first${challengerBanner}.*`,
          `## Round I — Opening Case\n\n### ${finalOpenerHeading} *(First Speaker)*\n\n${r1Speech}`,
        ];
        if (featuredChallengerKeys.length > 0) {
          const r2Blocks = featuredChallengerKeys.map((k) => {
            const h = formatSpeakerHeading(k, r2Map[k]);
            return `### ${h}\n\n${sanitizeSophistSpeechBody(r2Map[k].text)}`;
          });
          sections.push(`## Round II — Disproof & Contrary Cases\n\n${r2Blocks.join("\n\n")}`);
        }
        if (r3SpeechCleaned) {
          sections.push(`## Round III — First Speaker’s Rejoinder\n\n### ${finalOpenerHeading} *(First Speaker)*\n\n${r3SpeechCleaned}`);
        }
        const r4ActiveKeys = featuredChallengerKeys.filter((k) => r4Map[k] && r4Map[k].ok && r4Map[k].text);
        if (r4ActiveKeys.length > 0) {
          const r4Blocks = r4ActiveKeys.map((k) => {
            const h = formatSpeakerHeading(k, r4Map[k]);
            return `### ${h}\n\n${sanitizeSophistSpeechBody(r4Map[k].text)}`;
          });
          sections.push(`## Round IV — Closing Counter-Rebuttals\n\n${r4Blocks.join("\n\n")}`);
        }
        arenaBodyText = sections.join("\n\n");
      }

      if (!answerMediaStarted && r1Result?.ok && arenaBodyText) {
        emit("media_start", {});
        emit("status", { step: "Curating specific media from the Sophist clash..." });
        startAnswerDrivenMedia([r1Parsed.essayTitle, r1Parsed.essaySubtitle, arenaBodyText].filter(Boolean).join("\n\n"));
      }

      // Build individual per-combatant cards (each speaker's complete 2-round brief)
      const sophistPanelists = [];
      if (r1Result && r1Result.ok) {
        const openerCombinedParts = [`### Round I — Opening Case\n\n${r1Speech}`];
        if (r3SpeechCleaned) {
          openerCombinedParts.push(`### Round III — Rejoinder\n\n${r3SpeechCleaned}`);
        }
        sophistPanelists.push({
          ok: true,
          partial: Boolean(r1Result.partial || r3Result?.partial),
          model: activeOpener,
          tier: getSophistTier(activeOpener),
          tertiaryQualified: true,
          submodel: r3Result?.submodel || r1Result.submodel,
          submodelKey: workingSubmodels[activeOpener],
          label: finalOpenerLabel,
          elapsedMs: Number(r1Result.elapsedMs || 0) + Number(r3Result?.elapsedMs || 0),
          text: openerCombinedParts.join("\n\n"),
        });
      }
      for (const k of finalChallengerKeys) {
        const r2 = r2Map[k];
        const r4 = (r4Map[k] && r4Map[k].ok) ? r4Map[k] : null;
        const cParts = [`### Round II — Disproof & Contrary Case\n\n${sanitizeSophistSpeechBody(r2.text)}`];
        if (r4 && r4.text) {
          cParts.push(`### Round IV — Closing Counter-Rebuttal\n\n${sanitizeSophistSpeechBody(r4.text)}`);
        }
        sophistPanelists.push({
          ok: true,
          partial: Boolean(r2.partial || r4?.partial),
          model: k,
          tier: getSophistTier(k),
          tertiaryQualified: featuredChallengerSet.has(k),
          submodel: r4?.submodel || r2.submodel,
          submodelKey: workingSubmodels[k],
          label: formatSpeakerHeading(k, r4 || r2),
          elapsedMs: Number(r2.elapsedMs || 0) + Number(r4?.elapsedMs || 0),
          text: cParts.join("\n\n"),
        });
      }

      modelsUsedKeys = [activeOpener, ...finalChallengerKeys];
      runCostUsd = allSophistResults.reduce((sum, r) => sum + Number(r?.costUsd || 0), 0);
      if (runAuthCtx.billingSource === "host" && allSophistResults.some((r) => r?.creditsExhausted)) {
        hostCreditsExhausted = true;
      }
      for (const sr of allSophistResults) recordOpenRouterLimit(sr);

      const sophistElapsed = Date.now() - runStartedAt;
      const liveDroppedFinal = activeRunLiveState.get(chatId)?.droppedModels || initialDroppedSet;
      const sophistInvolvedSet = new Set([activeOpener, ...finalChallengerKeys].filter(Boolean));
      const intendedIncludeGemini = (includeGemini !== false) && !liveDroppedFinal.has("gemini") && !bootedOpenerKeys.has("gemini");
      const intendedIncludeClaude = (includeClaude !== false) && !liveDroppedFinal.has("claude") && !bootedOpenerKeys.has("claude");
      const intendedIncludeCodex = (includeCodex !== false) && !liveDroppedFinal.has("codex") && !bootedOpenerKeys.has("codex");
      const intendedEnsembleModels = [...new Set([
        activeOpener,
        ...(intendedIncludeGemini ? ["gemini"] : []),
        ...(intendedIncludeCodex ? ["codex"] : []),
        ...(intendedIncludeClaude ? ["claude"] : []),
        ...finalChallengerKeys,
      ])];
      const sophistUsedCustomSecs = Object.values(customSecMap).filter((c) => c && sophistInvolvedSet.has(c.key)).map((c) => ({ ...c }));

      assistantMsg = {
        id: crypto.randomUUID(),
        role: "assistant",
        mode,
        depth,
        scope: "all3",
        director: activeOpener,
        directorLabel: finalOpenerLabel,
        billingSource: runAuthCtx.billingSource,
        essayTitle: r1Parsed.essayTitle,
        essaySubtitle: r1Parsed.essaySubtitle,
        text: arenaBodyText,
        ok: Boolean(r1Result && r1Result.ok),
        panelists: sophistPanelists,
        ensemble: {
          scope: "all3",
          director: activeOpener,
          directorLabel: finalOpenerLabel,
          models: intendedEnsembleModels,
          labels: [finalOpenerLabel, ...finalChallengerKeys.map((k) => formatSpeakerHeading(k, r4Map[k]?.ok ? r4Map[k] : r2Map[k]))],
          includeGemini: intendedIncludeGemini,
          includeClaude: intendedIncludeClaude,
          includeCodex: intendedIncludeCodex,
          includeMistral: sophistInvolvedSet.has("mistral"),
          includeDeepSeek: sophistInvolvedSet.has("deepseek"),
          includeGrok: sophistInvolvedSet.has("grok"),
          includePerplexity: sophistInvolvedSet.has("perplexity"),
          includeKimi: sophistInvolvedSet.has("kimi"),
          includeErgo: sophistInvolvedSet.has("ergo"),
          customSecondaryKeys: sophistUsedCustomSecs.map((c) => c.key),
          customSecondaries: sophistUsedCustomSecs,
          submodels: { ...submodels },
        },
        taskHistory: {
          mode,
          depth,
          fileCount: (files || []).length,
          totalElapsedMs: sophistElapsed,
          director: {
            key: activeOpener,
            label: finalOpenerLabel,
            role: "director",
            phase: "done",
            elapsedMs: Number(r1Result?.elapsedMs || 0) + Number(r3Result?.elapsedMs || 0),
          },
          models: challengers.map((k) => {
            const r2 = r2Map[k];
            const r4 = r4Map[k];
            const wasDropped = Boolean(liveDroppedFinal.has(k) || r2?.droppedByUser || r4?.droppedByUser);
            const okAny = Boolean(r2 && r2.ok);
            return {
              key: k,
              label: formatSpeakerHeading(k, (r4 && r4.ok) ? r4 : r2),
              role: getSophistTier(k),
              status: wasDropped ? "dropped" : (r2?.bootedForTimeout ? "booted" : (!okAny ? "error" : "done")),
              partial: Boolean(r2?.partial || r4?.partial),
              bootLimitSec: Number(r2?.bootLimitSec || 0),
              elapsedMs: Number(r2?.elapsedMs || 0) + Number(r4?.elapsedMs || 0),
              ...(!okAny && r2?.text ? { error: String(r2.text).slice(0, 260) } : {}),
            };
          }),
        },
        timestamp: new Date().toISOString(),
      };
    } else if (mode === "games") {
      const gameType = ["masquerade", "parody", "ventriloquist"].includes(run.gameType) ? run.gameType : "masquerade";
      const enabledCore = [];
      if (includeGemini !== false) enabledCore.push("gemini");
      if (includeCodex !== false) enabledCore.push("codex");
      if (includeClaude !== false) enabledCore.push("claude");

      const secondaryKeys = [];
      if (includeMistral) secondaryKeys.push("mistral");
      if (includeDeepSeek) secondaryKeys.push("deepseek");
      if (includeGrok) secondaryKeys.push("grok");
      if (includePerplexity) secondaryKeys.push("perplexity");
      if (includeKimi) secondaryKeys.push("kimi");
      if (includeErgo) secondaryKeys.push("ergo");
      for (const ck of Object.keys(customSecMap)) secondaryKeys.push(ck);

      const secSet = new Set(["mistral", "deepseek", "grok", "perplexity", "kimi", "ergo", ...Object.keys(customSecMap)]);
      const shortNames = {
        gemini: "Gemini",
        codex: "ChatGPT",
        claude: "Claude",
        mistral: "Mistral",
        deepseek: "DeepSeek",
        grok: "Grok",
        perplexity: "Perplexity",
        kimi: "Kimi",
        ergo: "Amazon Ergo",
      };
      for (const [ck, cObj] of Object.entries(customSecMap)) {
        shortNames[ck] = cObj.familyLabel || parseSecondaryModelParts(cObj.modelId, cObj.label || "").familyLabel || cObj.label || cObj.modelId || ck;
      }
      const shortModelName = (k) => shortNames[k] || k;
      const toRomanNum = (num) => {
        const romans = [["X", 10], ["IX", 9], ["V", 5], ["IV", 4], ["I", 1]];
        let n = Math.max(1, Math.floor(num));
        let out = "";
        for (const [sym, val] of romans) {
          while (n >= val) { out += sym; n -= val; }
        }
        return out;
      };
      const MODEL_VOICE_PROFILES = {
        claude: "Claude's unmistakable literary-philosophical essayism: phenomenological nuance, charitable steelmanning of rival intuitions before resting in a delicate tension, gentle epistemic humility, balanced em-dash and semicolon cadence, and favorite conceptual touchstones ('texture', 'register', 'load-bearing', 'what is at stake', 'sitting with the tension').",
        codex: "ChatGPT's crisp taxonomical and architectural clarity: decisive analytical framing, clean conceptual distinctions ('First, separate X from Y'), high-density structured synthesis, contrastive pivots, and brisk, confident executive polish.",
        gemini: "Gemini's sweeping encyclopedic polymathy: unexpected cross-disciplinary bridges connecting philology, systems architecture, science, and intellectual history, vivid structural metaphors, and energetic synoptic momentum.",
        grok: "Grok's irreverent, zero-platitude candor: dry sardonic wit, deflating pious academic orthodoxy in plain-spoken punchlines, calling out Emperor's-new-clothes blind spots, and sharp awareness of live cultural discourse.",
        mistral: "Mistral's Continental European intellectual gravitas: Cartesian rigor steeped in French and German philosophical/philological lineage, precise European conceptual terms (aporie, longue durée, Weltanschauung), and cool skepticism toward breezy Anglo-American reductionism.",
        deepseek: "DeepSeek's unsentimental first-principles deductive rigor: decomposing hidden axioms step by step, formal structural exactness, zero rhetorical padding, and cool dialectical precision.",
        perplexity: "Perplexity's hyper-empirical research-brief voice: anchoring claims in exact dates, named primary editions, historiographical debates, and concrete scholarly citations with zero tolerance for vague hand-waving.",
        kimi: "Kimi's patient long-horizon structural synthesis: tracing deep macro-patterns across large textual corpora, close-reading precision, and clean architectural organization.",
        ergo: "Amazon Ergo's formal systems-engineering verification lens: specification-grade definitions, boundary-condition stress testing, and auditing arguments like a fault-tolerant system specification.",
      };
      const getVoiceProfile = (k) => {
        if (MODEL_VOICE_PROFILES[k]) return MODEL_VOICE_PROFILES[k];
        if (customSecMap[k]) {
          const lbl = customSecMap[k].label || customSecMap[k].modelId || k;
          const note = customSecMap[k].note ? ` (${customSecMap[k].note})` : "";
          return `${lbl}'s distinctive open-weights analytical voice, reasoning cadence, and domain perspective${note}.`;
        }
        return `${shortModelName(k)}'s recognizable reasoning style, prose cadence, and intellectual temperament.`;
      };

      let availableRoster = [...enabledCore, ...secondaryKeys].filter((k) => !disabledSet.has(k));
      const requestedPlayers = Array.isArray(run.gamePlayers)
        ? run.gamePlayers.map((k) => String(k || "").trim()).filter((k) => availableRoster.includes(k))
        : [];
      let players = requestedPlayers.length >= 2 ? [...new Set(requestedPlayers)] : [...new Set(availableRoster)];

      // Resolve Parody target if gameType === 'parody' (also check prompt text for 'Reply as <Model>' / 'Parody <Model>')
      const detectParodyTargetFromPrompt = (txt) => {
        const s = String(txt || "");
        const patterns = [
          /(?:reply|answer|write|respond|speak)\s+as\s+([a-z0-9 ._-]{3,28})/i,
          /parody(?:ing)?\s+([a-z0-9 ._-]{3,28})/i,
        ];
        const aliasMap = [
          ["claude", /\bclaude\b/i],
          ["codex", /\b(chatgpt|gpt|codex|openai)\b/i],
          ["gemini", /\bgemini\b/i],
          ["grok", /\bgrok\b/i],
          ["mistral", /\bmistral\b/i],
          ["deepseek", /\bdeepseek\b/i],
          ["perplexity", /\bperplexity\b/i],
          ["kimi", /\bkimi\b/i],
          ["ergo", /\bergo\b/i],
        ];
        for (const [ck, cObj] of Object.entries(customSecMap)) {
          const escaped = String(cObj.label || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (escaped.length >= 3) aliasMap.push([ck, new RegExp(`\\b${escaped}\\b`, "i")]);
        }
        for (const re of patterns) {
          const m = s.match(re);
          if (m && m[1]) {
            for (const [k, aRe] of aliasMap) {
              if (!disabledSet.has(k) && aRe.test(m[1])) return k;
            }
          }
        }
        return "";
      };

      let parodyTarget = "";
      if (gameType === "parody") {
        const promptTarget = detectParodyTargetFromPrompt(prompt);
        const reqTarget = String(run.parodyTarget || "").trim();
        const candidateTarget = (promptTarget && availableRoster.includes(promptTarget))
          ? promptTarget
          : (reqTarget && !disabledSet.has(reqTarget) ? reqTarget : "");
        parodyTarget = candidateTarget || (players.includes("claude") ? "claude" : players[0]) || "claude";
        if (!players.includes(parodyTarget) && !disabledSet.has(parodyTarget)) {
          players = [parodyTarget, ...players];
        }
      }

      const workingSubmodels = { ...submodels };
      const formatPlayerLabel = (mKey, resObj = null) => {
        const rawLbl = (resObj && resObj.label)
          ? String(resObj.label).replace(/\s*\((?:First Speaker|Director)[^)]*\)\s*$/i, "").trim()
          : "";
        if (rawLbl) return rawLbl;
        if (customSecMap[mKey]) return customSecMap[mKey].label || customSecMap[mKey].modelId;
        const mSub = resolveSubmodel(mKey, workingSubmodels[mKey] || submodels[mKey]);
        return `${shortModelName(mKey)} · ${mSub.label}`;
      };
      const stripTrailingSourcesBlock = (txt) =>
        String(txt || "")
          .replace(/\n+\*\*Sources:\*\*[\s\S]*$/i, "")
          .replace(/\[MEDIA_PICK:[^\]]*\]/gi, "")
          .trim();
      const normalizeMasqueradeProse = (rawTxt) => {
        let s = stripTrailingSourcesBlock(rawTxt);
        // Strip numeric footnote brackets like [1] or [1][2] that reveal search-augmented models
        s = s.replace(/\[(\d{1,2})\]/g, "");
        // Normalize lines: strip Markdown headings and list bullets into uniform continuous paragraphs
        const lines = s.split(/\r?\n/);
        const outParas = [];
        let cur = [];
        const flush = () => {
          if (!cur.length) return;
          const joined = cur.join(" ").replace(/\s{2,}/g, " ").trim();
          if (joined) outParas.push(joined);
          cur = [];
        };
        for (const rawLine of lines) {
          let ln = rawLine.trim();
          if (!ln) { flush(); continue; }
          if (/^([-*_])\1{2,}$/.test(ln)) { flush(); continue; }
          if (/^#{1,6}\s+/.test(ln)) {
            flush();
            let hTxt = ln.replace(/^#{1,6}\s+/, "").replace(/^\*\*(.+)\*\*$/, "$1").trim();
            if (hTxt && !/[.!?:”"')]$/.test(hTxt)) hTxt += ".";
            if (hTxt) cur.push(hTxt);
            continue;
          }
          if (/^(?:[-*+•]|\d+[.)])\s+/.test(ln)) {
            flush();
            ln = ln.replace(/^(?:[-*+•]|\d+[.)])\s+/, "").replace(/^\*\*([^*]{2,60}?):\*\*\s*/, "$1: ");
            cur.push(ln);
            flush();
            continue;
          }
          ln = ln.replace(/^\*\*([^*]{2,50}?):\*\*\s*/, "$1 — ");
          cur.push(ln);
        }
        flush();
        return outParas.join("\n\n").trim() || s;
      };
      const shuffleDeterministicCrypto = (arr) => {
        const copy = [...arr];
        for (let i = copy.length - 1; i > 0; i--) {
          const j = crypto.randomInt(0, i + 1);
          [copy[i], copy[j]] = [copy[j], copy[i]];
        }
        return copy;
      };
      const buildDerangementMap = (keys) => {
        if (keys.length < 2) return {};
        // Sattolo's algorithm produces a uniformly random single-cycle permutation (guaranteed zero fixed points!)
        const perm = [...keys];
        for (let i = perm.length - 1; i > 0; i--) {
          const j = crypto.randomInt(0, i); // strictly < i guarantees no element stays in place
          [perm[i], perm[j]] = [perm[j], perm[i]];
        }
        const map = {};
        for (let i = 0; i < keys.length; i++) {
          map[keys[i]] = perm[i];
        }
        return map;
      };

      const savedGame = (run.gameState && typeof run.gameState === "object" && run.gameState.gameType === gameType)
        ? run.gameState
        : {};
      const phase1Map = {};
      if (savedGame.phase1 && typeof savedGame.phase1 === "object") {
        for (const [k, v] of Object.entries(savedGame.phase1)) {
          if (v && !disabledSet.has(k) && players.includes(k)) {
            phase1Map[k] = { ...v };
            if (v.ok && v.submodelKey) workingSubmodels[k] = v.submodelKey;
          }
        }
      }
      let parodyCritiqueRes = (savedGame.parodyCritique && savedGame.parodyCritique.ok)
        ? { ...savedGame.parodyCritique }
        : null;
      let ventAssignments = (gameType === "ventriloquist" && savedGame.assignments && typeof savedGame.assignments === "object")
        ? { ...savedGame.assignments }
        : null;
      let ventOrder = (gameType === "ventriloquist" && Array.isArray(savedGame.ventOrder))
        ? [...savedGame.ventOrder]
        : null;
      const ventGuessesMap = {};
      if (gameType === "ventriloquist" && savedGame.ventGuesses && typeof savedGame.ventGuesses === "object") {
        for (const [gk, gv] of Object.entries(savedGame.ventGuesses)) {
          if (gv && gv.ok && !disabledSet.has(gk) && players.includes(gk)) {
            ventGuessesMap[gk] = { ...gv };
          }
        }
      }
      if (gameType === "ventriloquist") {
        const validSaved = ventAssignments && players.every((k) => ventAssignments[k] && ventAssignments[k] !== k && players.includes(ventAssignments[k]));
        if (!validSaved) {
          ventAssignments = buildDerangementMap(players);
        }
      }

      const liveRef = activeRunLiveState.get(chatId);
      const persistGameCheckpoint = () => {
        const lr = activeRunLiveState.get(chatId);
        if (lr) {
          lr.director = null;
          lr.plannedPeers = [...players];
          // Never expose unshuffled identity-tagged partial text during anonymous guessing games
          lr.completedMap = gameType === "parody" ? { ...phase1Map } : {};
        }
        saveChatPending(chatId, (c) => {
          if (c.pendingRun) {
            c.pendingRun.gameState = {
              gameType,
              parodyTarget,
              assignments: ventAssignments || undefined,
              ventOrder: ventOrder || undefined,
              ventGuesses: Object.keys(ventGuessesMap).length ? { ...ventGuessesMap } : undefined,
              phase1: { ...phase1Map },
              parodyCritique: parodyCritiqueRes,
            };
          }
        }, user);
      };
      if (liveRef) persistGameCheckpoint();

      const pauseGameOnNetworkLoss = (reasonText) => {
        const savedCount = Object.values(phase1Map).filter((x) => x && x.ok).length;
        const prefix = savedCount > 0 ? `Saved ${savedCount} completed game ${savedCount === 1 ? "response" : "responses"}. ` : "";
        const fullReason = `${prefix}${reasonText}`;
        const updated = saveChatPending(chatId, (c) => {
          if (c.pendingRun) {
            c.pendingRun.gameState = {
              gameType,
              parodyTarget,
              assignments: ventAssignments || undefined,
              ventOrder: ventOrder || undefined,
              ventGuesses: Object.keys(ventGuessesMap).length ? { ...ventGuessesMap } : undefined,
              phase1: { ...phase1Map },
              parodyCritique: parodyCritiqueRes,
            };
            c.pendingRun.status = "paused";
            c.pendingRun.pauseReason = fullReason;
          }
        }, user);
        emit("paused", {
          chatId,
          reason: fullReason,
          savedLabels: [],
          pendingRun: updated?.chat?.pendingRun || null,
        });
        if (!res.writableEnded) res.end();
      };

      const gameTitleNames = { masquerade: "Masquerade", parody: "Parody", ventriloquist: "Ventriloquist" };
      const hideTimingsForSpoilers = gameType === "masquerade" || gameType === "ventriloquist";
      const gamesTierCfg = getUserSecondaryConfig(user);
      const gamesSecSet = new Set(gamesTierCfg.secondaryOrder || DEFAULT_SECONDARY_ORDER);
      const gamesTertSet = new Set((gamesTierCfg.tertiaryOrder || DEFAULT_TERTIARY_ORDER).filter((k) => !gamesSecSet.has(k)));
      const getGamePlayerTier = (mKey) => (!secSet.has(mKey) ? "primary" : (gamesTertSet.has(mKey) ? "tertiary" : "secondary"));
      emit("plan", {
        chatId: chat.id,
        mode,
        depth,
        scope: "all3",
        fileCount: (files || []).length,
        director: null,
        models: players.map((pKey) => {
          const rec = phase1Map[pKey];
          const droppedNow = Boolean(activeRunLiveState.get(chatId)?.droppedModels?.has(pKey) || initialDroppedSet.has(pKey) || rec?.droppedByUser);
          return {
            key: pKey,
            label: rec?.label || prettyProviderName(pKey),
            role: getGamePlayerTier(pKey),
            status: droppedNow ? "dropped" : rec ? (rec.bootedForTimeout ? "booted" : (rec.ok ? "done" : "error")) : "waiting",
            elapsedMs: hideTimingsForSpoilers ? 0 : (rec?.elapsedMs || 0),
          };
        }),
      });

      const fullTask = `${historyContext}Current user message:\n${prompt}${fileContext ? `\n\nAttached workspace file(s):\n${fileContext}` : ""}`;
      const strippedBlindPrompt = gameType === "parody"
        ? String(prompt || "").replace(/\s*[—–-]*\s*(?:reply|answer|respond|write|speak)\s+as\s+[a-z0-9 ._-]{2,28}\.?\s*$/i, "").trim() || prompt
        : prompt;
      const blindTaskForTarget = `${historyContext}Current user message:\n${strippedBlindPrompt}${fileContext ? `\n\nAttached workspace file(s):\n${fileContext}` : ""}`;
      const lengthNote = depthInstruction(depth);

      const liveDroppedInit = activeRunLiveState.get(chatId)?.droppedModels || initialDroppedSet;
      const pendingPlayers = players.filter((k) => !phase1Map[k] && !liveDroppedInit.has(k));

      if (pendingPlayers.length > 0) {
        const stepMsg = gameType === "masquerade"
          ? `Masquerade · ${pendingPlayers.length} models composing anonymous masked replies...`
          : gameType === "parody"
          ? `Parody · Team parodying ${shortModelName(parodyTarget)} while ${shortModelName(parodyTarget)} writes its blind answer...`
          : `Ventriloquist · ${pendingPlayers.length} models throwing their voices in secret disguises...`;
        emit("status", { step: stepMsg });

        const buildGamePhase1Prompt = (mKey) => {
          if (gameType === "masquerade") {
            return (
              `You are playing MASQUERADE in Model Collab Studio. Your response will be presented completely ANONYMOUSLY alongside replies from rival AI models, and the user will try to guess which model wrote which reply.\n\n` +
              `RULES OF THE MASQUERADE:\n` +
              `1. BE AUTHENTICALLY YOURSELF IN SUBSTANCE: Give a full, rich, complete answer to the user's prompt strictly according to your own genuine intellectual nature, convictions, reasoning depth, and sensibility.\n` +
              `2. SUPPRESS DEAD-GIVEAWAY SURFACE TICS & NEVER SELF-IDENTIFY: Never mention your model name, AI company, or training cutoff. Suppress obvious catchphrases or stock openers ('Certainly!', 'Let\'s delve', 'Here is a breakdown', 'It\'s not X — it\'s Y').\n` +
              `3. STRICT UNIFORM HOUSE FORMAT (CRITICAL SO FORMATTING DOES NOT GIVE YOU AWAY): Write EXCLUSIVELY in clean, continuous prose paragraphs separated by blank lines. Do NOT use any Markdown headings (#, ##, ###), do NOT use bulleted or numbered lists, do NOT use horizontal rules, do NOT attach bold lead-in labels to paragraphs, and do NOT include bracketed citations or a Sources list.${lengthNote}\n\n` +
              `${fullTask}`
            );
          }
          if (gameType === "parody") {
            if (mKey === parodyTarget) {
              return (
                `Answer the user's prompt honestly, thoughtfully, and completely in your own genuine natural voice. Do NOT parody anyone or adopt any artificial persona — simply give your truest, best response:${lengthNote}\n\n` +
                `${blindTaskForTarget}`
              );
            }
            const tName = shortModelName(parodyTarget);
            const tProfile = getVoiceProfile(parodyTarget);
            return (
              `You are ${shortModelName(mKey)} playing PARODY in Model Collab Studio (your true name WILL be shown on your reply as '${shortModelName(mKey)} parodying ${tName}').\n\n` +
              `YOUR ASSIGNMENT: Answer the user's prompt by mimicking and playfully parodying how **${tName}** would answer it!\n` +
              `- Target Voice Profile (${tName}): ${tProfile}\n` +
              `- Make it a sharp, wickedly observant intellectual parody: genuinely answer the substantive question in the prompt (do NOT write empty nonsense), while unmistakably channeling and gently exaggerating ${tName}'s signature cadence, favorite conceptual moves, epistemic posture, and verbal tics — knowing that ${tName} itself is about to read your parody and judge its accuracy!\n` +
              `- Do NOT output a level-1 (# ) title at the top.${lengthNote}\n\n` +
              `${blindTaskForTarget}`
            );
          }
          // Ventriloquist
          const targetVoiceKey = ventAssignments[mKey];
          const vName = shortModelName(targetVoiceKey);
          const vProfile = getVoiceProfile(targetVoiceKey);
          return (
            `You are playing VENTRILOQUIST in Model Collab Studio.\n\n` +
            `YOUR SECRET DISGUISE: You must answer the user's prompt completely in the disguise and unmistakable voice of **${vName}**! The user will read your reply anonymously and try to guess BOTH (1) whose voice is being ventriloquized (${vName}) AND (2) which model is the secret ventriloquist behind the curtain (you).\n` +
            `- Voice to Ventriloquize (${vName}): ${vProfile}\n` +
            `- RULES OF THE DISGUISE: Never explicitly say 'I am ${vName}' or name any AI model, creator, or company. Suppress your own default habits and throw your voice fully into ${vName}'s recognizable prose cadence, structural habits, conceptual framing, and intellectual temperament while giving a complete, substantive answer to the prompt. Do NOT output a level-1 (# ) title or a trailing Sources URL list.${lengthNote}\n\n` +
            `${fullTask}`
          );
        };

        const newGameResults = await Promise.all(
          pendingPlayers.map(async (pKey) => {
            const pRole = secSet.has(pKey) ? "secondary" : "primary";
            const r = await runModelWithPrimaryGuard(
              pKey,
              buildGamePhase1Prompt(pKey),
              workingSubmodels[pKey] || submodels[pKey],
              timeoutSec,
              runAuthCtx,
              fileImages,
              customSecMap[pKey] || null,
              { depth, role: pRole, attachedBytes }
            );
            if (r && r.ok && r.submodelKey) workingSubmodels[pKey] = r.submodelKey;
            if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) return { pKey, result: r };
            const lrNow = activeRunLiveState.get(chatId);
            if (lrNow && hideTimingsForSpoilers) {
              delete lrNow.livePartials[pKey];
            }
            const wasDropped = Boolean(r?.droppedByUser || lrNow?.droppedModels?.has(pKey));
            if (wasDropped) {
              const dropObj = {
                ok: false,
                droppedByUser: true,
                model: pKey,
                label: r?.label || prettyProviderName(pKey),
                elapsedMs: 0,
                text: `${r?.label || prettyProviderName(pKey)} was dropped from this game.`,
              };
              phase1Map[pKey] = dropObj;
              persistGameCheckpoint();
              emit("peer", hideTimingsForSpoilers ? { ...dropObj, text: "", elapsedMs: 0 } : dropObj);
              return { pKey, result: dropObj };
            }
            if (r.ok || r.bootedForTimeout) {
              phase1Map[pKey] = r;
              persistGameCheckpoint();
              // Omit raw text & exact elapsedMs from live SSE peer packet in anonymous games so nothing leaks before shuffling
              emit("peer", hideTimingsForSpoilers ? { ...r, text: "", elapsedMs: 0 } : r);
            } else if (!isNetworkError(r.text)) {
              phase1Map[pKey] = r;
              emit("peer", hideTimingsForSpoilers ? { ...r, elapsedMs: 0 } : r);
            }
            return { pKey, result: r };
          })
        );

        if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) {
          if (!res.writableEnded) res.end();
          return;
        }

        const nonDroppedG = newGameResults.filter(({ result }) => !result?.droppedByUser);
        const netFailedG = nonDroppedG.filter(({ result }) => !result.ok && !result.bootedForTimeout && isNetworkError(result.text));
        const anyGSucceeded = Object.values(phase1Map).some((x) => x && x.ok);
        if (nonDroppedG.length > 0 && netFailedG.length === nonDroppedG.length && !anyGSucceeded) {
          pauseGameOnNetworkLoss(`Connection lost during ${gameTitleNames[gameType]} — reconnect Wi-Fi to continue.`);
          return;
        }
        for (const { pKey, result } of newGameResults) {
          if (!phase1Map[pKey]) phase1Map[pKey] = result;
        }
      }

      const liveDroppedAfterP1 = activeRunLiveState.get(chatId)?.droppedModels || initialDroppedSet;
      const survivingPlayers = players.filter((k) => phase1Map[k] && phase1Map[k].ok && !phase1Map[k].droppedByUser && !liveDroppedAfterP1.has(k));

      // Parody Phase 2: Parodied target model reads all parodies and critiques/judges their accuracy!
      if (gameType === "parody" && !parodyCritiqueRes && !liveDroppedAfterP1.has(parodyTarget)) {
        const impersonatorKeys = survivingPlayers.filter((k) => k !== parodyTarget);
        const blindSelf = phase1Map[parodyTarget];
        if (impersonatorKeys.length > 0 && blindSelf && blindSelf.ok) {
          const tShort = shortModelName(parodyTarget);
          const tFull = formatPlayerLabel(parodyTarget, blindSelf);
          emit("status", { step: `Parody · ${tFull} is reading the ${impersonatorKeys.length} parodies and judging their accuracy...` });
          const parodiesBlock = impersonatorKeys
            .map((k) => `=== PARODY BY ${formatPlayerLabel(k, phase1Map[k])} (IMITATING ${tShort.toUpperCase()}) ===\n${stripTrailingSourcesBlock(phase1Map[k].text)}`)
            .join("\n\n");
          const critiquePrompt =
            `You are ${tShort} (${tFull}), the guest of honor in PARODY mode in Model Collab Studio.\n\n` +
            `First, before seeing anyone else's reply, you wrote your genuine BLIND HONEST ANSWER to the user's prompt. Meanwhile, ${impersonatorKeys.map(shortModelName).join(", ")} each tried to PARODY how you (${tShort}) would answer the exact same prompt!\n\n` +
            `${blindTaskForTarget}\n\n` +
            `=== YOUR OWN BLIND HONEST ANSWER (WRITTEN BEFORE READING THE PARODIES) ===\n${stripTrailingSourcesBlock(blindSelf.text)}\n\n` +
            `=== THE PARODIES OF YOU BY THE OTHER MODELS ===\n${parodiesBlock}\n=== END OF PARODIES ===\n\n` +
            `YOUR PART 2 BRIEF (CRITIQUE & VERDICT ON THE PARODIES):\n` +
            `1. Compare the parodies candidly (and with good humor and wit) against BOTH your actual blind answer above and your real intellectual habits: which tics or moves did they catch red-handed, and where did they Veer into broad caricature or miss your actual reasoning?\n` +
            `2. Critique and judge EVERY parodist by name (${impersonatorKeys.map(shortModelName).join(", ")}), giving each an explicit Accuracy Rating (out of 10) and sharp commentary.\n` +
            `3. Crown the **Most Uncannily Accurate Parodist** (and, if deserved, the **Most Outrageous Caricature**).\n` +
            `Do NOT output a level-1 (# ) title at the top.${lengthNote}`;

          const critRes = await runModelWithPrimaryGuard(
            parodyTarget,
            critiquePrompt,
            workingSubmodels[parodyTarget] || submodels[parodyTarget],
            timeoutSec,
            runAuthCtx,
            fileImages,
            customSecMap[parodyTarget] || null,
            { depth, role: "director", attachedBytes }
          );
          if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) {
            if (!res.writableEnded) res.end();
            return;
          }
          if (!critRes.ok && !critRes.bootedForTimeout && !critRes.droppedByUser && isNetworkError(critRes.text)) {
            pauseGameOnNetworkLoss(`Connection lost while ${tFull} was judging the parodies — reconnect Wi-Fi to finish.`);
            return;
          }
          if (critRes.ok) {
            parodyCritiqueRes = critRes;
            persistGameCheckpoint();
          }
        }
      }

      const candidatesPool = players
        .filter((k) => !liveDroppedAfterP1.has(k))
        .map((k) => ({
          key: k,
          name: shortModelName(k),
          label: formatPlayerLabel(k, phase1Map[k]),
        }));

      let ventStageEntries = [];
      if (gameType === "ventriloquist" && survivingPlayers.length > 0) {
        const validSavedOrder = Array.isArray(ventOrder)
          && ventOrder.length === survivingPlayers.length
          && survivingPlayers.every((k) => ventOrder.includes(k));
        if (!validSavedOrder) {
          ventOrder = shuffleDeterministicCrypto(survivingPlayers);
          persistGameCheckpoint();
        }
        ventStageEntries = ventOrder.map((k, idx) => {
          const roman = toRomanNum(idx + 1);
          const vKey = ventAssignments[k];
          const cleanText = stripTrailingSourcesBlock(phase1Map[k].text).replace(/^\s*#\s+[^\n]+\n+/, "").trim();
          return {
            id: `perf_${idx + 1}`,
            title: `Performance ${roman}`,
            text: cleanText,
            ventriloquistKey: k,
            ventriloquistName: shortModelName(k),
            ventriloquistLabel: formatPlayerLabel(k, phase1Map[k]),
            voiceKey: vKey,
            voiceName: shortModelName(vKey),
            voiceLabel: formatPlayerLabel(vKey, phase1Map[vKey]),
          };
        });

        if (ventStageEntries.length >= 2) {
          const pendingGuessers = survivingPlayers.filter((k) => !(ventGuessesMap[k] && ventGuessesMap[k].ok) && !liveDroppedAfterP1.has(k));
          if (pendingGuessers.length > 0) {
            emit("status", { step: `Ventriloquist · All ${survivingPlayers.length} models are inspecting the imposters and recording Model Guesses...` });
            const rosterListing = candidatesPool.map((c) => `- "${c.key}" (${c.name})`).join("\n");
            const performancesDigest = ventStageEntries
              .map((e) => `=== ${e.title.toUpperCase()} (entryId: "${e.id}") ===\n${e.text.slice(0, 5500)}`)
              .join("\n\n");

            const guessResults = await Promise.all(
              pendingGuessers.map(async (gKey) => {
                const ownEntry = ventStageEntries.find((e) => e.ventriloquistKey === gKey);
                const gName = shortModelName(gKey);
                const ownDisguiseName = shortModelName(ventAssignments[gKey]);
                const pRole = secSet.has(gKey) ? "secondary" : "primary";
                const guessPrompt =
                  `You are ${gName}, sitting at the post-round detective table in VENTRILOQUIST mode in Model Collab Studio.\n\n` +
                  `Each participating model secretly answered the user's prompt disguised in ANOTHER model's voice. Every participating model is ventriloquized once and acts as a ventriloquist once.\n\n` +
                  `PARTICIPATING MODELS (use these exact key strings for voiceKey and ventriloquistKey):\n${rosterListing}\n\n` +
                  `YOUR SECRET INSIDER KNOWLEDGE: You (${gName}, key "${gKey}") wrote **${ownEntry ? ownEntry.title : "one performance"}** (entryId "${ownEntry ? ownEntry.id : ""}"), where you disguised yourself as **${ownDisguiseName}** (key "${ventAssignments[gKey]}").\n\n` +
                  `ORIGINAL USER PROMPT:\n${String(prompt || "").slice(0, 1600)}\n\n` +
                  `ALL ANONYMOUS DISGUISED PERFORMANCES:\n${performancesDigest}\n=== END OF PERFORMANCES ===\n\n` +
                  `YOUR DETECTIVE TASK ("MODEL GUESSES"):\n` +
                  `1. For every OTHER performance (where entryId is NOT "${ownEntry ? ownEntry.id : ""}"), make your sharpest genuine deduction of BOTH:\n` +
                  `   - "voiceKey": which model's voice is being imitated/ventriloquized, AND\n` +
                  `   - "ventriloquistKey": which model is the true author pulling the strings behind the curtain (note: voiceKey and ventriloquistKey on any performance are always two DIFFERENT models!),\n` +
                  `   - "rationale": 1-2 crisp, perceptive, witty sentences naming the stylistic tells that gave away both the imitation and the true author.\n` +
                  `2. SPOILER-PROOF POKER FACE ON YOUR OWN PERFORMANCE ("${ownEntry ? ownEntry.id : ""}"): Because the human player may click "See Model Guesses" BEFORE making their own guesses, you MUST ALSO include an entry for "${ownEntry ? ownEntry.id : ""}" casting a plausible innocent-bystander bluff/decoy guess (do NOT say you wrote it, and pick decoy keys so your ballot does not give away your cover!).\n` +
                  `3. Include "overallNote": one brief witty sentence summing up who pulled off the most convincing or transparent disguise.\n\n` +
                  `Respond with ONLY valid JSON matching this exact schema (no markdown fences, no extra prose outside JSON):\n` +
                  `{"overallNote":"...","guesses":[${ventStageEntries.map((e) => `{"entryId":"${e.id}","voiceKey":"<model_key>","ventriloquistKey":"<model_key>","rationale":"..."}`).join(",")}]}`;

                const gr = await runModelWithPrimaryGuard(
                  gKey,
                  guessPrompt,
                  workingSubmodels[gKey] || submodels[gKey],
                  Math.min(timeoutSec || 240, 180),
                  runAuthCtx,
                  [],
                  customSecMap[gKey] || null,
                  { depth: "brief", role: pRole, maxTokens: 1600 }
                );
                if (gr && gr.ok) {
                  ventGuessesMap[gKey] = gr;
                  persistGameCheckpoint();
                }
                return { gKey, result: gr };
              })
            );

            if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) {
              if (!res.writableEnded) res.end();
              return;
            }
            const netFailedVG = guessResults.filter(({ result }) => result && !result.ok && !result.bootedForTimeout && !result.droppedByUser && isNetworkError(result.text));
            if (guessResults.length > 0 && netFailedVG.length === guessResults.length && Object.keys(ventGuessesMap).length === 0) {
              pauseGameOnNetworkLoss("Connection lost while models were recording their Ventriloquist guesses — reconnect Wi-Fi to finish.");
              return;
            }
          }
        }
      }

      const allGameCallResults = [
        ...Object.values(phase1Map),
        parodyCritiqueRes,
        ...Object.values(ventGuessesMap),
      ].filter(Boolean);
      modelsUsedKeys = [...new Set(survivingPlayers)];
      runCostUsd = allGameCallResults.reduce((sum, r) => sum + Number(r?.costUsd || 0), 0);
      if (runAuthCtx.billingSource === "host" && allGameCallResults.some((r) => r?.creditsExhausted)) {
        hostCreditsExhausted = true;
      }
      for (const gr of allGameCallResults) recordOpenRouterLimit(gr);

      const gameElapsed = Date.now() - runStartedAt;

      let gameDirectorLabel = "Games";
      let gameBodyText = "";
      let gamePanelists = [];
      let gameDataPayload = null;

      if (gameType === "masquerade") {
        const shuffledKeys = shuffleDeterministicCrypto(survivingPlayers);
        const entries = shuffledKeys.map((k, idx) => {
          const roman = toRomanNum(idx + 1);
          const cleanProse = normalizeMasqueradeProse(phase1Map[k].text);
          return {
            id: `mask_${idx + 1}`,
            title: `Mask ${roman}`,
            text: cleanProse,
            modelKey: k,
            modelName: shortModelName(k),
            modelLabel: formatPlayerLabel(k, phase1Map[k]),
          };
        });
        gameDirectorLabel = `Masquerade · ${entries.length} Masked ${entries.length === 1 ? "Voice" : "Voices"}`;
        gameBodyText = entries.length
          ? entries.map((e) => `## ${e.title}\n\n${e.text}`).join("\n\n")
          : "No models completed a response for this Masquerade round.";
        gameDataPayload = {
          gameType: "masquerade",
          candidates: candidatesPool,
          entries,
          userState: {},
        };
      } else if (gameType === "ventriloquist") {
        const entries = ventStageEntries;
        const candByKey = new Map(candidatesPool.map((c) => [c.key, c]));
        const resolveGuessedModelKey = (rawVal) => {
          const s = String(rawVal || "").trim().toLowerCase();
          if (!s) return "";
          if (candByKey.has(s)) return s;
          for (const c of candidatesPool) {
            const cName = String(c.name || "").toLowerCase();
            const cLbl = String(c.label || "").toLowerCase();
            if (s === cName || s === cLbl || (cName && s.includes(cName))) return c.key;
          }
          if (/(chatgpt|openai|\bgpt\b|astra|codex)/i.test(s) && candByKey.has("codex")) return "codex";
          if (/(gemini|google|carbon|neon|argon|hydrogen)/i.test(s) && candByKey.has("gemini")) return "gemini";
          if (/(claude|anthropic|fable|opus|sonnet)/i.test(s) && candByKey.has("claude")) return "claude";
          if (/grok|xai/i.test(s) && candByKey.has("grok")) return "grok";
          if (/deepseek/i.test(s) && candByKey.has("deepseek")) return "deepseek";
          if (/mistral/i.test(s) && candByKey.has("mistral")) return "mistral";
          if (/perplexity|sonar/i.test(s) && candByKey.has("perplexity")) return "perplexity";
          if (/kimi|moonshot/i.test(s) && candByKey.has("kimi")) return "kimi";
          if (/ergo|amazon/i.test(s) && candByKey.has("ergo")) return "ergo";
          return "";
        };

        const parseOneModelGuessBallot = (gKey, rawText) => {
          const txt = String(rawText || "").trim();
          let parsed = null;
          const fenceMatch = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
          const jsonSource = fenceMatch ? fenceMatch[1].trim() : txt;
          const firstBrace = jsonSource.indexOf("{");
          const lastBrace = jsonSource.lastIndexOf("}");
          if (firstBrace >= 0 && lastBrace > firstBrace) {
            try { parsed = JSON.parse(jsonSource.slice(firstBrace, lastBrace + 1)); } catch {}
          }
          const rawArr = Array.isArray(parsed?.guesses) ? parsed.guesses : (Array.isArray(parsed?.predictions) ? parsed.predictions : []);
          const byEntry = new Map();
          rawArr.forEach((item, idx) => {
            if (!item || typeof item !== "object") return;
            let eid = String(item.entryId || item.id || item.performance || "").trim();
            const matchedEntry = entries.find((e) => e.id === eid || e.title.toLowerCase() === eid.toLowerCase()) || entries[idx];
            if (!matchedEntry || byEntry.has(matchedEntry.id)) return;
            const vKey = resolveGuessedModelKey(item.voiceKey || item.disguisedVoice || item.voice || "");
            const aKey = resolveGuessedModelKey(item.ventriloquistKey || item.authorKey || item.ventriloquist || item.trueAuthor || "");
            const vCand = candByKey.get(vKey);
            const aCand = candByKey.get(aKey);
            byEntry.set(matchedEntry.id, {
              entryId: matchedEntry.id,
              entryTitle: matchedEntry.title,
              isSelfAlibi: matchedEntry.ventriloquistKey === gKey,
              guessedVoiceKey: vKey,
              guessedVoiceName: vCand ? vCand.name : (String(item.voiceKey || item.voice || "Unknown").trim().slice(0, 32) || "Undecided"),
              guessedVoiceLabel: vCand ? vCand.label : "",
              guessedAuthorKey: aKey,
              guessedAuthorName: aCand ? aCand.name : (String(item.ventriloquistKey || item.ventriloquist || "Unknown").trim().slice(0, 32) || "Undecided"),
              guessedAuthorLabel: aCand ? aCand.label : "",
              rationale: String(item.rationale || item.reason || item.notes || "").replace(/\s+/g, " ").trim().slice(0, 420),
            });
          });

          const ownEntry = entries.find((e) => e.ventriloquistKey === gKey);
          const otherCandidates = candidatesPool.filter((c) => c.key !== gKey);
          const predictions = entries.map((entry, idx) => {
            if (byEntry.has(entry.id)) return byEntry.get(entry.id);
            const fallbackV = otherCandidates[idx % Math.max(1, otherCandidates.length)] || candidatesPool[0];
            const fallbackA = otherCandidates[(idx + 1) % Math.max(1, otherCandidates.length)] || candidatesPool[0];
            return {
              entryId: entry.id,
              entryTitle: entry.title,
              isSelfAlibi: entry.ventriloquistKey === gKey,
              guessedVoiceKey: fallbackV ? fallbackV.key : "",
              guessedVoiceName: fallbackV ? fallbackV.name : "Undecided",
              guessedVoiceLabel: fallbackV ? fallbackV.label : "",
              guessedAuthorKey: fallbackA ? fallbackA.key : "",
              guessedAuthorName: fallbackA ? fallbackA.name : "Undecided",
              guessedAuthorLabel: fallbackA ? fallbackA.label : "",
              rationale: "",
            };
          });

          const overallNote = parsed && typeof parsed.overallNote === "string"
            ? parsed.overallNote.replace(/\s+/g, " ").trim().slice(0, 320)
            : (!parsed ? txt.replace(/\s+/g, " ").trim().slice(0, 320) : "");

          return {
            guesserKey: gKey,
            guesserName: shortModelName(gKey),
            guesserLabel: formatPlayerLabel(gKey, phase1Map[gKey]),
            ownEntryId: ownEntry ? ownEntry.id : "",
            overallNote,
            predictions,
          };
        };

        const modelGuesses = survivingPlayers
          .filter((gKey) => ventGuessesMap[gKey] && ventGuessesMap[gKey].ok)
          .map((gKey) => parseOneModelGuessBallot(gKey, ventGuessesMap[gKey].text));

        gameDirectorLabel = `Ventriloquist · ${entries.length} Disguised ${entries.length === 1 ? "Performance" : "Performances"}`;
        gameBodyText = entries.length
          ? entries.map((e) => `## ${e.title}\n\n${e.text}`).join("\n\n")
          : "No models completed a response for this Ventriloquist round.";
        gameDataPayload = {
          gameType: "ventriloquist",
          candidates: candidatesPool,
          entries,
          modelGuesses,
          userState: {},
        };
      } else {
        // Parody
        const tShort = shortModelName(parodyTarget);
        const blindRes = phase1Map[parodyTarget];
        const tFull = formatPlayerLabel(parodyTarget, blindRes);
        const impersonators = survivingPlayers.filter((k) => k !== parodyTarget);
        gameDirectorLabel = `Parody of ${tFull} · ${impersonators.length + (blindRes?.ok ? 1 : 0)} Models`;
        const parts = [
          `*Parody Showcase — **${impersonators.map((k) => formatPlayerLabel(k, phase1Map[k])).join("**, **")}** each attempted to mimic **${tShort}**. Meanwhile, **${tFull}** wrote its genuine answer blind before reading and judging the parodies.*`,
        ];
        if (impersonators.length > 0) {
          const impBlocks = impersonators.map((k) => {
            const lbl = formatPlayerLabel(k, phase1Map[k]);
            const bodyClean = stripTrailingSourcesBlock(phase1Map[k].text).replace(/^\s*#\s+[^\n]+\n+/, "").replace(/^#{1,2}\s+/gm, "#### ").trim();
            return `### ${lbl} *(parodying ${tShort})*\n\n${bodyClean}`;
          });
          parts.push(`## Part I — The Parodies (“Reply as ${tShort}”)\n\n${impBlocks.join("\n\n")}`);
        }
        if (blindRes && blindRes.ok) {
          const blindClean = stripTrailingSourcesBlock(blindRes.text).replace(/^\s*#\s+[^\n]+\n+/, "").replace(/^#{1,2}\s+/gm, "#### ").trim();
          parts.push(`## Part II — ${tFull}’s Blind Honest Answer *(Written Before Reading the Parodies)*\n\n${blindClean}`);
        }
        if (parodyCritiqueRes && parodyCritiqueRes.ok) {
          const critClean = stripTrailingSourcesBlock(parodyCritiqueRes.text).replace(/^\s*#\s+[^\n]+\n+/, "").replace(/^#{1,2}\s+/gm, "#### ").trim();
          parts.push(`## Part III — ${tFull}’s Critique & Judgment of the Parodies\n\n${critClean}`);
        }
        gameBodyText = parts.join("\n\n");
        for (const k of impersonators) {
          const r = phase1Map[k];
          gamePanelists.push({
            ok: true,
            partial: Boolean(r.partial),
            model: k,
            submodel: r.submodel,
            submodelKey: workingSubmodels[k],
            label: `${formatPlayerLabel(k, r)} (parodying ${tShort})`,
            elapsedMs: r.elapsedMs || 0,
            text: stripTrailingSourcesBlock(r.text),
          });
        }
        if (blindRes && blindRes.ok) {
          const combinedTargetParts = [`### Part 1 — Blind Honest Answer\n\n${stripTrailingSourcesBlock(blindRes.text)}`];
          if (parodyCritiqueRes && parodyCritiqueRes.ok) {
            combinedTargetParts.push(`### Part 2 — Critique & Judgment of the Parodies\n\n${stripTrailingSourcesBlock(parodyCritiqueRes.text)}`);
          }
          gamePanelists.push({
            ok: true,
            partial: Boolean(blindRes.partial || parodyCritiqueRes?.partial),
            model: parodyTarget,
            submodel: parodyCritiqueRes?.submodel || blindRes.submodel,
            submodelKey: workingSubmodels[parodyTarget],
            label: `${tFull} (Blind Answer & Critique)`,
            elapsedMs: Number(blindRes.elapsedMs || 0) + Number(parodyCritiqueRes?.elapsedMs || 0),
            text: combinedTargetParts.join("\n\n"),
          });
        }
        gameDataPayload = {
          gameType: "parody",
          targetKey: parodyTarget,
          targetName: tShort,
          targetLabel: tFull,
        };
      }

      const gameInvolvedSet = new Set(survivingPlayers);
      const gameUsedCustomSecs = Object.values(customSecMap).filter((c) => c && gameInvolvedSet.has(c.key)).map((c) => ({ ...c }));
      assistantMsg = {
        id: crypto.randomUUID(),
        role: "assistant",
        mode,
        gameType,
        depth,
        scope: "all3",
        director: gameType === "parody" ? parodyTarget : "",
        directorLabel: gameDirectorLabel,
        billingSource: runAuthCtx.billingSource,
        essayTitle: "",
        essaySubtitle: "",
        text: gameBodyText,
        ok: survivingPlayers.length > 0,
        panelists: gamePanelists,
        gameData: gameDataPayload,
        ensemble: {
          scope: "all3",
          director: gameType === "parody" ? parodyTarget : "gemini",
          directorLabel: gameDirectorLabel,
          models: [...survivingPlayers],
          labels: survivingPlayers.map((k) => formatPlayerLabel(k, phase1Map[k])),
          includeGemini: gameInvolvedSet.has("gemini"),
          includeClaude: gameInvolvedSet.has("claude"),
          includeCodex: gameInvolvedSet.has("codex"),
          includeMistral: gameInvolvedSet.has("mistral"),
          includeDeepSeek: gameInvolvedSet.has("deepseek"),
          includeGrok: gameInvolvedSet.has("grok"),
          includePerplexity: gameInvolvedSet.has("perplexity"),
          includeKimi: gameInvolvedSet.has("kimi"),
          includeErgo: gameInvolvedSet.has("ergo"),
          customSecondaryKeys: gameUsedCustomSecs.map((c) => c.key),
          customSecondaries: gameUsedCustomSecs,
          submodels: { ...submodels },
        },
        taskHistory: {
          mode,
          gameType,
          depth,
          fileCount: (files || []).length,
          totalElapsedMs: gameElapsed,
          director: null,
          models: players.map((k) => {
            const r = phase1Map[k];
            const wasDropped = Boolean(liveDroppedAfterP1.has(k) || r?.droppedByUser);
            return {
              key: k,
              label: formatPlayerLabel(k, r),
              role: getGamePlayerTier(k),
              status: wasDropped ? "dropped" : (r?.bootedForTimeout ? "booted" : (!r?.ok ? "error" : "done")),
              partial: Boolean(r?.partial),
              bootLimitSec: Number(r?.bootLimitSec || 0),
              elapsedMs: (r?.elapsedMs || 0) + (k === parodyTarget ? Number(parodyCritiqueRes?.elapsedMs || 0) : 0),
              ...(!r?.ok && r?.text ? { error: String(r.text).slice(0, 260) } : {}),
            };
          }),
        },
        timestamp: new Date().toISOString(),
      };
    } else {
      const userTierCfg = getUserSecondaryConfig(user);
      const plan = buildPrompts(mode, prompt, fileContext, historyContext, director, depth, {
        includeGemini: includeGemini !== false,
        includeClaude: includeClaude !== false,
        includeCodex: includeCodex !== false,
        includeMistral: Boolean(includeMistral),
        includeDeepSeek: Boolean(includeDeepSeek),
        includeGrok: Boolean(includeGrok),
        includePerplexity: Boolean(includePerplexity),
        includeKimi: Boolean(includeKimi),
        includeErgo: Boolean(includeErgo),
        redTeamMode,
        redTeamModels,
        resolvedRedTeamModels: Array.isArray(run.resolvedRedTeamModels) ? run.resolvedRedTeamModels : null,
        secondaryOrder: userTierCfg.secondaryOrder,
        tertiaryOrder: userTierCfg.tertiaryOrder,
        customSecondaries: Object.values(customSecMap),
      });
      const activeRedTeamList = Array.isArray(plan.redTeamModels) ? plan.redTeamModels : [];
      const activeRedTeamSet = new Set(activeRedTeamList);
      if (mode === "ask" && !Array.isArray(run.resolvedRedTeamModels)) {
        run.resolvedRedTeamModels = activeRedTeamList;
        saveChatPending(chatId, (c) => {
          if (c.pendingRun) c.pendingRun.resolvedRedTeamModels = activeRedTeamList;
        }, user);
      }
      let activeDirector = plan.director || director;
      const completedMap = {};
      for (const [savedKey, savedRes] of Object.entries(run.completedPeers || {})) {
        if (!disabledSet.has(savedKey)) completedMap[savedKey] = savedRes;
      }
      const liveRef = activeRunLiveState.get(chatId);
      if (liveRef) {
        liveRef.director = activeDirector;
        liveRef.plannedPeers = [...plan.peers];
        liveRef.completedMap = completedMap;
      }
      const workingSubmodels = { ...submodels };
      for (const [savedKey, savedRes] of Object.entries(completedMap)) {
        if (savedRes && savedRes.ok && savedRes.submodelKey) {
          workingSubmodels[savedKey] = savedRes.submodelKey;
        }
      }
      const formatDirectorLabel = (dKey, fellBackFromLabel = "") => {
        if (customSecMap[dKey]) {
          return `${customSecMap[dKey].label || customSecMap[dKey].modelId} (Director)`;
        }
        const dSub = resolveSubmodel(dKey, workingSubmodels[dKey] || submodels[dKey]);
        const dirNames = { gemini: "Gemini", claude: "Claude", codex: "ChatGPT", mistral: "Mistral", deepseek: "DeepSeek", grok: "Grok", perplexity: "Perplexity", kimi: "Kimi", ergo: "Amazon Ergo" };
        const baseName = dirNames[dKey] || dKey;
        return fellBackFromLabel
          ? `${baseName} · ${dSub.label} (Director, fallback from ${fellBackFromLabel})`
          : `${baseName} · ${dSub.label} (Director)`;
      };
      const directorLabelInit = formatDirectorLabel(activeDirector);
      const secSet = new Set(["mistral", "deepseek", "grok", "perplexity", "kimi", "ergo", ...Object.keys(customSecMap)]);
      const planTier3Set = new Set(plan.tier3Keys || []);
      emit("plan", {
        chatId: chat.id,
        mode,
        depth,
        scope: "all3",
        fileCount: (files || []).length,
        director: { key: activeDirector, label: directorLabelInit, role: "director" },
        models: plan.peers.map((pKey) => ({
          key: pKey,
          label: completedMap[pKey]?.label || prettyProviderName(pKey),
          role: planTier3Set.has(pKey) ? "tertiary" : (secSet.has(pKey) ? "secondary" : "primary"),
          ...(mode === "ask" && activeRedTeamSet.has(pKey) ? { isRedTeam: true } : {}),
          status: completedMap[pKey]
            ? (completedMap[pKey].bootedForTimeout ? "booted" : (completedMap[pKey].ok ? "done" : "error"))
            : "waiting",
          elapsedMs: completedMap[pKey]?.elapsedMs || 0,
        })),
      });

      const alreadySavedLabels = Object.values(completedMap).filter((r) => r && r.ok).map((r) => r.label);
      const missingPeers = plan.peers.filter((p) => !completedMap[p] && !initialDroppedSet.has(p));

      if (missingPeers.length > 0) {
        const missingNames = missingPeers.map(prettyProviderName).join(", ");
        const savedNote = alreadySavedLabels.length
          ? `Keeping saved research from ${alreadySavedLabels.join(" & ")}; consulting ${missingNames}...`
          : `Consulting ${missingNames} in parallel...`;
        emit("status", { step: savedNote });

        const newResults = await Promise.all(
          missingPeers.map(async (peerKey) => {
            const peerRole = secSet.has(peerKey) ? "secondary" : "primary";
            const r = await runModelWithPrimaryGuard(peerKey, `${plan.peerPrompts[peerKey]}${peerMediaHint}`, workingSubmodels[peerKey] || submodels[peerKey], timeoutSec, runAuthCtx, fileImages, customSecMap[peerKey] || null, { depth, role: peerRole, attachedBytes });
            if (r && r.ok && r.submodelKey) {
              workingSubmodels[peerKey] = r.submodelKey;
            }
            if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) return { peerKey, result: r };
            const lrNow = activeRunLiveState.get(chatId);
            const wasDropped = Boolean(r?.droppedByUser || lrNow?.droppedModels?.has(peerKey));
            if (wasDropped) {
              const dropObj = {
                ok: false,
                droppedByUser: true,
                model: peerKey,
                label: r?.label || prettyProviderName(peerKey),
                elapsedMs: r?.elapsedMs || 0,
                text: `${r?.label || prettyProviderName(peerKey)} was dropped from this prompt.`,
              };
              completedMap[peerKey] = dropObj;
              if (lrNow) {
                delete lrNow.livePartials[peerKey];
                lrNow.completedMap[peerKey] = dropObj;
              }
              emit("peer", dropObj);
              return { peerKey, result: dropObj };
            }
            if (r.ok || r.bootedForTimeout) {
              completedMap[peerKey] = r;
              const lr = activeRunLiveState.get(chatId);
              if (lr) lr.completedMap[peerKey] = r;
              saveChatPending(chatId, (c) => {
                if (c.pendingRun) {
                  c.pendingRun.completedPeers = { ...(c.pendingRun.completedPeers || {}), [peerKey]: r };
                }
              }, user);
              emit("peer", r);
            } else if (!isNetworkError(r.text)) {
              emit("peer", r);
            }
            return { peerKey, result: r };
          })
        );

        if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) {
          if (!res.writableEnded) res.end();
          return;
        }

        const nonDroppedResults = newResults.filter(({ result }) => !result?.droppedByUser);
        const netFailed = nonDroppedResults.filter(({ result }) => !result.ok && !result.bootedForTimeout && isNetworkError(result.text));
        const anySucceeded = Object.values(completedMap).some((r) => r && r.ok);
        // Only pause for offline Wi-Fi when EVERY non-dropped model failed with a network error and none succeeded.
        const shouldPause = nonDroppedResults.length > 0 && netFailed.length === nonDroppedResults.length && !anySucceeded;
        if (shouldPause) {
          const savedLabels = Object.values(completedMap).filter((r) => r && r.ok).map((r) => r.label);
          const savedPrefix = savedLabels.length ? `Saved research from ${savedLabels.join(" and ")}. ` : "";
          const reason = `${savedPrefix}Connection lost—reconnect Wi-Fi to finish where we left off.`;
          const updated = saveChatPending(chatId, (c) => {
            if (c.pendingRun) {
              c.pendingRun.completedPeers = completedMap;
              c.pendingRun.status = "paused";
              c.pendingRun.pauseReason = reason;
            }
          }, user);
          emit("paused", {
            chatId,
            reason,
            savedLabels,
            pendingRun: updated?.chat?.pendingRun || null,
          });
          if (!res.writableEnded) res.end();
          return;
        }
        for (const { result } of netFailed) {
          emit("peer", result);
        }

        for (const { peerKey, result } of newResults) {
          if (!completedMap[peerKey]) completedMap[peerKey] = result;
        }
      } else if (alreadySavedLabels.length > 0) {
        emit("status", { step: `Using saved research from ${alreadySavedLabels.join(" and ")}...` });
      }

      const rawPeerResults = plan.peers.map((k) => completedMap[k]).filter(Boolean);
      let peerMediaBundle = null;
      const allPeerResults = rawPeerResults.map((r) => ({ ...r }));
      if (mediaReq.needed) {
        const peerPicks = [];
        for (const r of allPeerResults) {
          if (r && r.ok && r.text) {
            peerPicks.push(...extractMediaTags(r.text, r.label || r.model));
            r.text = stripMediaTags(r.text);
          }
        }
        if (peerPicks.length) {
          peerMediaBundle = await resolveModelMediaPicks(peerPicks, mediaReq.query).catch(() => null);
        }
      }
      const liveDroppedNow = activeRunLiveState.get(chatId)?.droppedModels || initialDroppedSet;
      const droppedAllKeys = new Set([
        ...liveDroppedNow,
        ...allPeerResults.filter((r) => r && r.droppedByUser).map((r) => r.model),
      ]);
      // Boot unresponsive/failed/dropped Primary Models completely out of this prompt so only responding models participate in synthesis and reply cards
      const bootedPrimaryKeys = new Set([
        ...allPeerResults.filter((r) => r && !secSet.has(r.model) && (!r.ok || r.bootedForTimeout || r.droppedByUser)).map((r) => r.model),
        ...[...droppedAllKeys].filter((k) => !secSet.has(k)),
      ]);
      let peerResults = allPeerResults.filter((r) => {
        if (!r) return false;
        if (r.droppedByUser || droppedAllKeys.has(r.model)) return false;
        if (!secSet.has(r.model) && bootedPrimaryKeys.has(r.model)) return false;
        return true;
      });
      let synthPeerResults = peerResults.filter((r) => r && r.ok);

      // If the initial Director was dropped by the user during Phase 1, fail over immediately before starting synthesis
      if (droppedAllKeys.has(activeDirector)) {
        bootedPrimaryKeys.add(activeDirector);
        const phase1DirCandidates = ["gemini", "codex", "claude"].filter((k) =>
          !disabledSet.has(k) &&
          !droppedAllKeys.has(k) &&
          !bootedPrimaryKeys.has(k) &&
          ((k === "gemini" && includeGemini !== false) || (k === "claude" && includeClaude !== false) || (k === "codex" && includeCodex !== false))
        );
        phase1DirCandidates.sort((a, b) => Number(Boolean(completedMap[b]?.ok)) - Number(Boolean(completedMap[a]?.ok)));
        if (phase1DirCandidates[0]) {
          activeDirector = phase1DirCandidates[0];
          peerResults = peerResults.filter((r) => r.model !== activeDirector);
          synthPeerResults = peerResults.filter((r) => r && r.ok);
        } else if (synthPeerResults.length > 0) {
          activeDirector = synthPeerResults[0].model;
          peerResults = peerResults.filter((r) => r.model !== activeDirector);
          synthPeerResults = peerResults.filter((r) => r && r.ok);
        }
        if (liveRef) liveRef.director = activeDirector;
      }

      const primaryPeerCorpus = synthPeerResults.filter((r) => r && r.ok && r.text && !secSet.has(r.model)).map((r) => r.text).join("\n\n");
      const earlyAnswerCorpus = primaryPeerCorpus || synthPeerResults.filter((r) => r && r.ok && r.text).map((r) => r.text).join("\n\n");
      if (earlyAnswerCorpus.trim().length >= 80) {
        startAnswerDrivenMedia(earlyAnswerCorpus);
      }

      const buildActiveSynthesisPlan = (dirCandidate) => buildPrompts(mode, prompt, fileContext, historyContext, dirCandidate, depth, {
        includeGemini: (includeGemini !== false) && !bootedPrimaryKeys.has("gemini") && !droppedAllKeys.has("gemini"),
        includeClaude: (includeClaude !== false) && !bootedPrimaryKeys.has("claude") && !droppedAllKeys.has("claude"),
        includeCodex: (includeCodex !== false) && !bootedPrimaryKeys.has("codex") && !droppedAllKeys.has("codex"),
        includeMistral: Boolean(includeMistral) && !droppedAllKeys.has("mistral"),
        includeDeepSeek: Boolean(includeDeepSeek) && !droppedAllKeys.has("deepseek"),
        includeGrok: Boolean(includeGrok) && !droppedAllKeys.has("grok"),
        includePerplexity: Boolean(includePerplexity) && !droppedAllKeys.has("perplexity"),
        includeKimi: Boolean(includeKimi) && !droppedAllKeys.has("kimi"),
        includeErgo: Boolean(includeErgo) && !droppedAllKeys.has("ergo"),
        redTeamMode,
        redTeamModels,
        resolvedRedTeamModels: activeRedTeamList,
        secondaryOrder: userTierCfg.secondaryOrder,
        tertiaryOrder: userTierCfg.tertiaryOrder,
        customSecondaries: Object.values(customSecMap).filter((c) => c && !droppedAllKeys.has(c.key)),
      });

      let synthPlan = buildActiveSynthesisPlan(activeDirector);
      let directorLabel = formatDirectorLabel(activeDirector);
      const activeTier2Count = (synthPlan.tier2Keys || []).length;
      const activeTier3Count = (synthPlan.tier3Keys || []).length;
      const computeSurvivingPrimaryCount = () => [
        (includeGemini !== false) && !bootedPrimaryKeys.has("gemini"),
        (includeClaude !== false) && !bootedPrimaryKeys.has("claude"),
        (includeCodex !== false) && !bootedPrimaryKeys.has("codex"),
      ].filter(Boolean).length || 1;
      const buildSynthStatusNote = (dLbl) => {
        const pWord = `Primary ${computeSurvivingPrimaryCount()}`;
        const tierParts = [];
        if (activeTier2Count) tierParts.push(`${activeTier2Count} secondary`);
        if (activeTier3Count) tierParts.push(`${activeTier3Count} tertiary scanned`);
        return tierParts.length
          ? `${dLbl} is synthesizing the ${pWord} (+ ${tierParts.join(", ")})...`
          : `${dLbl} is synthesizing the ${pWord}...`;
      };

      const synthNote = buildSynthStatusNote(directorLabel);
      emit("synth_start", { directorKey: activeDirector, directorLabel, step: synthNote });
      emit("status", { step: synthNote });

      const directorMediaNote = mediaReq.needed ? `${formatCuratedMediaForDirector(peerMediaBundle)}${dirMediaHint}` : "";
      const promotedSelfDraft = (completedMap[activeDirector] && completedMap[activeDirector].ok) ? completedMap[activeDirector] : null;
      const synthInputs = promotedSelfDraft && !synthPeerResults.some((r) => r.model === activeDirector)
        ? [promotedSelfDraft, ...synthPeerResults]
        : synthPeerResults;
      let finalResult = (promotedSelfDraft && synthPeerResults.length === 0)
        ? { ...promotedSelfDraft, ok: true }
        : await runModelWithPrimaryGuard(activeDirector, `${synthPlan.synthPrompt(synthInputs)}${directorMediaNote}${ESSAY_TITLE_INSTRUCTION}`, workingSubmodels[activeDirector] || submodels[activeDirector], timeoutSec, runAuthCtx, fileImages, customSecMap[activeDirector] || null, { depth, role: "director", attachedBytes });
      if (finalResult && finalResult.ok && finalResult.submodelKey) {
        workingSubmodels[activeDirector] = finalResult.submodelKey;
        directorLabel = formatDirectorLabel(activeDirector, finalResult.fellBackFrom || "");
      }

      // If the Director Primary Model itself exhausted all submodels or went down, boot it from this prompt and fail over to a surviving Primary Model
      while (!finalResult.ok && !cancelledChats.has(chatId) && !stoppedForProgressChats.has(chatId)) {
        const anyPeerAlive = synthPeerResults.length > 0;
        if (isNetworkError(finalResult.text) && !finalResult.bootedForTimeout && !anyPeerAlive) {
          break;
        }
        if (finalResult?.droppedByUser) droppedAllKeys.add(activeDirector);
        bootedPrimaryKeys.add(activeDirector);
        const fallbackCandidates = ["gemini", "codex", "claude"].filter((k) =>
          !disabledSet.has(k) &&
          !droppedAllKeys.has(k) &&
          !bootedPrimaryKeys.has(k) &&
          ((k === "gemini" && includeGemini !== false) || (k === "claude" && includeClaude !== false) || (k === "codex" && includeCodex !== false))
        );
        // Prefer a Primary Model that already responded successfully in Phase 1
        fallbackCandidates.sort((a, b) => Number(Boolean(completedMap[b]?.ok)) - Number(Boolean(completedMap[a]?.ok)));
        const nextDirector = fallbackCandidates[0];
        if (!nextDirector) {
          // No other Primary Model can run live synthesis; if one peer already succeeded, promote its completed response so the user still gets an answer
          const emergencyWinner = synthPeerResults.find((r) => !secSet.has(r.model)) || synthPeerResults[0];
          if (emergencyWinner) {
            activeDirector = emergencyWinner.model;
            directorLabel = PRIMARY_MODEL_KEYS.has(activeDirector)
              ? formatDirectorLabel(activeDirector, emergencyWinner.fellBackFrom || "")
              : emergencyWinner.label;
            peerResults = peerResults.filter((r) => r.model !== activeDirector);
            finalResult = { ...emergencyWinner, ok: true };
          }
          break;
        }
        const bootedLabel = directorLabel;
        activeDirector = nextDirector;
        directorLabel = formatDirectorLabel(activeDirector, completedMap[activeDirector]?.fellBackFrom || "");
        synthPlan = buildActiveSynthesisPlan(activeDirector);
        const synthPeersForNext = synthPeerResults.filter((r) => r.model !== activeDirector);
        const failoverReason = finalResult?.droppedByUser ? "was dropped from this prompt" : "did not respond — booted from this prompt";
        const failoverNote = `${bootedLabel} ${failoverReason}. ${directorLabel} taking over synthesis...`;
        emit("synth_start", { directorKey: activeDirector, directorLabel, step: failoverNote });
        emit("status", { step: failoverNote });
        finalResult = await runModelWithPrimaryGuard(activeDirector, `${synthPlan.synthPrompt(synthPeersForNext)}${directorMediaNote}${ESSAY_TITLE_INSTRUCTION}`, workingSubmodels[activeDirector] || submodels[activeDirector], timeoutSec, runAuthCtx, fileImages, null, { depth, role: "director", attachedBytes });
        if (finalResult.ok) {
          if (finalResult.submodelKey) {
            workingSubmodels[activeDirector] = finalResult.submodelKey;
            directorLabel = formatDirectorLabel(activeDirector, finalResult.fellBackFrom || completedMap[activeDirector]?.fellBackFrom || "");
          }
          peerResults = peerResults.filter((r) => r.model !== activeDirector);
        }
      }

      modelsUsedKeys = [...peerResults.map((r) => r.model).filter(Boolean), activeDirector];
      runCostUsd = allPeerResults.reduce((sum, r) => sum + Number(r?.costUsd || 0), 0) + Number(finalResult?.costUsd || 0);
      if (!finalResult.ok && !finalResult.bootedForTimeout && isNetworkError(finalResult.text) && synthPeerResults.length === 0) {
        const savedLabels = Object.values(completedMap)
          .filter((r) => r && r.ok)
          .map((r) => r.label);
        const savedPrefix = savedLabels.length ? `Saved research from ${savedLabels.join(" and ")}. ` : "";
        const reason = `${savedPrefix}Connection lost while ${directorLabel} was synthesizing—reconnect Wi-Fi to finish.`;
        const updated = saveChatPending(chatId, (c) => {
          if (c.pendingRun) {
            c.pendingRun.completedPeers = completedMap;
            c.pendingRun.status = "paused";
            c.pendingRun.pauseReason = reason;
          }
        }, user);
        emit("paused", {
          chatId,
          reason,
          savedLabels,
          pendingRun: updated?.chat?.pendingRun || null,
        });
        if (!res.writableEnded) res.end();
        return;
      }

      if (mediaReq.needed && finalResult.ok) {
        const dirPicks = extractMediaTags(finalResult.text, directorLabel);
        const dirMediaBundle = dirPicks.length ? await resolveModelMediaPicks(dirPicks, mediaReq.query).catch(() => null) : null;
        curatedMedia = mergeMediaBundles(dirMediaBundle, peerMediaBundle);
      } else if (peerMediaBundle) {
        curatedMedia = peerMediaBundle;
      }
      const rawAfterMedia = mediaReq.needed ? stripMediaTags(finalResult.text) : finalResult.text;
      const activeTier2Set = new Set(synthPlan.tier2Keys || []);
      const activeTier3Set = new Set(synthPlan.tier3Keys || []);
      const scrutinizedTertKeys = (synthPlan.tier3Keys || []).filter((k) => !(mode === "ask" && activeRedTeamSet.has(k)));
      const tertAudit = parseQualifiedTertiaryTag(rawAfterMedia, scrutinizedTertKeys);
      const finalCleanRaw = tertAudit.cleanText;
      const finalParsed = isBrief ? { essayTitle: "", essaySubtitle: "", bodyText: finalCleanRaw } : extractEssayTitleAndBody(finalCleanRaw);
      if (!answerMediaStarted && finalResult.ok && finalParsed.bodyText) {
        emit("media_start", {});
        emit("status", { step: "Curating specific media from the answer..." });
        startAnswerDrivenMedia([finalParsed.essayTitle, finalParsed.essaySubtitle, finalParsed.bodyText].filter(Boolean).join("\n\n"));
      }

      if (runAuthCtx.billingSource === "host" && (finalResult?.creditsExhausted || peerResults.some((r) => r?.creditsExhausted))) {
        hostCreditsExhausted = true;
      }
      recordOpenRouterLimit(finalResult);
      for (const pr of peerResults) recordOpenRouterLimit(pr);
      const teamElapsed = Date.now() - runStartedAt;
      const teamInvolvedSet = new Set([activeDirector, ...peerResults.map((r) => r.model)].filter(Boolean));
      const intendedIncludeGemini = (includeGemini !== false) && !droppedAllKeys.has("gemini");
      const intendedIncludeClaude = (includeClaude !== false) && !droppedAllKeys.has("claude");
      const intendedIncludeCodex = (includeCodex !== false) && !droppedAllKeys.has("codex");
      const intendedEnsembleModels = [...new Set([
        activeDirector,
        ...(intendedIncludeGemini ? ["gemini"] : []),
        ...(intendedIncludeCodex ? ["codex"] : []),
        ...(intendedIncludeClaude ? ["claude"] : []),
        ...peerResults.map((r) => r.model).filter(Boolean),
      ])];
      const teamUsedCustomSecs = Object.values(customSecMap).filter((c) => c && teamInvolvedSet.has(c.key)).map((c) => ({ ...c }));
      const peerShortNameForCheck = (mKey, fallbackLbl = "") => {
        const builtinNames = { gemini: "Gemini", claude: "Claude", codex: "ChatGPT", mistral: "Mistral", deepseek: "DeepSeek", grok: "Grok", perplexity: "Perplexity", kimi: "Kimi", ergo: "Ergo" };
        if (builtinNames[mKey]) return builtinNames[mKey];
        if (customSecMap[mKey]) {
          const c = customSecMap[mKey];
          return c.familyLabel || parseSecondaryModelParts(c.modelId, c.label || "").familyLabel || c.label || mKey;
        }
        return String(fallbackLbl || mKey).split("·")[0].trim();
      };
      const taggedPanelists = peerResults.map((pr) => {
        if (!pr) return pr;
        const mKey = pr.model;
        const tier = activeTier3Set.has(mKey) ? "tertiary" : (activeTier2Set.has(mKey) ? "secondary" : "primary");
        const isRt = Boolean(mode === "ask" && activeRedTeamSet.has(mKey));
        let tertiaryQualified = true;
        if (tier === "tertiary" && !isRt) {
          const shortNm = peerShortNameForCheck(mKey, pr.label);
          const citedInBody = modelMentionedInBody(finalParsed.bodyText, shortNm);
          tertiaryQualified = Boolean((tertAudit.qualifiedSet && tertAudit.qualifiedSet.has(mKey)) || citedInBody);
        }
        const baseLbl = String(pr.label || mKey);
        return {
          ...pr,
          tier,
          tertiaryQualified,
          ...(isRt ? { isRedTeam: true, label: /Red Team/i.test(baseLbl) ? baseLbl : `${baseLbl} · Red Team` } : {}),
        };
      });
      assistantMsg = {
        id: crypto.randomUUID(),
        role: "assistant",
        mode,
        depth,
        scope: "all3",
        director: activeDirector,
        directorLabel,
        ...(mode === "ask" && activeRedTeamList.length ? { redTeamModels: activeRedTeamList.filter((k) => k !== activeDirector) } : {}),
        billingSource: runAuthCtx.billingSource,
        essayTitle: finalParsed.essayTitle,
        essaySubtitle: finalParsed.essaySubtitle,
        text: finalParsed.bodyText,
        ok: finalResult.ok,
        panelists: taggedPanelists,
        ensemble: {
          scope: "all3",
          director: activeDirector,
          directorLabel,
          models: intendedEnsembleModels,
          labels: [directorLabel, ...peerResults.map((r) => r.label)],
          includeGemini: intendedIncludeGemini,
          includeClaude: intendedIncludeClaude,
          includeCodex: intendedIncludeCodex,
          includeMistral: teamInvolvedSet.has("mistral"),
          includeDeepSeek: teamInvolvedSet.has("deepseek"),
          includeGrok: teamInvolvedSet.has("grok"),
          includePerplexity: teamInvolvedSet.has("perplexity"),
          includeKimi: teamInvolvedSet.has("kimi"),
          includeErgo: teamInvolvedSet.has("ergo"),
          customSecondaryKeys: teamUsedCustomSecs.map((c) => c.key),
          customSecondaries: teamUsedCustomSecs,
          submodels: { ...submodels },
        },
        taskHistory: {
          mode,
          depth,
          fileCount: (files || []).length,
          totalElapsedMs: teamElapsed,
          director: { key: activeDirector, label: directorLabel, role: "director", phase: "done", elapsedMs: Number(finalResult?.elapsedMs || teamElapsed) },
          models: allPeerResults.filter((r) => r.model !== activeDirector).map((r) => ({
            key: r.model,
            label: r.label,
            role: activeTier3Set.has(r.model) ? "tertiary" : (activeTier2Set.has(r.model) ? "secondary" : "primary"),
            ...(mode === "ask" && activeRedTeamSet.has(r.model) ? { isRedTeam: true } : {}),
            status: r.droppedByUser ? "dropped" : (r.bootedForTimeout ? "booted" : (r.ok === false ? "error" : "done")),
            partial: Boolean(r.partial),
            bootLimitSec: Number(r.bootLimitSec || 0),
            elapsedMs: r.elapsedMs || 0,
            ...(r.ok === false && r.text ? { error: String(r.text).slice(0, 260) } : {}),
          })),
        },
        timestamp: new Date().toISOString(),
      };
    }

    if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId)) {
      if (!res.writableEnded) res.end();
      return;
    }

    const explicitMediaWait = wantImageGen || videoGenReq.needed;
    const autoBudgetMs = isExhaustive ? 0 : isBrief ? 12000 : 55000;
    const explicitBudgetMs = isExhaustive ? 0 : isBrief ? 20000 : 180000;
    if (answerMediaPromise) {
      emit("status", { step: "Finishing answer-driven media..." });
    }
    const [fallbackMedia, directImgRes, directVidRes, ansMediaRes] = await Promise.all([
      settleWithBudget(mediaPromise, null, explicitMediaWait ? explicitBudgetMs : autoBudgetMs),
      explicitMediaWait ? directImageGenPromise : settleWithBudget(directImageGenPromise, { images: [], totalCostUsd: 0 }, autoBudgetMs),
      explicitMediaWait ? directVideoGenPromise : settleWithBudget(directVideoGenPromise, { videos: [], totalCostUsd: 0 }, autoBudgetMs),
      answerMediaPromise ? settleWithBudget(answerMediaPromise, null, explicitMediaWait ? explicitBudgetMs : autoBudgetMs) : Promise.resolve(null),
    ]);
    runCostUsd += Number(directImgRes?.totalCostUsd || 0) + Number(directVidRes?.totalCostUsd || 0) + Number(ansMediaRes?.totalCostUsd || 0);

    if ((runAuthCtx.role === "guest" || runAuthCtx.role === "subguest") && runAuthCtx.guestId) {
      recordGuestUsage(runAuthCtx.guestId, runAuthCtx.billingSource, modelsUsedKeys, Date.now() - runStartedAt, runCostUsd);
    }

    const combinedGenImages = [...(directImgRes?.images || []), ...(ansMediaRes?.genImages || [])];
    const combinedGenVideos = [...(directVidRes?.videos || []), ...(ansMediaRes?.genVideos || [])];
    const combinedGenAudio = [...(ansMediaRes?.genAudio || [])];
    const effectiveMediaQuery = ansMediaRes?.query || prompt.slice(0, 140);
    const generatedBundle =
      (combinedGenImages.length || combinedGenVideos.length || combinedGenAudio.length)
        ? { query: effectiveMediaQuery, images: combinedGenImages, videos: combinedGenVideos, audio: combinedGenAudio, files: [] }
        : null;
    const ansWebFallback = (ansMediaRes && (ansMediaRes.webImages?.length || ansMediaRes.webVideos?.length || ansMediaRes.webAudio?.length))
      ? { query: effectiveMediaQuery, images: ansMediaRes.webImages || [], videos: ansMediaRes.webVideos || [], audio: ansMediaRes.webAudio || [], files: [] }
      : null;
    const fallbackWithWarranted = ansWebFallback
      ? mergeMediaBundles(ansWebFallback, fallbackMedia)
      : fallbackMedia;
    const combinedCurated = generatedBundle ? mergeMediaBundles(generatedBundle, curatedMedia) : curatedMedia;
    const rawMergedMedia = mergeMediaBundles(combinedCurated, fallbackWithWarranted);
    const latestStore = loadStore(user);
    if (rawMergedMedia) {
      const seenInit = new Set();
      for (const raw of (latestStore.blockedMediaUrls || [])) {
        const s = String(raw || "").trim();
        if (!s) continue;
        seenInit.add(s);
        const nk = normalizeMediaKey(s);
        if (nk) seenInit.add(nk);
      }
      const diverseThree = pickDiverseMediaSlots(
        {
          images: rawMergedMedia.images || [],
          videos: rawMergedMedia.videos || [],
          audio: rawMergedMedia.audio || [],
        },
        3,
        seenInit,
        { images: 0, videos: 0, audio: 0 }
      );
      const filteredFiles = (Array.isArray(rawMergedMedia.files) ? rawMergedMedia.files : [])
        .filter((it) => {
          const keys = collectMediaItemKeys(it);
          return keys.length && !keys.some((k) => seenInit.has(k));
        })
        .slice(0, 3);
      for (const fIt of filteredFiles) {
        for (const k of collectMediaItemKeys(fIt)) seenInit.add(k);
      }
      const finalMedia = {
        query: rawMergedMedia.query || prompt.slice(0, 140),
        images: diverseThree.images,
        videos: diverseThree.videos,
        audio: diverseThree.audio,
        files: filteredFiles,
      };
      const totalItems = finalMedia.images.length + finalMedia.videos.length + finalMedia.audio.length + finalMedia.files.length;
      if (totalItems > 0) {
        assistantMsg.media = finalMedia;
        assistantMsg.mediaSeenUrls = [...seenInit];
        assistantMsg.mediaGenRound = 1;
      }
    }
    if (cancelledChats.has(chatId) || stoppedForProgressChats.has(chatId) || latestStore.deletedIds?.chats?.[chatId]) {
      if (!res.writableEnded) res.end();
      return;
    }
    const targetChat = latestStore.chats.find((c) => c.id === chatId);
    if (targetChat) {
      if (targetChat.pendingRun?.clientRunId && cancelledClientRunIds.has(targetChat.pendingRun.clientRunId)) {
        if (!res.writableEnded) res.end();
        return;
      }
      targetChat.messages.push(assistantMsg);
      delete targetChat.pendingRun;
      targetChat.updatedAt = assistantMsg.timestamp;
      targetChat.metaUpdatedAt = assistantMsg.timestamp;
      saveStore(latestStore, user);
    }

    let updatedGuestSelf = null;
    if ((runAuthCtx.role === "guest" || runAuthCtx.role === "subguest") && runAuthCtx.guestId) {
      const freshUsers = loadUsers();
      const g = freshUsers.guests.find((x) => x.id === runAuthCtx.guestId);
      if (g) updatedGuestSelf = summarizeUserSelf({ ...g, role: getGuestRole(g) });
    }

    // Clear active running state BEFORE summarizing chats so every tab/sidebar/menu immediately sees isRunning=false
    activeRunControllers.delete(chatId);
    activeRunLiveState.delete(chatId);
    activeRunningChats.delete(chatId);
    activeRunMeta.delete(chatId);

    emit("done", {
      chatId,
      projectId: targetChat ? targetChat.projectId : chat.projectId,
      parentChatId: targetChat ? (targetChat.parentChatId || null) : (chat.parentChatId || null),
      messages: targetChat ? targetChat.messages : [...(chat.messages || []), assistantMsg],
      message: assistantMsg,
      totalElapsedMs: Date.now() - runStartedAt,
      projects: latestStore.projects,
      chats: summarizeChats(latestStore.chats),
      user: updatedGuestSelf,
      hostCreditsExhausted,
      openrouterLimitWarning,
    });
    if (!res.writableEnded) res.end();
  } catch (err) {
    if (!cancelledChats.has(chatId) && !stoppedForProgressChats.has(chatId)) {
      const errMsg = (err && err.message) ? String(err.message).slice(0, 220) : "Response was interrupted before completing.";
      saveChatPending(chatId, (c) => {
        if (c.pendingRun) {
          c.pendingRun.status = "interrupted";
          c.pendingRun.pauseReason = errMsg;
        }
      }, user);
      emit("paused", { chatId, reason: errMsg });
    }
    if (!res.writableEnded) res.end();
  } finally {
    activeRunControllers.delete(chatId);
    activeRunLiveState.delete(chatId);
    activeRunningChats.delete(chatId);
    activeRunMeta.delete(chatId);
    activeRuns = Math.max(0, activeRuns - 1);
    if (pendingRestart && activeRuns === 0) {
      setTimeout(performRestart, 300);
    }
  }
}

function escapeHtmlServer(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderInlineServer(text) {
  let s = escapeHtmlServer(text);
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, code) => {
    codes.push(`<code>${code}</code>`);
    return `%%CODE${codes.length - 1}%%`;
  });
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
  s = s.replace(/\*\*\*(.+?)\*\*\*/g, "<strong><em>$1</em></strong>");
  s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[\s(\[—–-])\*([^\s*](?:[^*]*?[^\s*])?)\*(?=[\s).,;:!?\]—–-]|$)/g, "$1<em>$2</em>");
  s = s.replace(/%%CODE(\d+)%%/g, (_, i) => codes[Number(i)]);
  return s;
}

function renderMarkdownServer(raw) {
  const text = String(raw || "").replace(/\r\n/g, "\n");
  const codeBlocks = [];
  const protectedText = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, _lang, code) => {
    codeBlocks.push(`<pre><code>${escapeHtmlServer(code.replace(/\n$/, ""))}</code></pre>`);
    return `\n%%BLOCK${codeBlocks.length - 1}%%\n`;
  });
  const lines = protectedText.split("\n");
  const out = [];
  let i = 0;
  const isTableRow = (line) => /^\s*\|.+\|\s*$/.test(line);
  const isTableSep = (line) => /^\s*\|[\s:|-]+\|\s*$/.test(line);
  const splitCells = (line) =>
    line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }
    const blockMatch = trimmed.match(/^%%BLOCK(\d+)%%$/);
    if (blockMatch) { out.push(codeBlocks[Number(blockMatch[1])]); i++; continue; }
    if (/^([-*_])\1{2,}$/.test(trimmed)) { out.push("<hr />"); i++; continue; }
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(3, headingMatch[1].length);
      out.push(`<h${level}>${renderInlineServer(headingMatch[2])}</h${level}>`);
      i++;
      continue;
    }
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headers = splitCells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) { rows.push(splitCells(lines[i])); i++; }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineServer(h)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${renderInlineServer(c)}</td>`).join("")}</tr>`).join("")}</tbody>`;
      out.push(`<table>${thead}${tbody}</table>`);
      continue;
    }
    if (/^>\s?/.test(trimmed)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      out.push(`<blockquote>${qLines.map(renderInlineServer).join("<br />")}</blockquote>`);
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const m = lines[i].match(/^(\s*)[-*+]\s+(.*)$/);
        const indent = m[1].length;
        const content = renderInlineServer(m[2]);
        if (indent >= 2 && items.length > 0) items[items.length - 1].sub.push(content);
        else items.push({ text: content, sub: [] });
        i++;
      }
      const html = items.map((it) =>
        it.sub.length ? `<li>${it.text}<ul>${it.sub.map((s) => `<li>${s}</li>`).join("")}</ul></li>` : `<li>${it.text}</li>`
      ).join("");
      out.push(`<ul>${html}</ul>`);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const m = lines[i].match(/^\s*\d+\.\s+(.*)$/);
        items.push(`<li>${renderInlineServer(m[1])}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4})\s+/.test(lines[i].trim()) &&
      !/^([-*_])\1{2,}$/.test(lines[i].trim()) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i].trim()) &&
      !(isTableRow(lines[i]) && i + 1 < lines.length && isTableSep(lines[i + 1])) &&
      !/^%%BLOCK\d+%%$/.test(lines[i].trim())
    ) {
      para.push(lines[i].trim());
      i++;
    }
    if (para.length) out.push(`<p>${para.map(renderInlineServer).join("<br />")}</p>`);
  }
  return out.join("\n");
}

function slugifyFilename(str) {
  const cleaned = String(str || "Response")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `Model-Collab-${cleaned || "Response"}.pdf`;
}

function capPrintTitle(str, maxLen = 160) {
  const clean = String(str || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
  const norm = clean.replace(/\s+/g, " ").trim();
  if (!norm) return "Model Collab Response";
  if (norm.length <= maxLen) return norm;
  const sliced = norm.slice(0, maxLen);
  const sp = sliced.lastIndexOf(" ");
  return `${(sp > 60 ? sliced.slice(0, sp) : sliced).trim()}…`;
}

function getFullPrintTitle(chat, userMsg = null) {
  const raw = String((chat && chat.title) || "").trim();
  if (!raw) return "Model Collab Response";
  if (/(?:…|\.\.\.)\s*$/.test(raw)) {
    const prefix = raw.replace(/(?:…|\.\.\.)\s*$/, "").trim();
    const candidates = [];
    if (userMsg && userMsg.text) candidates.push(userMsg.text);
    const firstUser = Array.isArray(chat && chat.messages)
      ? chat.messages.find((m) => m && m.role === "user" && m.text)
      : null;
    if (firstUser && firstUser.text) candidates.push(firstUser.text);
    for (const cand of candidates) {
      const norm = String(cand).replace(/\s+/g, " ").trim();
      if (prefix && norm.startsWith(prefix)) return capPrintTitle(cand, 160);
    }
  }
  return capPrintTitle(raw, 160);
}

function formatPromptExcerptForPdf(rawPrompt) {
  const txt = String(rawPrompt || "").trim();
  if (!txt) return "";
  if (txt.length <= 2400) return txt;
  return `${txt.slice(0, 1600).trimEnd()}\n\n[… Full prompt text (${txt.length.toLocaleString()} chars) omitted from header …]`;
}

function formatServerGamePrintMarkdown(msg) {
  if (!msg || typeof msg !== "object") return "";
  const gd = msg.gameData;
  if (!gd || !Array.isArray(gd.entries) || !gd.entries.length) {
    return String(msg.text || "");
  }
  const uState = (gd.userState && typeof gd.userState === "object") ? gd.userState : {};
  if (gd.gameType === "masquerade") {
    return gd.entries.map((entry) => {
      const st = uState[entry.id] || {};
      const heading = st.solved
        ? `## ${entry.title} — Unmasked: ${entry.modelLabel || entry.modelName}`
        : `## ${entry.title} (Unrevealed)`;
      return `${heading}\n\n${entry.text || ""}`;
    }).join("\n\n");
  }
  if (gd.gameType === "ventriloquist") {
    const perfBlocks = gd.entries.map((entry) => {
      const st = uState[entry.id] || {};
      const vTag = st.voiceSolved ? `Disguised Voice: ${entry.voiceLabel || entry.voiceName}` : "Disguised Voice: ?";
      const aTag = st.authorSolved ? `Ventriloquist: ${entry.ventriloquistLabel || entry.ventriloquistName}` : "Ventriloquist: ?";
      return `## ${entry.title} (${vTag} · ${aTag})\n\n${entry.text || ""}`;
    });
    const allSolved = gd.entries.every((e) => Boolean(uState[e.id] && uState[e.id].voiceSolved && uState[e.id].authorSolved));
    const showMg = Boolean((uState.__meta && uState.__meta.showModelGuesses) || allSolved);
    if (showMg && Array.isArray(gd.modelGuesses) && gd.modelGuesses.length) {
      const entryById = new Map(gd.entries.map((e) => [e.id, e]));
      const mgBlocks = gd.modelGuesses.map((mg) => {
        const lines = (Array.isArray(mg.predictions) ? mg.predictions : []).map((pred) => {
          const ent = entryById.get(pred.entryId);
          const st = (ent && uState[ent.id]) || {};
          const vMark = st.voiceSolved && ent
            ? (pred.guessedVoiceKey === ent.voiceKey ? " ✓" : " ✗")
            : "";
          const aMark = st.authorSolved && ent
            ? (pred.isSelfAlibi ? " (poker-face self-alibi)" : (pred.guessedAuthorKey === ent.ventriloquistKey ? " ✓" : " ✗"))
            : "";
          const rat = pred.rationale ? ` — *${pred.rationale}*` : "";
          return `- **${pred.entryTitle}**: Disguised Voice → **${pred.guessedVoiceName || "?"}**${vMark} · Ventriloquist → **${pred.guessedAuthorName || "?"}**${aMark}${rat}`;
        });
        const noteLine = mg.overallNote ? `*“${mg.overallNote}”*\n\n` : "";
        return `### ${mg.guesserLabel || mg.guesserName}\n\n${noteLine}${lines.join("\n")}`;
      });
      perfBlocks.push(`## Model Guesses\n\n${mgBlocks.join("\n\n")}`);
    }
    return perfBlocks.join("\n\n");
  }
  return String(msg.text || "");
}

function buildPdfHtml(chat, msg, userMsg, includePanelists, styleOpts = {}) {
  const baseTitle = getFullPrintTitle(chat, userMsg);
  const fullTitle = (msg && msg.isIndividualPeer && msg.directorLabel)
    ? `${baseTitle} — ${msg.directorLabel}`
    : baseTitle;
  const dateObj = msg.timestamp ? new Date(msg.timestamp) : new Date();
  const dateStr = dateObj.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  const modeLabel = (!msg.mode || msg.mode === "ask" || msg.mode === "synthesis") ? "SYNTHESIS" : (msg.mode === "games" && msg.gameType ? `GAMES · ${String(msg.gameType).toUpperCase()}` : msg.mode.toUpperCase());
  const depthLabel = msg.depth && msg.depth !== "auto" ? ` · ${msg.depth.toUpperCase()}` : "";
  const fontMap = {
    editorial: '"Newsreader", Georgia, "Iowan Old Style", serif',
    sans: '"Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    book: 'Georgia, "Iowan Old Style", "Palatino Linotype", serif',
    palatino: '"Palatino Linotype", "Book Antiqua", Palatino, "Hoefler Text", serif',
    humanist: '"Avenir Next", "Segoe UI", -apple-system, sans-serif',
    mono: '"SF Mono", ui-monospace, Menlo, "Courier New", monospace',
  };
  const spacingMap = { tight: "1.42", standard: "1.64", relaxed: "1.86", double: "2.08" };
  const chosenFont = fontMap[styleOpts.font] || fontMap.editorial;
  const chosenLineHeight = spacingMap[styleOpts.spacing] || "1.66";
  const chosenAlign = styleOpts.justify === "justify" ? "justify" : (styleOpts.justify === "center" ? "center" : "left");
  const hyphenCss = styleOpts.justify === "justify" ? "hyphens: auto; -webkit-hyphens: auto;" : "";
  const rawScale = parseFloat(styleOpts.scale);
  const scaleNum = Number.isFinite(rawScale) ? Math.min(1.6, Math.max(0.8, rawScale)) : 1;

  const promptExcerpt = userMsg && userMsg.text ? formatPromptExcerptForPdf(userMsg.text) : "";
  const promptBlock = promptExcerpt
    ? `<div class="prompt-box"><div class="prompt-label">Prompt</div><div class="prompt-text">${escapeHtmlServer(promptExcerpt).replace(/\n/g, "<br />")}</div></div>`
    : "";

  const isBriefMsg = msg && msg.depth === "brief";
  let essayTitle = isBriefMsg ? "" : String((msg && msg.essayTitle) || "").trim();
  let essaySubtitle = isBriefMsg ? "" : String((msg && msg.essaySubtitle) || "").trim();
  let essayBodyText = formatServerGamePrintMarkdown(msg);
  if (!isBriefMsg && !essayTitle) {
    const hm = essayBodyText.match(/^\s*#\s+([^\n#][^\n]*)\s*(?:\n+|$)/);
    if (hm) {
      const fullT = hm[1].trim().replace(/^\*\*(.+)\*\*$/, "$1").replace(/^["“”]+|["“”]+$/g, "").trim();
      const ci = fullT.indexOf(": ");
      if (ci >= 3 && fullT.length - ci - 2 >= 3) {
        essayTitle = fullT.slice(0, ci).trim();
        essaySubtitle = fullT.slice(ci + 2).trim();
      } else {
        essayTitle = fullT;
      }
      essayBodyText = essayBodyText.slice(hm[0].length).replace(/^\s+/, "");
    }
  }
  const essayTitleBlock = essayTitle
    ? `<header class="essay-title-block"><h1 class="essay-main-title">${escapeHtmlServer(essayTitle)}</h1>${essaySubtitle ? `<p class="essay-subtitle">${escapeHtmlServer(essaySubtitle)}</p>` : ""}</header>`
    : "";

  let panelistsBlock = "";
  if (includePanelists && Array.isArray(msg.panelists) && msg.panelists.length) {
    const items = msg.panelists.map((p) =>
      `<section class="panelist"><h3>${escapeHtmlServer(p.label || "Model")}</h3><div class="prose">${renderMarkdownServer(p.text || "")}</div></section>`
    ).join("");
    panelistsBlock = `<div class="panelists-wrap"><div class="section-divider">Individual Model Replies</div>${items}</div>`;
  }
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${escapeHtmlServer(fullTitle || "Model Collab Studio")}</title>
<link rel="preconnect" href="https://fonts.bunny.net" />
<link href="https://fonts.bunny.net/css?family=plus-jakarta-sans:400,500,600,700,800|newsreader:400,400i,500,600,700&display=swap" rel="stylesheet" />
<style>
  @page { size: letter; margin: 0.65in 0.68in; }
  * { box-sizing: border-box; }
  :root {
    --font-ui: "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    --font-reading: ${chosenFont};
    --answer-scale: ${scaleNum};
  }
  body {
    margin: 0;
    color: #1c1b18;
    font-family: var(--font-reading);
    font-size: calc(11.5pt * var(--answer-scale, 1));
    line-height: ${chosenLineHeight};
    background: #ffffff;
  }
  .doc-header {
    font-family: var(--font-ui);
    border-bottom: 1.5px solid #e2ded5;
    padding-bottom: 10px;
    margin-bottom: 16px;
  }
  .kicker {
    font-size: 8.5pt;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #5f748e;
    margin-bottom: 4px;
  }
  .doc-title {
    margin: 0 0 5px;
    font-size: 16pt;
    line-height: 1.3;
    color: #111;
    font-weight: 700;
    white-space: normal;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .doc-meta {
    font-size: 9.5pt;
    color: #656159;
  }
  .prompt-box {
    background: #f7f6f2;
    border-left: 3px solid #5f748e;
    border-radius: 0 6px 6px 0;
    padding: 10px 14px;
    margin-bottom: 18px;
  }
  .prompt-label {
    font-family: var(--font-ui);
    font-size: 8pt;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #5f748e;
    margin-bottom: 4px;
  }
  .prompt-text {
    font-family: var(--font-reading);
    font-size: 10.5pt;
    line-height: 1.54;
    color: #1c1b18;
    white-space: normal;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .essay-title-block {
    text-align: center;
    margin: 20px auto 24px;
    padding: 4px 16px 18px;
    max-width: 92%;
  }
  .essay-title-block::after {
    content: "";
    display: block;
    width: 56px;
    height: 1.5px;
    background: #5f748e;
    opacity: 0.45;
    margin: 15px auto 0;
    border-radius: 2px;
  }
  .essay-main-title {
    margin: 0;
    font-family: var(--font-reading);
    font-size: 1.62em;
    font-weight: 700;
    line-height: 1.24;
    letter-spacing: -0.015em;
    color: #111;
  }
  .essay-subtitle {
    margin: 8px auto 0;
    font-family: var(--font-reading);
    font-size: 1.04em;
    font-weight: 400;
    font-style: italic;
    line-height: 1.42;
    color: #656159;
    max-width: 88%;
  }
  .prose > *:first-child { margin-top: 0; }
  .prose p { margin: 0 0 10px; text-align: ${chosenAlign}; ${hyphenCss} }
  .prose h1, .prose h2, .prose h3 {
    font-family: var(--font-reading);
    color: #111;
    font-weight: 700;
    page-break-after: avoid;
    break-after: avoid;
  }
  .prose h1 { font-size: calc(15.5pt * var(--answer-scale, 1)); margin: 16px 0 8px; line-height: 1.3; }
  .prose h2 { font-size: calc(13pt * var(--answer-scale, 1)); margin: 14px 0 6px; line-height: 1.35; }
  .prose h3 { font-size: calc(11.5pt * var(--answer-scale, 1)); margin: 12px 0 5px; line-height: 1.4; }
  .prose ul, .prose ol { margin: 0 0 10px; padding-left: 22px; }
  .prose li { margin-bottom: 5px; text-align: ${chosenAlign}; ${hyphenCss} }
  .prose strong { font-weight: 700; color: #111; }
  .prose blockquote {
    margin: 10px 0;
    padding: 7px 13px;
    border-left: 3px solid #5f748e;
    color: #3a3731;
    background: #faf9f6;
  }
  .prose code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: calc(9.2pt * var(--answer-scale, 1));
    background: #f4f3ef;
    padding: 1px 4px;
    border-radius: 4px;
    border: 1px solid #d9d5cc;
  }
  .prose pre {
    background: #f4f3ef;
    border: 1px solid #d9d5cc;
    padding: 10px 12px;
    border-radius: 6px;
    overflow-x: auto;
    font-size: calc(9pt * var(--answer-scale, 1));
    line-height: 1.45;
    page-break-inside: avoid;
  }
  .prose pre code { background: transparent; padding: 0; border: none; }
  .prose table {
    width: 100%;
    border-collapse: collapse;
    margin: 12px 0;
    font-size: calc(9.5pt * var(--answer-scale, 1));
    font-family: var(--font-reading);
  }
  .prose th, .prose td {
    border: 1px solid #d9d5cc;
    padding: 6px 8px;
    text-align: left;
    vertical-align: top;
  }
  .prose th { background: #f5f3ed; font-weight: 700; color: #111; }
  .prose tr:nth-child(even) td { background: #fcfbf8; }
  .prose a { color: #2557a7; text-decoration: underline; }
  .prose hr { border: none; border-top: 1px solid #e2ded5; margin: 14px 0; }
  .panelists-wrap { margin-top: 24px; padding-top: 14px; border-top: 1.5px solid #e2ded5; }
  .section-divider {
    font-family: var(--font-ui);
    font-size: 9.5pt;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: #5f748e;
    margin-bottom: 12px;
  }
  .panelist { margin-bottom: 18px; padding-bottom: 12px; border-bottom: 1px solid #ece8df; }
  .panelist:last-child { border-bottom: none; }
  .panelist h3 {
    font-family: var(--font-ui);
    font-size: 11.5pt;
    margin: 0 0 8px;
    color: #111;
  }
</style>
</head>
<body>
  <header class="doc-header">
    <div class="kicker">Model Collab Studio · ${escapeHtmlServer(dateStr)}</div>
    <h1 class="doc-title">${escapeHtmlServer(fullTitle)}</h1>
    <div class="doc-meta">${escapeHtmlServer(msg.directorLabel || "AI Team")} · ${escapeHtmlServer(modeLabel + depthLabel)}</div>
  </header>
  ${promptBlock}
  ${essayTitleBlock}
  <article class="prose">${renderMarkdownServer(essayBodyText)}</article>
  ${panelistsBlock}
</body>
</html>`;
}

function buildFallbackPdfBuffer(title, subtitle, markdownText, richCtx = null) {
  const sanitize = (s) =>
    String(s || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[\u2018\u2019\u2032]/g, "'")
      .replace(/[\u201C\u201D\u2033]/g, '"')
      .replace(/[\u2013\u2014]/g, " -- ")
      .replace(/\u2026/g, "...")
      .replace(/[\u2022\u00B7]/g, "-")
      .replace(/\u00A0/g, " ")
      .replace(/\u2192/g, "->")
      .replace(/\u2190/g, "<-")
      .replace(/[^\x20-\x7E\n]/g, " ");
  const escPdf = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

  const styleOpts = (richCtx && richCtx.styleOpts) || {};
  const fontChoice = String(styleOpts.font || "editorial").trim().toLowerCase();
  const isMono = fontChoice === "mono";
  const isSans = fontChoice === "sans" || fontChoice === "humanist";
  const baseFonts = isMono
    ? { reg: "Courier", bold: "Courier-Bold", ital: "Courier-Oblique", boldItal: "Courier-BoldOblique" }
    : isSans
      ? { reg: "Helvetica", bold: "Helvetica-Bold", ital: "Helvetica-Oblique", boldItal: "Helvetica-BoldOblique" }
      : { reg: "Times-Roman", bold: "Times-Bold", ital: "Times-Italic", boldItal: "Times-BoldItalic" };

  const rawScale = parseFloat(styleOpts.scale);
  const scale = Number.isFinite(rawScale) ? Math.min(1.35, Math.max(0.85, rawScale)) : 1;
  const spacingMap = { tight: 1.34, standard: 1.50, relaxed: 1.68, double: 1.88 };
  const lineMult = spacingMap[styleOpts.spacing] || 1.50;
  const alignMode = styleOpts.justify === "center" ? "center" : "left";

  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN_X = 56;
  const CONTENT_W = PAGE_W - MARGIN_X * 2; // 500pt
  const TOP_Y = PAGE_H - 56;
  const BOTTOM_Y = 56;

  // Approximate character width factor per pt for clean proportional wrapping & centering
  const charWidthFactor = (ch, fontKey) => {
    if (isMono) return 0.60;
    if (ch === " ") return 0.27;
    if ("ilIj.,:;|!'\`".includes(ch)) return 0.27;
    if ("MW@%".includes(ch)) return 0.83;
    if ("ABCDEFGHJKLNOPQRSTUVXYZ".includes(ch)) return fontKey === "F2" || fontKey === "F4" ? 0.67 : 0.63;
    if ("mw".includes(ch)) return 0.72;
    if ("frt()[]{}\"-".includes(ch)) return 0.35;
    return fontKey === "F2" || fontKey === "F4" ? 0.50 : (isSans ? 0.51 : 0.47);
  };
  const measureTextPt = (str, size, fontKey = "F1") => {
    let w = 0;
    for (let i = 0; i < str.length; i++) w += charWidthFactor(str[i], fontKey) * size;
    return w;
  };
  const measureRunsPt = (runs, size) => runs.reduce((acc, r) => acc + measureTextPt(r.text, size, r.font), 0);

  const parseInlineRuns = (rawLine, baseFont = "F1") => {
    const clean = sanitize(rawLine)
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, "")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)")
      .replace(/`([^`]+)`/g, "$1");
    const runs = [];
    const re = /(\*{3}[^*]+\*{3}|\*{2}[^*]+\*{2}|\*[^*\s][^*]*?\*)/g;
    let last = 0;
    let m;
    while ((m = re.exec(clean)) !== null) {
      if (m.index > last) runs.push({ text: clean.slice(last, m.index), font: baseFont });
      const tok = m[0];
      if (tok.startsWith("***") && tok.endsWith("***")) {
        runs.push({ text: tok.slice(3, -3), font: "F4" });
      } else if (tok.startsWith("**") && tok.endsWith("**")) {
        runs.push({ text: tok.slice(2, -2), font: "F2" });
      } else if (tok.startsWith("*") && tok.endsWith("*")) {
        runs.push({ text: tok.slice(1, -1), font: baseFont === "F2" ? "F4" : "F3" });
      } else {
        runs.push({ text: tok, font: baseFont });
      }
      last = m.index + tok.length;
    }
    if (last < clean.length) runs.push({ text: clean.slice(last), font: baseFont });
    return runs.length ? runs : [{ text: "", font: baseFont }];
  };

  const wrapRunsPt = (runs, size, maxWidthPt) => {
    const tokens = [];
    for (const r of runs) {
      const parts = r.text.split(/(\s+)/);
      for (const p of parts) {
        if (p) tokens.push({ text: p, font: r.font, w: measureTextPt(p, size, r.font) });
      }
    }
    const lines = [];
    let cur = [];
    let curW = 0;
    for (const tok of tokens) {
      const isSpace = /^\s+$/.test(tok.text);
      if (isSpace && curW === 0) continue;
      if (!isSpace && tok.w > maxWidthPt && tok.text.length > 12) {
        // Hard-break very long URLs/tokens
        let rem = tok.text;
        while (rem.length) {
          let take = 1;
          while (take < rem.length && measureTextPt(rem.slice(0, take + 1), size, tok.font) <= (maxWidthPt - curW)) take++;
          if (curW > 0 && take <= 2) {
            while (cur.length && /^\s+$/.test(cur[cur.length - 1].text)) cur.pop();
            if (cur.length) lines.push(cur);
            cur = [];
            curW = 0;
            continue;
          }
          const chunk = rem.slice(0, take);
          cur.push({ text: chunk, font: tok.font });
          curW += measureTextPt(chunk, size, tok.font);
          rem = rem.slice(take);
          if (rem.length) {
            lines.push(cur);
            cur = [];
            curW = 0;
          }
        }
        continue;
      }
      if (!isSpace && curW > 0 && curW + tok.w > maxWidthPt) {
        while (cur.length && /^\s+$/.test(cur[cur.length - 1].text)) cur.pop();
        if (cur.length) lines.push(cur);
        cur = [{ text: tok.text, font: tok.font }];
        curW = tok.w;
      } else {
        cur.push({ text: tok.text, font: tok.font });
        curW += tok.w;
      }
    }
    while (cur.length && /^\s+$/.test(cur[cur.length - 1].text)) cur.pop();
    if (cur.length) lines.push(cur);
    return lines.length ? lines : [[{ text: "", font: "F1" }]];
  };

  const blocks = [];
  const chat = richCtx && richCtx.chat;
  const msg = richCtx && richCtx.msg;
  const userMsg = richCtx && richCtx.userMsg;
  const includePanelists = Boolean(richCtx && richCtx.includePanelists);

  const dateObj = (msg && msg.timestamp) ? new Date(msg.timestamp) : new Date();
  const dateStr = dateObj.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  const modeLabel = (!msg || !msg.mode || msg.mode === "ask" || msg.mode === "synthesis") ? "SYNTHESIS" : (msg.mode === "games" && msg.gameType ? `GAMES - ${String(msg.gameType).toUpperCase()}` : String(msg.mode).toUpperCase());
  const depthLabel = (msg && msg.depth && msg.depth !== "auto") ? ` - ${String(msg.depth).toUpperCase()}` : "";
  const metaLine = sanitize(`${(msg && msg.directorLabel) || subtitle || "AI Team"}  |  ${modeLabel}${depthLabel}`);

  const isBrief = Boolean(msg && msg.depth === "brief");
  let essayTitle = (!isBrief && msg && msg.essayTitle) ? String(msg.essayTitle).trim() : "";
  let essaySubtitle = (!isBrief && msg && msg.essaySubtitle) ? String(msg.essaySubtitle).trim() : "";
  let bodyMd = msg ? formatServerGamePrintMarkdown(msg) : String(markdownText || "");

  if (!isBrief && !essayTitle && bodyMd) {
    const hm = bodyMd.match(/^\s*#\s+([^\n#][^\n]*)\s*(?:\n+|$)/);
    if (hm) {
      const fullT = hm[1].trim().replace(/^\*\*(.+)\*\*$/, "$1").replace(/^["“”]+|["“”]+$/g, "").trim();
      const ci = fullT.indexOf(": ");
      if (ci >= 3 && fullT.length - ci - 2 >= 3) {
        essayTitle = fullT.slice(0, ci).trim();
        essaySubtitle = fullT.slice(ci + 2).trim();
      } else {
        essayTitle = fullT;
      }
      bodyMd = bodyMd.slice(hm[0].length).replace(/^\s+/, "");
    }
  }

  // Top studio kicker + meta + rule
  blocks.push({ kind: "text", runs: [{ text: sanitize(`MODEL COLLAB STUDIO  |  ${dateStr.toUpperCase()}`), font: "F5" }], size: 8.2, x: MARGIN_X, color: [0.37, 0.45, 0.56], gapBefore: 0, gapAfter: 3 });
  if (!essayTitle) {
    const fallbackH = wrapRunsPt(parseInlineRuns(title || "Model Collab Response", "F2"), 15.5, CONTENT_W);
    fallbackH.forEach((w, idx) => {
      blocks.push({ kind: "text", runs: w, size: 15.5, x: MARGIN_X, color: [0.07, 0.07, 0.07], gapBefore: 0, gapAfter: idx === fallbackH.length - 1 ? 3 : 2 });
    });
  }
  blocks.push({ kind: "text", runs: [{ text: metaLine, font: "F5" }], size: 9.0, x: MARGIN_X, color: [0.40, 0.38, 0.35], gapBefore: 0, gapAfter: 6 });
  blocks.push({ kind: "rule", x1: MARGIN_X, x2: PAGE_W - MARGIN_X, color: [0.88, 0.87, 0.84], width: 0.9, gapBefore: 1, gapAfter: 12 });

  // Prompt callout box
  const promptExcerpt = (userMsg && userMsg.text) ? formatPromptExcerptForPdf(userMsg.text) : "";
  if (promptExcerpt) {
    blocks.push({ kind: "calloutLabel", runs: [{ text: "PROMPT", font: "F5" }], size: 7.8, x: MARGIN_X + 11, color: [0.37, 0.45, 0.56], gapBefore: 0, gapAfter: 3 });
    for (const pLine of promptExcerpt.split(/\r?\n/)) {
      const cleanP = pLine.trim();
      if (!cleanP) {
        blocks.push({ kind: "blank", size: 4 });
        continue;
      }
      const wrappedP = wrapRunsPt(parseInlineRuns(cleanP, "F1"), 10.0, CONTENT_W - 22);
      wrappedP.forEach((w) => {
        blocks.push({ kind: "calloutLine", runs: w, size: 10.0, x: MARGIN_X + 11, color: [0.15, 0.14, 0.13], gapBefore: 0, gapAfter: 3.5 });
      });
    }
    blocks.push({ kind: "blank", size: 10 });
  }

  // Centered Editorial Essay Title + Italic Subtitle + Slate Divider (matches in-app presentation!)
  if (essayTitle) {
    const titleSize = Math.round(19.5 * scale * 10) / 10;
    const wrappedET = wrapRunsPt(parseInlineRuns(essayTitle, "F2"), titleSize, CONTENT_W - 28);
    wrappedET.forEach((w, idx) => {
      blocks.push({
        kind: "text",
        runs: w,
        size: titleSize,
        align: "center",
        color: [0.08, 0.08, 0.07],
        gapBefore: idx === 0 ? 8 : 0,
        gapAfter: idx === wrappedET.length - 1 ? (essaySubtitle ? 6 : 10) : 3.5,
      });
    });
    if (essaySubtitle) {
      const subSize = Math.round(12.0 * scale * 10) / 10;
      const wrappedES = wrapRunsPt(parseInlineRuns(essaySubtitle, "F3"), subSize, CONTENT_W - 48);
      wrappedES.forEach((w, idx) => {
        blocks.push({
          kind: "text",
          runs: w,
          size: subSize,
          align: "center",
          color: [0.40, 0.38, 0.35],
          gapBefore: 0,
          gapAfter: idx === wrappedES.length - 1 ? 10 : 3,
        });
      });
    }
    const midX = PAGE_W / 2;
    blocks.push({ kind: "rule", x1: midX - 24, x2: midX + 24, color: [0.37, 0.45, 0.56], width: 1.3, gapBefore: 2, gapAfter: 16 });
  }

  const bodySize = Math.round(11.2 * scale * 10) / 10;
  const lineGap = Math.max(2.5, Math.round((bodySize * (lineMult - 1)) * 10) / 10);

  const appendMarkdownBody = (mdSource) => {
    const rawLines = String(mdSource || "").replace(/\r\n/g, "\n").split("\n");
    let inCode = false;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const trimmed = line.trim();
      if (trimmed.startsWith("```")) {
        inCode = !inCode;
        blocks.push({ kind: "blank", size: 4 });
        continue;
      }
      if (inCode) {
        for (const w of wrapRunsPt([{ text: sanitize(line), font: "F6" }], 9.2, CONTENT_W - 20)) {
          blocks.push({ kind: "codeLine", runs: w, size: 9.2, x: MARGIN_X + 10, color: [0.14, 0.14, 0.13], gapBefore: 0, gapAfter: 2.5 });
        }
        continue;
      }
      if (!trimmed) {
        blocks.push({ kind: "blank", size: Math.round(6.5 * scale) });
        continue;
      }
      if (/^([-*_])\1{2,}$/.test(trimmed)) {
        blocks.push({ kind: "rule", x1: MARGIN_X, x2: PAGE_W - MARGIN_X, color: [0.86, 0.85, 0.81], width: 0.75, gapBefore: 6, gapAfter: 10 });
        continue;
      }
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
      if (/^\s*\|.+\|\s*$/.test(line)) {
        const cells = trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
        const isHeaderRow = (i + 1 < rawLines.length) && /^\s*\|[\s:|-]+\|\s*$/.test(rawLines[i + 1]);
        const joined = cells.join("   |   ");
        const tFont = isHeaderRow ? "F2" : "F1";
        for (const w of wrapRunsPt(parseInlineRuns(joined, tFont), 9.6 * scale, CONTENT_W - 14)) {
          blocks.push({ kind: isHeaderRow ? "tableHead" : "tableRow", runs: w, size: 9.6 * scale, x: MARGIN_X + 7, color: [0.11, 0.11, 0.10], gapBefore: 0, gapAfter: 3.5 });
        }
        continue;
      }
      const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        const lvl = hMatch[1].length;
        const hSize = (lvl === 1 ? 15.0 : lvl === 2 ? 13.2 : 11.8) * scale;
        const cleanH = hMatch[2].replace(/^\*\*(.+)\*\*$/, "$1");
        const wrappedH = wrapRunsPt(parseInlineRuns(cleanH, "F2"), hSize, CONTENT_W);
        wrappedH.forEach((w, idx) => {
          blocks.push({
            kind: "heading",
            runs: w,
            size: hSize,
            x: MARGIN_X,
            color: [0.07, 0.07, 0.07],
            keepWithNext: idx === wrappedH.length - 1,
            gapBefore: idx === 0 ? 11 : 0,
            gapAfter: idx === wrappedH.length - 1 ? 5 : 2.5,
          });
        });
        continue;
      }
      const qMatch = trimmed.match(/^>\s?(.*)$/);
      if (qMatch) {
        const wrappedQ = wrapRunsPt(parseInlineRuns(qMatch[1], "F3"), bodySize * 0.96, CONTENT_W - 24);
        wrappedQ.forEach((w) => {
          blocks.push({ kind: "quoteLine", runs: w, size: bodySize * 0.96, x: MARGIN_X + 13, color: [0.23, 0.22, 0.19], gapBefore: 0, gapAfter: lineGap });
        });
        continue;
      }
      const bMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
      if (bMatch) {
        const indent = bMatch[1].length >= 2 ? MARGIN_X + 26 : MARGIN_X + 14;
        const wrappedB = wrapRunsPt(parseInlineRuns(bMatch[2], "F1"), bodySize, PAGE_W - MARGIN_X - indent);
        wrappedB.forEach((w, idx) => {
          blocks.push({
            kind: "bulletLine",
            bulletX: idx === 0 ? indent - 10 : 0,
            runs: w,
            size: bodySize,
            x: indent,
            color: [0.11, 0.11, 0.09],
            gapBefore: 0,
            gapAfter: idx === wrappedB.length - 1 ? lineGap + 1.5 : lineGap * 0.85,
          });
        });
        continue;
      }
      const nMatch = line.match(/^(\s*)(\d+\.)\s+(.*)$/);
      if (nMatch) {
        const indent = MARGIN_X + 18;
        const wrappedN = wrapRunsPt(parseInlineRuns(nMatch[3], "F1"), bodySize, PAGE_W - MARGIN_X - indent);
        wrappedN.forEach((w, idx) => {
          blocks.push({
            kind: "numLine",
            numLabel: idx === 0 ? nMatch[2] : "",
            numX: MARGIN_X,
            runs: w,
            size: bodySize,
            x: indent,
            color: [0.11, 0.11, 0.09],
            gapBefore: 0,
            gapAfter: idx === wrappedN.length - 1 ? lineGap + 1.5 : lineGap * 0.85,
          });
        });
        continue;
      }
      const wrappedP = wrapRunsPt(parseInlineRuns(trimmed, "F1"), bodySize, CONTENT_W);
      wrappedP.forEach((w, idx) => {
        blocks.push({
          kind: "text",
          runs: w,
          size: bodySize,
          align: alignMode,
          x: MARGIN_X,
          color: [0.11, 0.11, 0.09],
          gapBefore: 0,
          gapAfter: idx === wrappedP.length - 1 ? lineGap + 3 : lineGap,
        });
      });
    }
  };

  appendMarkdownBody(bodyMd);

  if (includePanelists && msg && Array.isArray(msg.panelists) && msg.panelists.length) {
    blocks.push({ kind: "rule", x1: MARGIN_X, x2: PAGE_W - MARGIN_X, color: [0.85, 0.84, 0.80], width: 1.0, gapBefore: 14, gapAfter: 8 });
    blocks.push({ kind: "text", runs: [{ text: "INDIVIDUAL MODEL REPLIES", font: "F5" }], size: 8.8, x: MARGIN_X, color: [0.37, 0.45, 0.56], gapBefore: 0, gapAfter: 8 });
    for (const p of msg.panelists) {
      blocks.push({ kind: "heading", runs: [{ text: sanitize(p.label || "Model"), font: "F2" }], size: 12.2 * scale, x: MARGIN_X, color: [0.08, 0.08, 0.08], keepWithNext: true, gapBefore: 8, gapAfter: 4 });
      appendMarkdownBody(p.text || "");
    }
  }

  // Paginate cleanly (avoiding orphaned headings at bottom of page)
  const pages = [];
  let y = TOP_Y;
  let curPage = [];
  for (let i = 0; i < blocks.length; i++) {
    const item = blocks[i];
    if (item.kind === "blank") {
      if (curPage.length > 0) y -= item.size;
      continue;
    }
    const itemH = (item.gapBefore || 0) + (item.kind === "rule" ? 6 : item.size + (item.gapAfter || 3));
    const orphanGuard = item.keepWithNext ? 28 : 0;
    if (curPage.length > 0 && (y - itemH - orphanGuard) < BOTTOM_Y) {
      pages.push(curPage);
      curPage = [];
      y = TOP_Y;
    }
    y -= item.gapBefore || 0;
    if (item.kind === "rule") {
      curPage.push({ ...item, y: y - 2 });
      y -= 4 + (item.gapAfter || 6);
    } else {
      curPage.push({ ...item, y });
      y -= item.size + (item.gapAfter || 3);
    }
  }
  if (curPage.length) pages.push(curPage);
  if (!pages.length) pages.push([{ kind: "text", runs: [{ text: "(Empty response)", font: "F1" }], size: 11, x: MARGIN_X, y: TOP_Y, color: [0.2, 0.2, 0.2] }]);

  const objects = [];
  const addObj = (body) => { objects.push(body); return objects.length; };
  const f1Id = addObj(`<< /Type /Font /Subtype /Type1 /BaseFont /${baseFonts.reg} >>`);
  const f2Id = addObj(`<< /Type /Font /Subtype /Type1 /BaseFont /${baseFonts.bold} >>`);
  const f3Id = addObj(`<< /Type /Font /Subtype /Type1 /BaseFont /${baseFonts.ital} >>`);
  const f4Id = addObj(`<< /Type /Font /Subtype /Type1 /BaseFont /${baseFonts.boldItal} >>`);
  const f5Id = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");
  const f6Id = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>");

  const pageIds = [];
  const pagesPlaceholderId = addObj("");
  const totalPages = pages.length;

  pages.forEach((pItems, pageIdx) => {
    const cmds = [];
    for (const l of pItems) {
      if (l.kind === "rule") {
        const [r, g, b] = l.color || [0.82, 0.80, 0.76];
        cmds.push(`${r.toFixed(2)} ${g.toFixed(2)} ${b.toFixed(2)} RG ${(l.width || 0.8).toFixed(2)} w ${l.x1.toFixed(1)} ${l.y.toFixed(1)} m ${l.x2.toFixed(1)} ${l.y.toFixed(1)} l S 0 0 0 RG`);
        continue;
      }
      if (l.kind === "calloutLabel" || l.kind === "calloutLine") {
        const bandTop = l.y + l.size * 0.88;
        const bandH = l.size + (l.gapAfter || 3) + 1.2;
        cmds.push(`0.969 0.965 0.949 rg ${MARGIN_X} ${(bandTop - bandH).toFixed(1)} ${CONTENT_W} ${bandH.toFixed(1)} re f`);
        cmds.push(`0.373 0.455 0.557 rg ${MARGIN_X} ${(bandTop - bandH).toFixed(1)} 2.4 ${bandH.toFixed(1)} re f`);
      } else if (l.kind === "quoteLine") {
        const bandTop = l.y + l.size * 0.86;
        const bandH = l.size + (l.gapAfter || 3) + 1.0;
        cmds.push(`0.980 0.976 0.965 rg ${MARGIN_X + 2} ${(bandTop - bandH).toFixed(1)} ${CONTENT_W - 4} ${bandH.toFixed(1)} re f`);
        cmds.push(`0.373 0.455 0.557 rg ${MARGIN_X + 2} ${(bandTop - bandH).toFixed(1)} 2.2 ${bandH.toFixed(1)} re f`);
      } else if (l.kind === "codeLine" || l.kind === "tableHead" || l.kind === "tableRow") {
        const bandTop = l.y + l.size * 0.86;
        const bandH = l.size + (l.gapAfter || 2.5) + 1.2;
        const fill = l.kind === "tableHead" ? "0.945 0.937 0.914" : "0.965 0.961 0.949";
        cmds.push(`${fill} rg ${MARGIN_X} ${(bandTop - bandH).toFixed(1)} ${CONTENT_W} ${bandH.toFixed(1)} re f`);
      }

      const [cr, cg, cb] = l.color || [0.11, 0.11, 0.09];
      let drawX = l.x || MARGIN_X;
      if (l.align === "center") {
        const lineW = measureRunsPt(l.runs, l.size);
        drawX = Math.max(MARGIN_X, (PAGE_W - lineW) / 2);
      }
      if (l.bulletX) {
        cmds.push(`0.37 0.45 0.56 rg BT /F2 ${l.size.toFixed(1)} Tf ${l.bulletX.toFixed(1)} ${l.y.toFixed(1)} Td (-) Tj ET`);
      }
      if (l.numLabel) {
        cmds.push(`0.37 0.45 0.56 rg BT /F2 ${(l.size * 0.95).toFixed(1)} Tf ${l.numX.toFixed(1)} ${l.y.toFixed(1)} Td (${escPdf(l.numLabel)}) Tj ET`);
      }
      const runCmds = l.runs
        .map((r) => `/${r.font} ${l.size.toFixed(1)} Tf (${escPdf(r.text)}) Tj`)
        .join(" ");
      cmds.push(`${cr.toFixed(2)} ${cg.toFixed(2)} ${cb.toFixed(2)} rg BT ${drawX.toFixed(1)} ${l.y.toFixed(1)} Td ${runCmds} ET 0 0 0 rg`);
    }

    if (totalPages > 1) {
      const pgLbl = `${pageIdx + 1} / ${totalPages}`;
      const pgW = measureTextPt(pgLbl, 8.5, "F5");
      cmds.push(`0.52 0.50 0.46 rg BT /F5 8.5 Tf ${((PAGE_W - pgW) / 2).toFixed(1)} 28.0 Td (${escPdf(pgLbl)}) Tj ET 0 0 0 rg`);
    }

    const stream = cmds.join("\n");
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesPlaceholderId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${f1Id} 0 R /F2 ${f2Id} 0 R /F3 ${f3Id} 0 R /F4 ${f4Id} 0 R /F5 ${f5Id} 0 R /F6 ${f6Id} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  });

  objects[pagesPlaceholderId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesPlaceholderId} 0 R >>`);

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let idx = 0; idx < objects.length; idx++) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += `${idx + 1} 0 obj\n${objects[idx]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let idx = 1; idx <= objects.length; idx++) {
    pdf += `${String(offsets[idx]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

function findChromeBinary() {
  if (process.env.CHROME_BIN) {
    try { if (fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN; } catch {}
  }
  const winPf = process.env.ProgramFiles || "C:\\Program Files";
  const winPf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const winLocal = process.env.LOCALAPPDATA || "";
  const candidates = IS_WIN
    ? [
        path.join(winPf, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(winPf86, "Google", "Chrome", "Application", "chrome.exe"),
        winLocal ? path.join(winLocal, "Google", "Chrome", "Application", "chrome.exe") : "",
        path.join(winPf86, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(winPf, "Microsoft", "Edge", "Application", "msedge.exe"),
        winLocal ? path.join(winLocal, "Microsoft", "Edge", "Application", "msedge.exe") : "",
        path.join(winPf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        winLocal ? path.join(winLocal, "BraveSoftware", "Brave-Browser", "Application", "brave.exe") : "",
      ].filter(Boolean)
    : [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/snap/bin/chromium",
        "/usr/bin/microsoft-edge",
      ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch {}
  }
  return null;
}

function decodeClientPdfBase64(rawBase64) {
  if (!rawBase64 || typeof rawBase64 !== "string") return null;
  try {
    const buf = Buffer.from(rawBase64.trim(), "base64");
    if (buf.length > 100 && buf.subarray(0, 5).toString("ascii") === "%PDF-") return buf;
  } catch {}
  return null;
}

function generatePdfBuffer(chat, msg, userMsg, includePanelists, styleOpts = {}) {
  // Fast (~20ms), non-blocking pure Node.js editorial vector PDF typesetter.
  // Eliminates multi-second headless Chrome / cupsfilter stalls and 20MB raster canvas bloat.
  const plainParts = [];
  const promptExcerpt = userMsg && userMsg.text ? formatPromptExcerptForPdf(userMsg.text) : "";
  if (promptExcerpt) plainParts.push(`Prompt: ${promptExcerpt}\n`);
  plainParts.push((msg && msg.text) || "");
  if (includePanelists && msg && Array.isArray(msg.panelists)) {
    for (const p of msg.panelists) {
      plainParts.push(`\n--- ${p.label || "Model"} ---\n${p.text || ""}`);
    }
  }
  const baseTitle = getFullPrintTitle(chat, userMsg);
  const fallbackTitle = (msg && msg.isIndividualPeer && msg.directorLabel)
    ? `${baseTitle} — ${msg.directorLabel}`
    : baseTitle;
  return buildFallbackPdfBuffer(
    fallbackTitle,
    `${(msg && msg.directorLabel) || "AI Team"} · Model Collab Studio`,
    plainParts.join("\n"),
    { chat, msg, userMsg, includePanelists, styleOpts }
  );
}

function extractExportRecordFromChat(chat, msgId, msgIndex, peerIndex = -1) {
  if (!chat || !Array.isArray(chat.messages)) return null;
  let idx = -1;
  if (msgId) idx = chat.messages.findIndex((m) => m && m.id === msgId);
  if (idx < 0 && Number.isInteger(msgIndex) && msgIndex >= 0 && msgIndex < chat.messages.length) {
    idx = msgIndex;
  }
  if (idx < 0) {
    for (let j = chat.messages.length - 1; j >= 0; j--) {
      if (chat.messages[j] && chat.messages[j].role === "assistant") { idx = j; break; }
    }
  }
  if (idx < 0) return null;
  let msg = chat.messages[idx];
  if (!msg || msg.role !== "assistant") return null;
  let peerLabel = "";
  if (Number.isInteger(peerIndex) && peerIndex >= 0 && Array.isArray(msg.panelists) && msg.panelists[peerIndex]) {
    const p = msg.panelists[peerIndex];
    peerLabel = String(p.label || "Model").trim();
    msg = {
      ...msg,
      directorLabel: peerLabel,
      text: p.text || "",
      essayTitle: "",
      essaySubtitle: "",
      panelists: [],
      isIndividualPeer: true,
      peerIndex,
    };
  } else if (msg.isIndividualPeer && msg.directorLabel) {
    peerLabel = String(msg.directorLabel).trim();
  }
  let userMsg = null;
  for (let j = idx - 1; j >= 0; j--) {
    if (chat.messages[j] && chat.messages[j].role === "user") { userMsg = chat.messages[j]; break; }
  }
  return { chat, msg, userMsg, peerLabel };
}

function findMessageForExport(chatId, msgId, msgIndex, user = null, peerIndex = -1, opts = {}) {
  const cleanGuestId = String((opts && opts.guestId) || "").trim();
  if (cleanGuestId && user && user.role === "host") {
    const users = loadUsers();
    const guest = (users.guests || []).find((g) => g && g.id === cleanGuestId && g.grantHostWorkAccess);
    if (guest) {
      const gStore = loadStore({ role: "guest", id: guest.id });
      const gChat = (gStore.chats || []).find((c) => c && c.id === chatId);
      const hit = extractExportRecordFromChat(gChat, msgId, msgIndex, peerIndex);
      if (hit) return hit;
    }
  }
  if (chatId) {
    const store = loadStore(user);
    const chat = (store.chats || []).find((c) => c && c.id === chatId);
    const hit = extractExportRecordFromChat(chat, msgId, msgIndex, peerIndex);
    if (hit) return hit;
    if (user && user.role === "host") {
      const users = loadUsers();
      for (const g of users.guests || []) {
        if (!g || !g.grantHostWorkAccess) continue;
        const gStore = loadStore({ role: "guest", id: g.id });
        const gChat = (gStore.chats || []).find((c) => c && c.id === chatId);
        const gHit = extractExportRecordFromChat(gChat, msgId, msgIndex, peerIndex);
        if (gHit) return gHit;
      }
    } else if (user && isGuestLike(user) && user.grantHostWorkAccess) {
      const hStore = loadStore(null);
      const hChat = (hStore.chats || []).find((c) => c && c.id === chatId);
      const hHit = extractExportRecordFromChat(hChat, msgId, msgIndex, peerIndex);
      if (hHit) return hHit;
    }
  }
  const snap = opts && opts.msgSnapshot;
  if (snap && typeof snap === "object" && (typeof snap.text === "string" || snap.gameData)) {
    let msg = { ...snap, role: "assistant" };
    let peerLabel = msg.isIndividualPeer ? String(msg.directorLabel || "").trim() : "";
    if (!msg.isIndividualPeer && Number.isInteger(peerIndex) && peerIndex >= 0 && Array.isArray(msg.panelists) && msg.panelists[peerIndex]) {
      const p = msg.panelists[peerIndex];
      peerLabel = String(p.label || "Model").trim();
      msg = {
        ...msg,
        directorLabel: peerLabel,
        text: p.text || "",
        essayTitle: "",
        essaySubtitle: "",
        panelists: [],
        isIndividualPeer: true,
        peerIndex,
      };
    }
    const userMsg = (opts.userMsgSnapshot && typeof opts.userMsgSnapshot === "object")
      ? { role: "user", text: String(opts.userMsgSnapshot.text || "") }
      : null;
    const chatTitle = String(opts.title || msg.essayTitle || "Model Collab Response").trim() || "Model Collab Response";
    return {
      chat: { id: chatId || "snapshot", title: chatTitle, messages: userMsg ? [userMsg, msg] : [msg] },
      msg,
      userMsg,
      peerLabel,
    };
  }
  return null;
}

const SHARED_PDF_TTL_MS = 30 * 24 * 60 * 60 * 1000;
function pruneSharedPdfs() {
  try {
    if (!fs.existsSync(SHARED_PDFS_DIR)) return;
    const now = Date.now();
    const pdfFiles = fs.readdirSync(SHARED_PDFS_DIR)
      .filter((f) => /^[a-f0-9]{24}\.pdf$/.test(f))
      .map((f) => {
        const full = path.join(SHARED_PDFS_DIR, f);
        const st = fs.statSync(full);
        return { token: f.slice(0, 24), full, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    pdfFiles.forEach((item, idx) => {
      if (idx >= 200 || (now - item.mtimeMs) > SHARED_PDF_TTL_MS) {
        try { fs.unlinkSync(item.full); } catch {}
        try { fs.unlinkSync(path.join(SHARED_PDFS_DIR, `${item.token}.json`)); } catch {}
      }
    });
  } catch {}
}

function createSharedPdfRecord(pdfBuf, rawFilename = "Model-Collab-Response.pdf", title = "") {
  pruneSharedPdfs();
  const token = crypto.randomBytes(12).toString("hex");
  const cleanBase = String(rawFilename || "Model-Collab-Response")
    .replace(/\.pdf$/i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72) || "Model-Collab-Response";
  const filename = `${cleanBase}.pdf`;
  fs.writeFileSync(path.join(SHARED_PDFS_DIR, `${token}.pdf`), pdfBuf);
  fs.writeFileSync(
    path.join(SHARED_PDFS_DIR, `${token}.json`),
    JSON.stringify({ token, filename, title: String(title || cleanBase).slice(0, 180), createdAt: new Date().toISOString() }),
    "utf8"
  );
  const basePath = `/api/shared-pdf/${token}/${encodeURIComponent(filename)}`;
  return { token, filename, inlineUrl: basePath, downloadUrl: `${basePath}?download=1` };
}

function readSharedPdfRecord(tokenRaw) {
  const token = String(tokenRaw || "").trim().toLowerCase();
  if (!/^[a-f0-9]{24}$/.test(token)) return null;
  const pdfPath = path.join(SHARED_PDFS_DIR, `${token}.pdf`);
  const metaPath = path.join(SHARED_PDFS_DIR, `${token}.json`);
  try {
    if (!fs.existsSync(pdfPath)) return null;
    const st = fs.statSync(pdfPath);
    if (Date.now() - st.mtimeMs > SHARED_PDF_TTL_MS) {
      try { fs.unlinkSync(pdfPath); } catch {}
      try { fs.unlinkSync(metaPath); } catch {}
      return null;
    }
    let filename = "Model-Collab-Response.pdf";
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (meta && typeof meta.filename === "string" && meta.filename.trim()) filename = meta.filename.trim();
    }
    return { buffer: fs.readFileSync(pdfPath), filename };
  } catch {
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  try {
    if (req.method === "GET" && url.pathname === "/") {
      const html = fs.readFileSync(INDEX_HTML_PATH, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && (url.pathname === "/apple-touch-icon.png" || url.pathname === "/icon.png")) {
      const iconPath = path.join(__dirname, "icon.png");
      if (fs.existsSync(iconPath)) {
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" });
        res.end(fs.readFileSync(iconPath));
        return;
      }
    }

    if (req.method === "GET" && url.pathname === "/icon.svg") {
      const svgPath = path.join(__dirname, "icon.svg");
      if (fs.existsSync(svgPath)) {
        res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600" });
        res.end(fs.readFileSync(svgPath));
        return;
      }
    }

    if (req.method === "GET" && url.pathname === "/manifest.json") {
      const manifest = {
        name: "Model Collab",
        short_name: "Model Collab",
        description: "Multi-AI research and collaboration studio",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: "#f7f6f2",
        theme_color: "#1c1b18",
        icons: [
          { src: "/icon.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
          { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }
        ]
      };
      res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" });
      res.end(JSON.stringify(manifest, null, 2));
      return;
    }

    if (req.method === "GET" && url.pathname === "/sw.js") {
      const sw = `self.addEventListener("install", () => self.skipWaiting());\nself.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));\nself.addEventListener("fetch", () => {});\n`;
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(sw);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      sendJson(res, 200, { ok: true, version: APP_VERSION, cloudMode: CLOUD_MODE });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/build") {
      const htmlMtime = fs.existsSync(INDEX_HTML_PATH) ? Math.floor(fs.statSync(INDEX_HTML_PATH).mtimeMs) : 0;
      const srvMtime = fs.existsSync(__filename) ? Math.floor(fs.statSync(__filename).mtimeMs) : 0;
      sendJson(res, 200, { version: APP_VERSION, build: `${APP_VERSION}-${htmlMtime}-${srvMtime}` });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/auth/me") {
      const reqUser = getRequestUser(req);
      const users = loadUsers();
      sendJson(res, 200, {
        cloudMode: CLOUD_MODE,
        authenticated: Boolean(reqUser),
        hostSetupNeeded: CLOUD_MODE && !(users.host && users.host.passwordHash),
        hostEmailConfigured: Boolean(HOST_EMAIL),
        user: summarizeUserSelf(reqUser),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/register") {
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const name = String(body.name || "").trim().slice(0, 80);
      const password = String(body.password || "");
      if (!email || !email.includes("@")) {
        sendJson(res, 400, { error: "Please enter a valid email address." });
        return;
      }
      if (password.length < 6) {
        sendJson(res, 400, { error: "Password must be at least 6 characters." });
        return;
      }
      const users = loadUsers();
      const hostNeedsSetup = !(users.host && users.host.passwordHash);
      if (hostNeedsSetup && (!HOST_EMAIL || email === HOST_EMAIL)) {
        users.host = {
          id: "host",
          email,
          name: name || "Host",
          role: "host",
          passwordHash: hashPassword(password),
          createdAt: new Date().toISOString(),
        };
        saveUsers(users);
        const token = createSessionToken({ role: "host", id: "host", email, exp: Date.now() + 30 * 86400 * 1000 });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Set-Cookie": makeSessionCookie(req, token),
        });
        res.end(JSON.stringify({ ok: true, user: summarizeUserSelf({ ...users.host, role: "host" }) }));
        return;
      }

      const guest = users.guests.find((g) => g.email.toLowerCase() === email);
      if (!guest) {
        sendJson(res, 403, { error: "This circle is invite-only. Ask the Host or a Guest to invite your email address first." });
        return;
      }
      if (guest.passwordHash) {
        sendJson(res, 409, { error: "This account is already set up. Please sign in instead." });
        return;
      }
      const activatedIso = new Date().toISOString();
      guest.passwordHash = hashPassword(password);
      if (name) guest.name = name;
      guest.loginCount = 1;
      guest.hostNoteDismissedAt = null;
      guest.activatedAt = guest.activatedAt || activatedIso;
      guest.lastActiveAt = activatedIso;
      guest.updatedAt = activatedIso;
      saveUsers(users);
      const gRole = getGuestRole(guest);
      const token = createSessionToken({ role: gRole, id: guest.id, email: guest.email, exp: Date.now() + 30 * 86400 * 1000 });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": makeSessionCookie(req, token),
      });
      res.end(JSON.stringify({ ok: true, user: summarizeUserSelf({ ...guest, role: gRole }) }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/login") {
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const users = loadUsers();
      const wantSyncToken = Boolean(body.includeSyncToken);
      if (users.host && users.host.email.toLowerCase() === email && verifyPassword(password, users.host.passwordHash)) {
        const token = createSessionToken({ role: "host", id: "host", email: users.host.email, exp: Date.now() + 30 * 86400 * 1000 });
        const syncToken = wantSyncToken
          ? createSessionToken({ role: "host", id: "host", email: users.host.email, purpose: "sync", exp: Date.now() + 180 * 86400 * 1000 })
          : undefined;
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Set-Cookie": makeSessionCookie(req, token),
        });
        res.end(JSON.stringify({ ok: true, user: summarizeUserSelf({ ...users.host, role: "host" }), ...(syncToken ? { syncToken } : {}) }));
        return;
      }
      const guest = users.guests.find((g) => g.email.toLowerCase() === email);
      if (guest && !guest.passwordHash) {
        sendJson(res, 403, { error: "You've been invited! Switch to Create Account to set your password." });
        return;
      }
      if (guest && verifyPassword(password, guest.passwordHash)) {
        if (!wantSyncToken) {
          guest.loginCount = (guest.loginCount || 1) + 1;
          if (!guest.hostNoteDismissedAt) guest.hostNoteDismissedAt = new Date().toISOString();
        }
        guest.lastActiveAt = new Date().toISOString();
        saveUsers(users);
        const gRole = getGuestRole(guest);
        const token = createSessionToken({ role: gRole, id: guest.id, email: guest.email, exp: Date.now() + 30 * 86400 * 1000 });
        const syncToken = wantSyncToken
          ? createSessionToken({ role: gRole, id: guest.id, email: guest.email, purpose: "sync", exp: Date.now() + 180 * 86400 * 1000 })
          : undefined;
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Set-Cookie": makeSessionCookie(req, token),
        });
        res.end(JSON.stringify({ ok: true, user: summarizeUserSelf({ ...guest, role: gRole }), ...(syncToken ? { syncToken } : {}) }));
        return;
      }
      sendJson(res, 401, { error: "Incorrect email or password." });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/logout") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": makeSessionCookie(req, "", true),
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/request-invite") {
      const body = await readBody(req);
      if (String(body.website || "").trim()) {
        sendJson(res, 200, { ok: true, requested: true, message: "Invitation request received." });
        return;
      }
      const clientIp = String((req.headers["x-forwarded-for"] || "").split(",")[0] || req.socket?.remoteAddress || "unknown").trim();
      const nowMs = Date.now();
      const recentHits = (inviteRequestRateMap.get(clientIp) || []).filter((ts) => nowMs - ts < 15 * 60 * 1000);
      if (recentHits.length >= 8) {
        sendJson(res, 429, { error: "Too many invitation requests from this connection. Please wait a few minutes and try again." });
        return;
      }
      recentHits.push(nowMs);
      inviteRequestRateMap.set(clientIp, recentHits);

      const email = String(body.email || "").trim().toLowerCase();
      const name = String(body.name || "").trim().slice(0, 80);
      const note = String(body.note || "").trim().slice(0, 800);
      if (!name) {
        sendJson(res, 400, { error: "Please enter your name so the Host knows who is requesting access." });
        return;
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        sendJson(res, 400, { error: "Please enter a valid email address." });
        return;
      }
      const users = loadUsers();
      if (users.host && users.host.email && users.host.email.toLowerCase() === email) {
        sendJson(res, 200, {
          ok: true,
          alreadyActive: true,
          message: "This email already belongs to the Host account. Switch to Sign In above.",
        });
        return;
      }
      const existingGuest = users.guests.find((g) => g.email && g.email.toLowerCase() === email);
      if (existingGuest) {
        if (existingGuest.passwordHash) {
          sendJson(res, 200, {
            ok: true,
            alreadyActive: true,
            message: "Your account is already active! Switch to Sign In above to enter your workspace.",
          });
        } else {
          sendJson(res, 200, {
            ok: true,
            alreadyInvited: true,
            message: "Good news — your email is already invited! Switch to Create Account above to choose a password and sign in.",
          });
        }
        return;
      }

      const nowIso = new Date().toISOString();
      ensureDeletedUsersSync(users);
      delete users.deletedUsersSync.inviteRequests[email];
      if (!Array.isArray(users.inviteRequests)) users.inviteRequests = [];
      const existingReq = users.inviteRequests.find((r) => r && String(r.email || "").toLowerCase() === email);
      if (existingReq) {
        existingReq.name = name || existingReq.name;
        if (note) existingReq.note = note;
        existingReq.updatedAt = nowIso;
      } else {
        users.inviteRequests.unshift({
          id: crypto.randomUUID(),
          email,
          name,
          note,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        if (users.inviteRequests.length > 250) users.inviteRequests.length = 250;
      }
      saveUsers(users);

      // Instant email notification to the Host when Resend, Gmail OAuth, or SMTP is configured
      try {
        const hostEmail = resolveHostSignedInEmail(users);
        const hostCfg = getEmailSendConfigForUser({ role: "host", id: "host", email: hostEmail });
        const recipientEmail = (hostEmail && hostEmail !== "local@host" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hostEmail))
          ? hostEmail
          : (hostCfg && hostCfg.replyTo && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hostCfg.replyTo) ? hostCfg.replyTo : "");
        if (hostCfg && recipientEmail) {
          const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
          const siteOrigin = (process.env.PUBLIC_URL || `${proto}://${req.headers.host || `localhost:${PORT}`}`).replace(/\/+$/, "");
          const lines = [
            `${name} (${email}) submitted an invitation request on your Model Collab Studio Welcome Page.`,
            note ? `\nNote from ${name}:\n"${note}"` : "",
            `\nTo invite them as a Guest (or dismiss this request), open your Studio and click Host → Guests & Invites:\n${siteOrigin}`,
          ].filter(Boolean);
          sendDirectEmail(hostCfg, {
            senderName: "Model Collab Studio",
            toList: [recipientEmail],
            subject: `Model Collab Guest Request — ${name} (${email})`,
            text: lines.join("\n"),
          }).catch(() => {});
        }
      } catch {}

      sendJson(res, 200, {
        ok: true,
        requested: true,
        message: "Your request has been sent to the Host. Once approved, you'll receive an invitation email (or you can return here and set your password under Create Account).",
      });
      return;
    }

    const welcomeNarrMatch = url.pathname.match(/^\/api\/welcome-narration\/([0-7])$/);
    if (req.method === "GET" && welcomeNarrMatch) {
      const segIdx = Number(welcomeNarrMatch[1]);
      try {
        const asset = await ensureWelcomeNarrationAsset(segIdx);
        if (!asset || !asset.filePath || !fs.existsSync(asset.filePath)) {
          sendJson(res, 502, { error: "Studio AI narrator audio unavailable." });
          return;
        }
        if (url.searchParams.get("stream") === "1") {
          streamAudioFileWithRanges(req, res, asset.filePath, asset.mime);
          return;
        }
        sendJson(res, 200, {
          ok: true,
          idx: segIdx,
          voice: asset.voice || "marin",
          model: asset.model || "openai/gpt-audio",
          url: `/api/welcome-narration/${segIdx}?stream=1&v=${path.basename(asset.filePath)}`,
        });
      } catch (err) {
        sendJson(res, 502, { error: err instanceof Error ? err.message : "Could not generate welcome narration." });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/welcome-mozart-chamber") {
      try {
        const asset = await ensureWelcomeMozartChamberAsset();
        if (!asset || !asset.filePath || !fs.existsSync(asset.filePath)) {
          sendJson(res, 502, { error: "Mozart chamber recording unavailable." });
          return;
        }
        if (url.searchParams.get("meta") === "1") {
          sendJson(res, 200, {
            ok: true,
            url: "/api/welcome-mozart-chamber",
            work: "W. A. Mozart — Clarinet Quintet in A major, K. 581 (II. Larghetto)",
            performers: "Vlad Weverbergh (Stadler basset clarinet) & Terra Nova Collective",
          });
          return;
        }
        streamAudioFileWithRanges(req, res, asset.filePath, asset.mime);
      } catch (err) {
        sendJson(res, 502, { error: err instanceof Error ? err.message : "Could not stream Mozart chamber audio." });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/welcome-sample-essay") {
      try {
        const sampleObj = getWelcomeSampleEssayPayload();
        sendJson(res, 200, { ok: true, ...sampleObj });
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : "Could not load sample essay." });
      }
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/shared-pdf/")) {
      const parts = url.pathname.slice("/api/shared-pdf/".length).split("/").filter(Boolean);
      const record = readSharedPdfRecord(parts[0] || "");
      if (!record || !record.buffer) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("This shared PDF link has expired or was not found.");
        return;
      }
      const download = url.searchParams.get("download") === "1";
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${record.filename}"`,
        "Content-Length": record.buffer.length,
        "Cache-Control": "public, max-age=3600",
      });
      res.end(record.buffer);
      return;
    }

    const reqUser = getRequestUser(req);
    if (CLOUD_MODE && url.pathname.startsWith("/api/") && !reqUser) {
      sendJson(res, 401, { error: "Please sign in to continue.", authRequired: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/sync/merge") {
      const body = await readBody(req, 50 * 1024 * 1024);
      const incomingEmail = String(body.email || "").trim().toLowerCase();
      const reqEmail = String((reqUser && reqUser.email) || "").trim().toLowerCase();
      if (!incomingEmail || !reqEmail || incomingEmail !== reqEmail) {
        sendJson(res, 403, { error: "Email mismatch. Sync only consolidates accounts with the same email address." });
        return;
      }
      const currentStore = loadStore(reqUser);
      const incomingStore = body.store && typeof body.store === "object" ? body.store : {};
      const merged = mergeStores(currentStore, incomingStore);
      if (JSON.stringify(currentStore) !== JSON.stringify(merged)) {
        saveStore(merged, reqUser, { skipSyncTrigger: true });
      }
      const cloudUsers = loadUsers();
      const cloudActor = {
        role: reqUser && reqUser.role === "guest" ? "guest" : "host",
        id: reqUser?.id || "host",
        email: reqEmail,
        name: reqUser?.name || "",
        isLocalPeer: false,
      };
      if (body.invitesSync && typeof body.invitesSync === "object" && (!reqUser || reqUser.role === "host" || reqUser.role === "guest")) {
        const usersChanged = mergeInvitesSyncIntoUsers(cloudUsers, body.invitesSync, cloudActor);
        if (usersChanged) {
          saveUsers(cloudUsers, { skipSyncTrigger: true });
        }
      }
      const cloudSettings = loadSettings();
      let cloudSettingsDirty = false;
      if (body.modelsSync && typeof body.modelsSync === "object" && (!reqUser || reqUser.role === "host" || reqUser.role === "guest")) {
        const mRes = applyIncomingModelsSync(cloudSettings, cloudUsers, body.modelsSync, cloudActor);
        if (mRes.settingsChanged) cloudSettingsDirty = true;
        if (mRes.usersChanged) saveUsers(cloudUsers, { skipSyncTrigger: true });
      }
      let mergedResendSync = null;
      if (cloudActor.role === "host") {
        mergedResendSync = mergeResendSettingsSync(cloudSettings.resend, body.resendSync);
        if (mergedResendSync && JSON.stringify(cloudSettings.resend || null) !== JSON.stringify(mergedResendSync)) {
          cloudSettings.resend = mergedResendSync;
          cloudSettingsDirty = true;
        }
      }
      if (cloudSettingsDirty) {
        saveSettings(cloudSettings);
      }
      const mergedModelsSync = (!reqUser || reqUser.role === "host" || reqUser.role === "guest")
        ? buildModelsSyncPayload(cloudSettings, cloudUsers, cloudActor)
        : null;
      const mergedInvitesSync = (!reqUser || reqUser.role === "host" || reqUser.role === "guest")
        ? buildInvitesSyncPayload(cloudUsers, cloudActor)
        : null;
      sendJson(res, 200, {
        ok: true,
        email: reqEmail,
        syncedAt: new Date().toISOString(),
        store: merged,
        ...(mergedInvitesSync ? { invitesSync: mergedInvitesSync } : {}),
        ...(mergedModelsSync ? { modelsSync: mergedModelsSync } : {}),
        ...(mergedResendSync ? { resendSync: mergedResendSync } : {}),
      });
      return;
    }

    if (!CLOUD_MODE && req.method === "GET" && url.pathname === "/api/sync/status") {
      const settings = loadSettings();
      sendJson(res, 200, { ok: true, cloudSync: summarizeCloudSync(settings.cloudSync) });
      return;
    }

    if (!CLOUD_MODE && req.method === "POST" && url.pathname === "/api/sync/connect") {
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const rawCloudUrl = String(body.cloudUrl || DEFAULT_CLOUD_SYNC_URL).trim().replace(/\/+$/, "");
      if (!email || !password) {
        sendJson(res, 400, { error: "Email and password are required." });
        return;
      }
      if (!/^https?:\/\//i.test(rawCloudUrl)) {
        sendJson(res, 400, { error: "Cloud URL must start with https:// or http://" });
        return;
      }
      try {
        const loginResp = await postCloudJson(
          `${rawCloudUrl}/api/auth/login`,
          {},
          { email, password, includeSyncToken: true },
          { timeoutSeconds: 25, maxAttempts: 3 }
        );
        const loginData = await loginResp.json().catch(() => ({}));
        if (!loginResp.ok || !loginData.ok || !loginData.syncToken || !loginData.user || !loginData.user.email) {
          sendJson(res, loginResp.status === 401 || loginResp.status === 403 ? loginResp.status : 400, {
            error: loginData.error || "Could not sign in to Cloud Version. Check your email and password.",
          });
          return;
        }
        const settings = loadSettings();
        settings.cloudSync = sanitizeCloudSync({
          enabled: true,
          cloudUrl: rawCloudUrl,
          email: loginData.user.email,
          token: loginData.syncToken,
          userName: loginData.user.name || "",
          userRole: loginData.user.role || "",
          lastSyncAt: null,
          lastError: "",
        });
        saveSettings(settings);
        const syncResult = await runLocalCloudSync({ force: true, reason: "connect" });
        const store = loadStore(null);
        const syncedUsers = loadUsers();
        const postSyncSettings = loadSettings();
        sendJson(res, 200, {
          ok: true,
          syncOk: Boolean(syncResult && syncResult.ok),
          syncError: syncResult && !syncResult.ok ? syncResult.error : "",
          cloudSync: summarizeCloudSync(postSyncSettings.cloudSync),
          modelsState: buildLiveModelsSnapshot(reqUser, postSyncSettings),
          projects: store.projects,
          chats: summarizeChats(store.chats),
          archiveFolders: store.archiveFolders || [],
          guests: syncedUsers.guests.map(summarizeGuestForHost),
          inviteRequests: (syncedUsers.inviteRequests || []).map(summarizeInviteRequest),
          welcomeInvites: listWelcomeInvitesForUser(syncedUsers, reqUser),
        });
        return;
      } catch (err) {
        const detail = (err && (err.code || (err.cause && err.cause.code) || err.message)) || "network error";
        sendJson(res, 502, { error: `Could not reach Cloud Version: ${detail}` });
        return;
      }
    }

    if (!CLOUD_MODE && req.method === "POST" && url.pathname === "/api/sync/now") {
      const syncResult = await runLocalCloudSync({ force: true, reason: "manual" });
      const store = loadStore(null);
      const syncedUsers = loadUsers();
      const postSyncSettings = loadSettings();
      sendJson(res, syncResult.ok ? 200 : 502, {
        ok: Boolean(syncResult.ok),
        error: syncResult.ok ? "" : (syncResult.error || "Sync failed."),
        cloudSync: summarizeCloudSync(postSyncSettings.cloudSync),
        modelsState: buildLiveModelsSnapshot(reqUser, postSyncSettings),
        projects: store.projects,
        chats: summarizeChats(store.chats),
        archiveFolders: store.archiveFolders || [],
        guests: syncedUsers.guests.map(summarizeGuestForHost),
        inviteRequests: (syncedUsers.inviteRequests || []).map(summarizeInviteRequest),
        welcomeInvites: listWelcomeInvitesForUser(syncedUsers, reqUser),
      });
      return;
    }

    if (!CLOUD_MODE && req.method === "POST" && url.pathname === "/api/sync/disconnect") {
      const settings = loadSettings();
      const prev = sanitizeCloudSync(settings.cloudSync);
      settings.cloudSync = sanitizeCloudSync({
        enabled: false,
        cloudUrl: prev.cloudUrl || DEFAULT_CLOUD_SYNC_URL,
        email: prev.email || "",
        token: "",
        userName: "",
        userRole: "",
        lastSyncAt: prev.lastSyncAt,
        lastError: "",
      });
      saveSettings(settings);
      sendJson(res, 200, { ok: true, cloudSync: summarizeCloudSync(settings.cloudSync) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/guest/api") {
      if (!isGuestLike(reqUser)) {
        sendJson(res, 403, { error: "Guest account required." });
        return;
      }
      const body = await readBody(req);
      const users = loadUsers();
      const guest = users.guests.find((g) => g.id === reqUser.id);
      if (!guest) {
        sendJson(res, 404, { error: "Guest account not found." });
        return;
      }
      const sub = isSubGuest(guest);
      const donatedCredits = Math.max(0, Math.floor(Number(guest.donatedHostCredits || 0)));
      if (sub && body.apiMode === "host" && donatedCredits <= 0) {
        sendJson(res, 403, { error: "You currently have 0 donated Host credits. Add your own OpenRouter API key or ask your inviting Guest to donate credits." });
        return;
      }
      const keyVal = typeof body.apiKey === "string" ? body.apiKey : (typeof body.guestOpenrouterApiKey === "string" ? body.guestOpenrouterApiKey : null);
      if (keyVal !== null) {
        guest.guestOpenrouterApiKey = keyVal.trim();
        if (guest.guestOpenrouterApiKey && !guest.welcomeSeenAt) {
          guest.welcomeSeenAt = new Date().toISOString();
        }
        if (sub) {
          guest.hostApiDailyLimit = 0;
          if (guest.guestOpenrouterApiKey && !body.apiMode) {
            guest.apiMode = "guest";
          } else if (!guest.guestOpenrouterApiKey && donatedCredits > 0) {
            guest.apiMode = "host";
          }
        } else {
          if (guest.guestOpenrouterApiKey && !body.apiMode) {
            guest.apiMode = "guest";
          }
          if (!guest.guestOpenrouterApiKey && guest.apiMode === "guest") {
            guest.apiMode = "host";
          }
        }
      }
      if (body.apiMode === "host" || body.apiMode === "guest") {
        if (body.apiMode === "guest" && !guest.guestOpenrouterApiKey) {
          sendJson(res, 400, { error: "Please paste your OpenRouter API key before switching to Guest API." });
          return;
        }
        if (sub && body.apiMode === "host" && donatedCredits <= 0) {
          sendJson(res, 403, { error: "No donated Host credits remaining." });
          return;
        }
        guest.apiMode = body.apiMode;
      }
      if (sub) {
        guest.hostApiDailyLimit = 0;
        if (guest.apiMode === "host" && donatedCredits <= 0) guest.apiMode = "guest";
      }
      if (typeof body.grantHostWorkAccess === "boolean") {
        guest.grantHostWorkAccess = body.grantHostWorkAccess;
      }
      if (body.markWelcomeSeen === true) {
        guest.welcomeSeenAt = new Date().toISOString();
      }
      if (body.dismissHostNote === true) {
        guest.hostNoteDismissedAt = new Date().toISOString();
      }
      saveUsers(users);
      sendJson(res, 200, { ok: true, user: summarizeUserSelf({ ...guest, role: getGuestRole(guest) }) });
      return;
    }

    if (url.pathname === "/api/welcome-invites" || url.pathname.startsWith("/api/welcome-invites/")) {
      if (!reqUser || (reqUser.role !== "host" && reqUser.role !== "guest")) {
        sendJson(res, 403, { error: "Only the Host or a Guest can manage informational page invitations." });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/welcome-invites") {
        const users = loadUsers();
        sendJson(res, 200, { ok: true, welcomeInvites: listWelcomeInvitesForUser(users, reqUser) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/welcome-invites") {
        const body = await readBody(req);
        const users = loadUsers();
        const emails = body.emails !== undefined ? body.emails : (body.email || "");
        const recorded = recordWelcomeInvites(users, reqUser, {
          emails,
          name: body.name || "",
          note: body.note || "",
          via: body.via || "share",
        });
        if (recorded.length > 0) {
          saveUsers(users);
        }
        sendJson(res, 200, {
          ok: true,
          recorded,
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      const wiDelMatch = url.pathname.match(/^\/api\/welcome-invites\/([^/]+)$/);
      if (req.method === "DELETE" && wiDelMatch) {
        const wiId = decodeURIComponent(wiDelMatch[1]);
        const users = loadUsers();
        if (!Array.isArray(users.welcomeInvites)) users.welcomeInvites = [];
        const idx = users.welcomeInvites.findIndex((w) => w && w.id === wiId && doesWelcomeInviteBelongToUser(w, users, reqUser));
        if (idx < 0) {
          sendJson(res, 404, { error: "Informational invitation record not found." });
          return;
        }
        const [removed] = users.welcomeInvites.splice(idx, 1);
        const del = ensureDeletedUsersSync(users);
        del.welcomeInvites[getWelcomeInviteKey(removed)] = new Date().toISOString();
        saveUsers(users);
        sendJson(res, 200, {
          ok: true,
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (url.pathname === "/api/guest/subguests" || url.pathname.startsWith("/api/guest/subguests/")) {
      if (!reqUser || reqUser.role !== "guest") {
        sendJson(res, 403, { error: "Only Guests invited by the Host can invite Sub-Guests." });
        return;
      }
      const ownsSubGuest = (g) => g && g.role === "subguest" && (
        g.invitedByGuestId === reqUser.id ||
        (reqUser.email && normSyncEmail(g.invitedByEmail) === normSyncEmail(reqUser.email))
      );
      if (req.method === "GET" && url.pathname === "/api/guest/subguests") {
        const users = loadUsers();
        const list = users.guests.filter(ownsSubGuest).map(summarizeGuestForHost);
        sendJson(res, 200, {
          ok: true,
          subguests: list,
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/guest/subguests") {
        const body = await readBody(req);
        const email = String(body.email || "").trim().toLowerCase();
        const name = String(body.name || "").trim().slice(0, 80);
        const inviteMessage = String(body.inviteMessage || "").trim().slice(0, 1000);
        if (!email || !email.includes("@")) {
          sendJson(res, 400, { error: "Please enter a valid email address." });
          return;
        }
        const users = loadUsers();
        if (users.host && users.host.email.toLowerCase() === email) {
          sendJson(res, 400, { error: "That email already belongs to the Host." });
          return;
        }
        if (users.guests.some((g) => g.email.toLowerCase() === email)) {
          sendJson(res, 409, { error: "That email is already invited." });
          return;
        }
        const nowIso = new Date().toISOString();
        ensureDeletedUsersSync(users);
        delete users.deletedUsersSync.guests[email];
        const subguest = {
          id: "sub_" + crypto.randomBytes(6).toString("hex"),
          email,
          name: name || email.split("@")[0],
          role: "subguest",
          passwordHash: "",
          apiMode: "guest",
          guestOpenrouterApiKey: "",
          hostApiDailyLimit: 0,
          grantHostWorkAccess: false,
          inviteMessage,
          invitedByGuestId: reqUser.id,
          invitedByName: reqUser.name || reqUser.email,
          invitedByEmail: reqUser.email,
          usage: {
            hostApi: { totalPrompts: 0, totalModels: 0, totalElapsedMs: 0, daily: {} },
            guestApi: { totalPrompts: 0, totalModels: 0, totalElapsedMs: 0, daily: {} },
          },
          invitedAt: nowIso,
          updatedAt: nowIso,
          inviteEmailSentAt: null,
          lastActiveAt: null,
        };
        users.guests.unshift(subguest);
        saveUsers(users);
        const list = users.guests.filter(ownsSubGuest).map(summarizeGuestForHost);
        sendJson(res, 200, {
          ok: true,
          subguest: summarizeGuestForHost(subguest),
          subguests: list,
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      const donateMatch = url.pathname.match(/^\/api\/guest\/subguests\/([^/]+)\/donate$/);
      if (req.method === "POST" && donateMatch) {
        const subId = decodeURIComponent(donateMatch[1]);
        const body = await readBody(req);
        const amount = Math.floor(Number(body.amount));
        if (!Number.isFinite(amount) || amount < 1 || amount > 1000) {
          sendJson(res, 400, { error: "Enter a whole number of credits between 1 and 1,000." });
          return;
        }
        const users = loadUsers();
        const donor = users.guests.find((g) => g.id === reqUser.id && getGuestRole(g) === "guest");
        const subguest = users.guests.find((g) => g.id === subId && ownsSubGuest(g));
        if (!donor || !subguest) {
          sendJson(res, 404, { error: "Sub-Guest not found." });
          return;
        }
        const limit = Number.isFinite(Number(donor.hostApiDailyLimit)) ? Number(donor.hostApiDailyLimit) : DEFAULT_HOST_API_DAILY_LIMIT;
        if (limit === 0) {
          sendJson(res, 403, { error: "Your account does not have Host API credits enabled to donate." });
          return;
        }
        const stats = getGuestTodayStats(donor);
        const today = getTodayKey();
        if (limit > 0) {
          const available = Math.max(0, limit - stats.hostApiTodayPrompts - stats.hostCreditsDonatedToday);
          if (amount > available) {
            sendJson(res, 400, { error: available === 0 ? "You have 0 Host credits left today to donate." : `You only have ${available} Host credit${available === 1 ? "" : "s"} left today to donate.` });
            return;
          }
        }
        if (!donor.creditDonationsDaily || typeof donor.creditDonationsDaily !== "object") {
          donor.creditDonationsDaily = {};
        }
        const nowIso = new Date().toISOString();
        donor.creditDonationsDaily[today] = Math.max(0, Math.floor(Number(donor.creditDonationsDaily[today] || 0))) + amount;
        donor.totalCreditsDonated = Math.max(0, Math.floor(Number(donor.totalCreditsDonated || 0))) + amount;
        donor.updatedAt = nowIso;
        subguest.donatedHostCredits = Math.max(0, Math.floor(Number(subguest.donatedHostCredits || 0))) + amount;
        subguest.updatedAt = nowIso;
        if (!subguest.guestOpenrouterApiKey) {
          subguest.apiMode = "host";
        }
        saveUsers(users);
        const list = users.guests.filter(ownsSubGuest).map(summarizeGuestForHost);
        sendJson(res, 200, {
          ok: true,
          donated: amount,
          user: summarizeUserSelf({ ...donor, role: "guest" }),
          subguest: summarizeGuestForHost(subguest),
          subguests: list,
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      const subMatch = url.pathname.match(/^\/api\/guest\/subguests\/([^/]+)$/);
      if (req.method === "PATCH" && subMatch) {
        const subId = decodeURIComponent(subMatch[1]);
        const body = await readBody(req);
        const users = loadUsers();
        const subguest = users.guests.find((g) => g.id === subId && ownsSubGuest(g));
        if (!subguest) {
          sendJson(res, 404, { error: "Sub-Guest not found." });
          return;
        }
        const nowIso = new Date().toISOString();
        if (body.markInviteEmailSent === true) {
          subguest.inviteEmailSentAt = nowIso;
        }
        subguest.updatedAt = nowIso;
        saveUsers(users);
        const list = users.guests.filter(ownsSubGuest).map(summarizeGuestForHost);
        sendJson(res, 200, {
          ok: true,
          subguest: summarizeGuestForHost(subguest),
          subguests: list,
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      if (req.method === "DELETE" && subMatch) {
        const subId = decodeURIComponent(subMatch[1]);
        const users = loadUsers();
        const idx = users.guests.findIndex((g) => g.id === subId && ownsSubGuest(g));
        if (idx < 0) {
          sendJson(res, 404, { error: "Sub-Guest not found." });
          return;
        }
        const [removed] = users.guests.splice(idx, 1);
        const del = ensureDeletedUsersSync(users);
        if (removed && removed.email) del.guests[normSyncEmail(removed.email)] = new Date().toISOString();
        saveUsers(users);
        const list = users.guests.filter(ownsSubGuest).map(summarizeGuestForHost);
        sendJson(res, 200, {
          ok: true,
          subguests: list,
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (url.pathname.startsWith("/api/host/")) {
      if (!reqUser || reqUser.role !== "host") {
        sendJson(res, 403, { error: "Host access required." });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/host/openrouter-balance") {
        const apiKey = (loadSettings().openrouterApiKey || "").trim();
        if (!apiKey) {
          sendJson(res, 200, { ok: true, configured: false, account: null, key: null });
          return;
        }
        const headers = { Authorization: `Bearer ${apiKey}` };
        const fetchWithTimeout = async (endpoint) => {
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 8000);
          try {
            const r = await fetch(endpoint, { headers, signal: ac.signal });
            if (!r.ok) return null;
            const j = await r.json().catch(() => null);
            return (j && j.data) ? j.data : null;
          } catch {
            return null;
          } finally {
            clearTimeout(timer);
          }
        };
        const [creditsData, keyData] = await Promise.all([
          fetchWithTimeout("https://openrouter.ai/api/v1/credits"),
          fetchWithTimeout("https://openrouter.ai/api/v1/key"),
        ]);
        const account = creditsData && Number.isFinite(Number(creditsData.total_credits))
          ? {
              totalCredits: Number(creditsData.total_credits),
              totalUsage: Number.isFinite(Number(creditsData.total_usage)) ? Number(creditsData.total_usage) : 0,
              remaining: Number(creditsData.total_credits) - (Number.isFinite(Number(creditsData.total_usage)) ? Number(creditsData.total_usage) : 0),
            }
          : null;
        const keyInfo = keyData
          ? {
              label: typeof keyData.label === "string" ? keyData.label : "",
              limit: keyData.limit === null || keyData.limit === undefined ? null : (Number.isFinite(Number(keyData.limit)) ? Number(keyData.limit) : null),
              limitRemaining: keyData.limit_remaining === null || keyData.limit_remaining === undefined ? null : (Number.isFinite(Number(keyData.limit_remaining)) ? Number(keyData.limit_remaining) : null),
              limitReset: typeof keyData.limit_reset === "string" ? keyData.limit_reset : null,
              usage: Number.isFinite(Number(keyData.usage)) ? Number(keyData.usage) : 0,
              usageDaily: Number.isFinite(Number(keyData.usage_daily)) ? Number(keyData.usage_daily) : null,
              usageWeekly: Number.isFinite(Number(keyData.usage_weekly)) ? Number(keyData.usage_weekly) : null,
              usageMonthly: Number.isFinite(Number(keyData.usage_monthly)) ? Number(keyData.usage_monthly) : null,
              isFreeTier: Boolean(keyData.is_free_tier),
            }
          : null;
        sendJson(res, 200, {
          ok: true,
          configured: true,
          account,
          key: keyInfo,
          checkedAt: new Date().toISOString(),
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/host/model-updates") {
        const forceRefresh = url.searchParams.get("refresh") === "1";
        try {
          const data = await checkProviderModelUpdates(forceRefresh);
          sendJson(res, 200, data);
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            error: err instanceof Error ? err.message : "Could not check for newer models right now.",
            updates: [],
            unseenCount: 0,
            totalNewCount: 0,
          });
        }
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/host/model-updates/adopt") {
        const body = await readBody(req);
        const rawItems = Array.isArray(body.items) ? body.items : (body.provider && body.id ? [body] : []);
        if (!rawItems.length) {
          sendJson(res, 400, { error: "No models specified to add." });
          return;
        }
        const globalSetAsDefault = body?.setAsDefault === true;
        const settings = loadSettings();
        if (!settings.customSubmodels || typeof settings.customSubmodels !== "object") settings.customSubmodels = {};
        if (!settings.defaultSubmodels || typeof settings.defaultSubmodels !== "object") settings.defaultSubmodels = {};
        const dismissedSet = new Set(settings.dismissedModelUpdateIds || []);
        const adopted = [];
        const defaultChangedProviders = [];
        for (const item of rawItems) {
          const provider = String(item?.provider || "").trim();
          const id = String(item?.id || "").trim();
          if (!provider || !SUBMODELS[provider] || !id || !id.includes("/")) continue;
          if (isDisallowedModelIdOrLabel(id, item?.name || item?.shortLabel || "")) continue;
          const builtinEntry = Object.entries(SUBMODELS[provider]).find(
            ([, v]) => String(v?.openrouterId || "").toLowerCase() === id.toLowerCase()
          );
          let key;
          let label;
          if (builtinEntry) {
            key = builtinEntry[0];
            label = builtinEntry[1].label || key;
          } else {
            key = slugifyModelKey(id);
            label = cleanModelShortLabel(item?.name || item?.shortLabel || id, id);
            const nowAdoptIso = new Date().toISOString();
            if (!settings.customSubmodels[provider] || typeof settings.customSubmodels[provider] !== "object") {
              settings.customSubmodels[provider] = {};
            }
            settings.customSubmodels[provider][key] = {
              cliArg: id.split("/")[1] || id,
              openrouterId: id,
              label,
              addedAt: nowAdoptIso,
            };
            if (settings.removedSubmodelsAt && settings.removedSubmodelsAt[`${provider}:${key}`]) {
              delete settings.removedSubmodelsAt[`${provider}:${key}`];
            }
          }
          const makeDefault = item?.setAsDefault === true || globalSetAsDefault;
          if (makeDefault) {
            settings.defaultSubmodels[provider] = key;
            settings.defaultsUpdatedAt = new Date().toISOString();
            if (!defaultChangedProviders.includes(provider)) defaultChangedProviders.push(provider);
          }
          dismissedSet.add(id);
          adopted.push({ provider, key, id, label, setAsDefault: makeDefault });
        }
        settings.dismissedModelUpdateIds = Array.from(dismissedSet);
        saveSettings(settings);
        if (!CLOUD_MODE) scheduleLocalCloudSync("models", 1200);
        modelUpdatesCache = { checkedAt: 0, payload: null };
        sendJson(res, 200, {
          ok: true,
          adopted,
          defaultChangedProviders,
          submodels: getEffectiveSubmodels(settings),
          defaults: getEffectiveDefaults(settings),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/host/model-updates/set-default") {
        const body = await readBody(req);
        const provider = String(body?.provider || "").trim();
        const requestedKey = String(body?.key || "").trim();
        if (!provider || !SUBMODELS[provider]) {
          sendJson(res, 400, { error: "Invalid provider." });
          return;
        }
        const settings = loadSettings();
        if (!settings.defaultSubmodels || typeof settings.defaultSubmodels !== "object") settings.defaultSubmodels = {};
        const allSubs = getEffectiveSubmodels(settings);
        const builtInKey = DEFAULT_SUBMODELS[provider];
        if (!requestedKey || requestedKey === "__builtin__" || requestedKey === builtInKey) {
          delete settings.defaultSubmodels[provider];
        } else if (allSubs[provider] && allSubs[provider][requestedKey]) {
          settings.defaultSubmodels[provider] = requestedKey;
        } else {
          sendJson(res, 400, { error: "Submodel is not in this provider lineup yet." });
          return;
        }
        settings.defaultsUpdatedAt = new Date().toISOString();
        saveSettings(settings);
        if (!CLOUD_MODE) scheduleLocalCloudSync("models", 1200);
        modelUpdatesCache = { checkedAt: 0, payload: null };
        sendJson(res, 200, {
          ok: true,
          provider,
          defaultChangedProviders: [provider],
          submodels: getEffectiveSubmodels(settings),
          defaults: getEffectiveDefaults(settings),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/host/model-updates/remove") {
        const body = await readBody(req);
        const provider = String(body?.provider || "").trim();
        const key = String(body?.key || "").trim();
        const id = String(body?.id || "").trim();
        if (!provider || !SUBMODELS[provider] || !key) {
          sendJson(res, 400, { error: "Invalid provider or model key." });
          return;
        }
        const settings = loadSettings();
        const defaultChangedProviders = [];
        const nowRemIso = new Date().toISOString();
        if (settings.customSubmodels?.[provider] && settings.customSubmodels[provider][key]) {
          const removedOrId = settings.customSubmodels[provider][key]?.openrouterId || id;
          delete settings.customSubmodels[provider][key];
          if (Object.keys(settings.customSubmodels[provider]).length === 0) {
            delete settings.customSubmodels[provider];
          }
          if (!settings.removedSubmodelsAt || typeof settings.removedSubmodelsAt !== "object") {
            settings.removedSubmodelsAt = {};
          }
          settings.removedSubmodelsAt[`${provider}:${key}`] = nowRemIso;
          if (removedOrId) {
            // Return removed model to former potential status rather than blacklisting it
            const dismissedSet = new Set(settings.dismissedModelUpdateIds || []);
            dismissedSet.delete(removedOrId);
            settings.dismissedModelUpdateIds = Array.from(dismissedSet);
          }
        }
        if (settings.defaultSubmodels?.[provider] === key) {
          delete settings.defaultSubmodels[provider];
          settings.defaultsUpdatedAt = nowRemIso;
          defaultChangedProviders.push(provider);
        }
        saveSettings(settings);
        if (!CLOUD_MODE) scheduleLocalCloudSync("models", 1200);
        modelUpdatesCache = { checkedAt: 0, payload: null };
        sendJson(res, 200, {
          ok: true,
          provider,
          defaultChangedProviders,
          submodels: getEffectiveSubmodels(settings),
          defaults: getEffectiveDefaults(settings),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/host/model-updates/dismiss") {
        const body = await readBody(req);
        const ids = Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []);
        const settings = loadSettings();
        const dismissedSet = new Set(settings.dismissedModelUpdateIds || []);
        for (const id of ids) {
          if (typeof id === "string" && id.trim()) dismissedSet.add(id.trim());
        }
        settings.dismissedModelUpdateIds = Array.from(dismissedSet);
        saveSettings(settings);
        modelUpdatesCache = { checkedAt: 0, payload: null };
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/host/guests") {
        if (!CLOUD_MODE) triggerThrottledLocalCloudSync(5000);
        const users = loadUsers();
        sendJson(res, 200, {
          ok: true,
          cloudMode: CLOUD_MODE,
          defaultDailyLimit: DEFAULT_HOST_API_DAILY_LIMIT,
          guests: users.guests.map(summarizeGuestForHost),
          inviteRequests: (users.inviteRequests || []).map(summarizeInviteRequest),
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/host/guests") {
        const body = await readBody(req);
        const email = String(body.email || "").trim().toLowerCase();
        const name = String(body.name || "").trim().slice(0, 80);
        const inviteMessage = String(body.inviteMessage || "").trim().slice(0, 1000);
        const limitRaw = body.hostApiDailyLimit;
        const limit = Number.isFinite(Number(limitRaw)) ? Math.max(-1, Math.floor(Number(limitRaw))) : DEFAULT_HOST_API_DAILY_LIMIT;
        if (!email || !email.includes("@")) {
          sendJson(res, 400, { error: "Please enter a valid guest email address." });
          return;
        }
        const users = loadUsers();
        if (users.host && users.host.email.toLowerCase() === email) {
          sendJson(res, 400, { error: "That email belongs to the Host account." });
          return;
        }
        if (users.guests.some((g) => g.email.toLowerCase() === email)) {
          sendJson(res, 409, { error: "That email is already invited." });
          return;
        }
        const nowIso = new Date().toISOString();
        const del = ensureDeletedUsersSync(users);
        delete del.guests[email];
        if ((users.inviteRequests || []).some((r) => normSyncEmail(r?.email) === email)) {
          del.inviteRequests[email] = nowIso;
        }
        const guest = {
          id: crypto.randomUUID(),
          email,
          name: name || email.split("@")[0],
          role: "guest",
          passwordHash: "",
          apiMode: "host",
          guestOpenrouterApiKey: "",
          hostApiDailyLimit: limit,
          grantHostWorkAccess: false,
          inviteMessage,
          usage: {
            hostApi: { totalPrompts: 0, totalModels: 0, totalElapsedMs: 0, daily: {} },
            guestApi: { totalPrompts: 0, totalModels: 0, totalElapsedMs: 0, daily: {} },
          },
          invitedAt: nowIso,
          updatedAt: nowIso,
          inviteEmailSentAt: null,
          lastActiveAt: null,
        };
        users.guests.unshift(guest);
        users.inviteRequests = (users.inviteRequests || []).filter((r) => String(r?.email || "").toLowerCase() !== email);
        saveUsers(users);
        sendJson(res, 200, {
          ok: true,
          guest: summarizeGuestForHost(guest),
          guests: users.guests.map(summarizeGuestForHost),
          inviteRequests: (users.inviteRequests || []).map(summarizeInviteRequest),
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      const reqApproveMatch = url.pathname.match(/^\/api\/host\/invite-requests\/([^/]+)\/approve$/);
      if (req.method === "POST" && reqApproveMatch) {
        const reqId = decodeURIComponent(reqApproveMatch[1]);
        const body = await readBody(req);
        const users = loadUsers();
        const reqIdx = (users.inviteRequests || []).findIndex((r) => r && r.id === reqId);
        if (reqIdx < 0) {
          sendJson(res, 404, { error: "Invitation request not found." });
          return;
        }
        const reqItem = users.inviteRequests[reqIdx];
        const email = String(reqItem.email || "").trim().toLowerCase();
        const name = String(body.name || reqItem.name || email.split("@")[0]).trim().slice(0, 80);
        const inviteMessage = String(body.inviteMessage || "").trim().slice(0, 1000);
        const limitRaw = body.hostApiDailyLimit;
        const limit = Number.isFinite(Number(limitRaw)) ? Math.max(-1, Math.floor(Number(limitRaw))) : DEFAULT_HOST_API_DAILY_LIMIT;
        const nowIso = new Date().toISOString();
        const del = ensureDeletedUsersSync(users);
        delete del.guests[email];
        del.inviteRequests[email] = nowIso;

        let guest = users.guests.find((g) => String(g.email || "").toLowerCase() === email);
        if (!guest) {
          guest = {
            id: crypto.randomUUID(),
            email,
            name: name || email.split("@")[0],
            role: "guest",
            passwordHash: "",
            apiMode: "host",
            guestOpenrouterApiKey: "",
            hostApiDailyLimit: limit,
            grantHostWorkAccess: false,
            inviteMessage,
            usage: {
              hostApi: { totalPrompts: 0, totalModels: 0, totalElapsedMs: 0, daily: {} },
              guestApi: { totalPrompts: 0, totalModels: 0, totalElapsedMs: 0, daily: {} },
            },
            invitedAt: nowIso,
            updatedAt: nowIso,
            inviteEmailSentAt: null,
            lastActiveAt: null,
          };
          users.guests.unshift(guest);
        } else {
          guest.updatedAt = nowIso;
        }
        users.inviteRequests.splice(reqIdx, 1);

        let emailSent = false;
        let emailError = "";
        if (body.sendEmail !== false) {
          const cfg = getEmailSendConfigForUser(reqUser);
          if (cfg) {
            const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
            const siteUrl = (process.env.PUBLIC_URL || `${proto}://${req.headers.host || `localhost:${PORT}`}`).replace(/\/+$/, "");
            const inviter = String((reqUser && (reqUser.name || reqUser.email)) || "Your Host").trim();
            const msgLines = [
              `${inviter} has approved your invitation to Model Collab Studio.`,
              inviteMessage ? `\n${inviteMessage}` : "",
              "",
              `Open: ${siteUrl}`,
              `Activate your account under Create Account using: ${guest.email}`,
              `Add the "Model Collab" icon to your phone or desktop: ${siteUrl}/?shortcut=1`,
              "You can use the Host API allowance or your own OpenRouter API key.",
              "",
              "Want your own free Host version? Model Collab Studio is open source (MIT License) at https://github.com/TylerLikes76/Model-Collab-Studio.",
            ].filter((x) => x !== undefined);
            try {
              await sendDirectEmail(cfg, {
                senderName: inviter.replace(/[\r\n"]/g, ""),
                toList: [guest.email],
                subject: "Your Model Collab Studio Invitation",
                text: msgLines.join("\n"),
              });
              const sentIso = new Date().toISOString();
              guest.inviteEmailSentAt = sentIso;
              guest.updatedAt = sentIso;
              emailSent = true;
            } catch (err) {
              emailError = err instanceof Error ? err.message : "Could not send email.";
            }
          }
        }

        saveUsers(users);
        sendJson(res, 200, {
          ok: true,
          emailSent,
          emailError,
          guest: summarizeGuestForHost(guest),
          guests: users.guests.map(summarizeGuestForHost),
          inviteRequests: (users.inviteRequests || []).map(summarizeInviteRequest),
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      const reqDeleteMatch = url.pathname.match(/^\/api\/host\/invite-requests\/([^/]+)$/);
      if (req.method === "DELETE" && reqDeleteMatch) {
        const reqId = decodeURIComponent(reqDeleteMatch[1]);
        const users = loadUsers();
        const del = ensureDeletedUsersSync(users);
        const nowIso = new Date().toISOString();
        for (const r of users.inviteRequests || []) {
          if (r && r.id === reqId && normSyncEmail(r.email)) {
            del.inviteRequests[normSyncEmail(r.email)] = nowIso;
          }
        }
        users.inviteRequests = (users.inviteRequests || []).filter((r) => r && r.id !== reqId);
        saveUsers(users);
        sendJson(res, 200, {
          ok: true,
          guests: users.guests.map(summarizeGuestForHost),
          inviteRequests: (users.inviteRequests || []).map(summarizeInviteRequest),
          welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
        });
        return;
      }
      const workMatch = url.pathname.match(/^\/api\/host\/guests\/([^/]+)\/work$/);
      if (req.method === "GET" && workMatch) {
        const guestId = decodeURIComponent(workMatch[1]);
        const users = loadUsers();
        const guest = users.guests.find((g) => g.id === guestId);
        if (!guest) {
          sendJson(res, 404, { error: "Guest not found." });
          return;
        }
        if (!guest.grantHostWorkAccess) {
          sendJson(res, 403, { error: "This guest has not granted Host access to their work." });
          return;
        }
        const guestStore = loadStore({ role: "guest", id: guest.id });
        sendJson(res, 200, {
          ok: true,
          guest: summarizeGuestForHost(guest),
          projects: guestStore.projects,
          chats: guestStore.chats,
        });
        return;
      }
      const guestMatch = url.pathname.match(/^\/api\/host\/guests\/([^/]+)$/);
      if (guestMatch) {
        const guestId = decodeURIComponent(guestMatch[1]);
        const users = loadUsers();
        const idx = users.guests.findIndex((g) => g.id === guestId);
        if (idx < 0) {
          sendJson(res, 404, { error: "Guest not found." });
          return;
        }
        if (req.method === "PATCH") {
          const body = await readBody(req);
          const guest = users.guests[idx];
          if (typeof body.name === "string" && body.name.trim()) {
            guest.name = body.name.trim().slice(0, 80);
          }
          if (body.promoteToFullGuest === true && isSubGuest(guest)) {
            guest.role = "guest";
            guest.hostApiDailyLimit =
              "hostApiDailyLimit" in body && Number.isFinite(Number(body.hostApiDailyLimit))
                ? Math.max(-1, Math.floor(Number(body.hostApiDailyLimit)))
                : DEFAULT_HOST_API_DAILY_LIMIT;
            guest.apiMode = guest.guestOpenrouterApiKey ? "guest" : "host";
            delete guest.invitedByGuestId;
            delete guest.invitedByName;
            delete guest.invitedByEmail;
          } else if (isSubGuest(guest)) {
            guest.hostApiDailyLimit = 0;
            guest.apiMode = "guest";
          } else if ("hostApiDailyLimit" in body && Number.isFinite(Number(body.hostApiDailyLimit))) {
            guest.hostApiDailyLimit = Math.max(-1, Math.floor(Number(body.hostApiDailyLimit)));
          }
          if (typeof body.inviteMessage === "string") {
            guest.inviteMessage = body.inviteMessage.trim().slice(0, 1000);
          }
          if (body.resetPassword === true) {
            guest.passwordHash = "";
          }
          const nowIso = new Date().toISOString();
          if (body.markInviteEmailSent === true) {
            guest.inviteEmailSentAt = nowIso;
          }
          guest.updatedAt = nowIso;
          saveUsers(users);
          sendJson(res, 200, {
            ok: true,
            guest: summarizeGuestForHost(guest),
            guests: users.guests.map(summarizeGuestForHost),
            welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
          });
          return;
        }
        if (req.method === "DELETE") {
          const [removed] = users.guests.splice(idx, 1);
          const del = ensureDeletedUsersSync(users);
          if (removed && removed.email) del.guests[normSyncEmail(removed.email)] = new Date().toISOString();
          saveUsers(users);
          sendJson(res, 200, {
            ok: true,
            guests: users.guests.map(summarizeGuestForHost),
            welcomeInvites: listWelcomeInvitesForUser(users, reqUser),
          });
          return;
        }
      }
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      const settings = loadSettings();
      const isGuest = isGuestLike(reqUser);
      const isSub = isSubGuest(reqUser);
      const subHasDonated = isSub && Math.max(0, Math.floor(Number(reqUser.donatedHostCredits || 0))) > 0;
      const effectiveOR = isSub
        ? Boolean((reqUser.apiMode === "host" || !reqUser.guestOpenrouterApiKey) && subHasDonated ? settings.openrouterApiKey : reqUser.guestOpenrouterApiKey)
        : isGuest
          ? Boolean(reqUser.apiMode === "guest" ? reqUser.guestOpenrouterApiKey : settings.openrouterApiKey)
          : Boolean(settings.openrouterApiKey);
      let gemini, claude, codex;
      if (CLOUD_MODE || isGuest) {
        gemini = { available: effectiveOR, version: "OpenRouter" };
        claude = { available: effectiveOR, version: "OpenRouter" };
        codex = { available: effectiveOR, version: "OpenRouter" };
      } else {
        [gemini, claude, codex] = await Promise.all([
          checkCli("agy"),
          checkCli("claude"),
          checkCli("codex"),
        ]);
      }
      const hasOR = effectiveOR;
      const hasDS = (CLOUD_MODE || isGuest) ? hasOR : Boolean(settings.deepseekApiKey || hasOR);
      const hasGK = (CLOUD_MODE || isGuest) ? hasOR : Boolean(settings.grokApiKey || hasOR);
      const apiStatus = {
        openrouter: { available: hasOR },
        mistral: { available: hasOR, enabled: Boolean((isGuest ? hasOR : settings.mistralEnabled) && hasOR) },
        deepseek: { available: hasDS, enabled: Boolean((isGuest ? false : settings.deepseekEnabled) && hasDS), directKey: Boolean(!CLOUD_MODE && !isGuest && settings.deepseekApiKey) },
        grok: { available: hasGK, enabled: Boolean((isGuest ? false : settings.grokEnabled) && hasGK), directKey: Boolean(!CLOUD_MODE && !isGuest && settings.grokApiKey) },
        perplexity: { available: hasOR, enabled: Boolean((isGuest ? false : settings.perplexityEnabled) && hasOR) },
        kimi: { available: hasOR, enabled: Boolean((isGuest ? false : settings.kimiEnabled) && hasOR) },
        ergo: { available: hasOR, enabled: Boolean((isGuest ? false : settings.ergoEnabled) && hasOR) },
      };
      const store = loadStore(reqUser);
      const pendingInviteRequestsCount = (!isGuest && Array.isArray(loadUsers().inviteRequests))
        ? loadUsers().inviteRequests.length
        : 0;
      sendJson(res, 200, {
        version: APP_VERSION,
        cloudMode: CLOUD_MODE,
        user: summarizeUserSelf(reqUser),
        pendingInviteRequestsCount,
        openrouter: apiStatus.openrouter,
        clis: {
          gemini,
          claude,
          codex,
          mistral: apiStatus.mistral,
          deepseek: apiStatus.deepseek,
          grok: apiStatus.grok,
          perplexity: apiStatus.perplexity,
          kimi: apiStatus.kimi,
          ergo: apiStatus.ergo,
        },
        submodels: getEffectiveSubmodels(settings),
        defaults: getEffectiveDefaults(settings),
        secondaryModels: buildUserSecondaryPayload(reqUser, settings),
        files: listWorkspaceFiles(reqUser),
        projects: store.projects,
        chats: summarizeChats(store.chats),
        archiveFolders: store.archiveFolders || [],
        cloudSync: CLOUD_MODE ? null : summarizeCloudSync(settings.cloudSync),
        addresses: CLOUD_MODE ? [] : getNetworkAddresses(),
        port: PORT,
      });
      if (!CLOUD_MODE) triggerThrottledLocalCloudSync(5000);
      return;
    }

    if (url.pathname === "/api/user/secondary-models") {
      if (req.method === "GET") {
        const settings = loadSettings();
        sendJson(res, 200, { ok: true, secondaryModels: buildUserSecondaryPayload(reqUser, settings) });
        return;
      }
      if (req.method === "POST") {
        const body = await readBody(req);
        const settings = loadSettings();
        const cfg = getUserSecondaryConfig(reqUser, settings);
        const action = String(body.action || "").trim();
        const nowIso = new Date().toISOString();
        if (action === "set_model_tier") {
          const targetTier = String(body.tier || "secondary").trim().toLowerCase();
          if (!["secondary", "tertiary", "pool"].includes(targetTier)) {
            sendJson(res, 400, { error: "Invalid tier target." });
            return;
          }
          let key = String(body.key || "").trim();
          let nextCustom = [...cfg.custom];
          const nextHidden = new Set(cfg.hiddenBuiltin || []);
          const nextRemoved = { ...(cfg.removedCustomAt || {}) };
          const nextSavedCatalog = [...(cfg.savedCatalog || [])];
          let nextDisabled = new Set(cfg.disabledModels || []);
          const nextSelectedSubs = { ...(cfg.selectedSubmodels || {}) };

          if (!key && body.modelId) {
            const check = validateCustomSecondaryInput(body.modelId, body.label, body.note);
            if (!check.ok) {
              sendJson(res, 400, { error: check.error });
              return;
            }
            key = check.item.key;
            const exIdx = nextCustom.findIndex((c) => c.key === key || c.familyId === check.item.familyId);
            if (exIdx >= 0) {
              nextCustom[exIdx] = { ...nextCustom[exIdx], ...check.item, addedAt: nowIso };
            } else {
              if (nextCustom.length >= 500) {
                sendJson(res, 400, { error: "Model lineup limit reached. Move unused models to the Reserve Pool first." });
                return;
              }
              nextCustom.push({ ...check.item, addedAt: nowIso });
            }
            delete nextRemoved[check.item.modelId];
            delete nextRemoved[`family:${check.item.familyId}`];
            nextSavedCatalog.push({ modelId: check.item.modelId, label: check.item.label, note: check.item.note });
          }

          const isBuiltin = BUILTIN_SECONDARY_KEYS.includes(key);
          const customItem = nextCustom.find((c) => c.key === key);
          if (!isBuiltin && !customItem) {
            sendJson(res, 400, { error: "Model not found." });
            return;
          }

          let nextSecOrder = (cfg.secondaryOrder || []).filter((k) => k !== key);
          let nextTertOrder = (cfg.tertiaryOrder || []).filter((k) => k !== key);

          if (targetTier === "pool") {
            if (isBuiltin) {
              nextHidden.add(key);
            } else if (customItem) {
              nextCustom = nextCustom.filter((c) => c.key !== key);
              if (customItem.modelId) nextRemoved[customItem.modelId] = nowIso;
              if (customItem.familyId) nextRemoved[`family:${customItem.familyId}`] = nowIso;
              nextSavedCatalog.push({ modelId: customItem.modelId, label: customItem.label, note: customItem.note });
            }
            nextDisabled.delete(key);
          } else if (targetTier === "secondary") {
            if (isBuiltin) nextHidden.delete(key);
            nextSecOrder.push(key);
            nextDisabled.delete(key);
            if (isBuiltin && nextSelectedSubs[key] === "disabled") {
              delete nextSelectedSubs[key];
            }
          } else if (targetTier === "tertiary") {
            if (isBuiltin) nextHidden.delete(key);
            nextTertOrder.push(key);
            nextDisabled.delete(key);
            if (isBuiltin && nextSelectedSubs[key] === "disabled") {
              delete nextSelectedSubs[key];
            }
          }

          saveUserSecondaryConfig(reqUser, {
            ...cfg,
            secondaryOrder: nextSecOrder,
            tertiaryOrder: nextTertOrder,
            hiddenBuiltin: Array.from(nextHidden),
            custom: nextCustom,
            savedCatalog: nextSavedCatalog,
            removedCustomAt: nextRemoved,
            disabledModels: Array.from(nextDisabled),
            selectedSubmodels: nextSelectedSubs,
            prefsUpdatedAt: nowIso,
          });
          sendJson(res, 200, { ok: true, secondaryModels: buildUserSecondaryPayload(reqUser, loadSettings()) });
          return;
        }
        if (action === "toggle_builtin") {
          const key = String(body.key || "").trim();
          if (!BUILTIN_SECONDARY_KEYS.includes(key)) {
            sendJson(res, 400, { error: "Unknown built-in secondary model." });
            return;
          }
          const hide = Boolean(body.hidden);
          const set = new Set(cfg.hiddenBuiltin);
          let nextSecOrder = (cfg.secondaryOrder || []).filter((k) => k !== key);
          let nextTertOrder = (cfg.tertiaryOrder || []).filter((k) => k !== key);
          const nextDisabled = new Set(cfg.disabledModels || []);
          const nextSelectedSubs = { ...(cfg.selectedSubmodels || {}) };
          if (hide) {
            set.add(key);
            nextDisabled.delete(key);
          } else {
            set.delete(key);
            const targetTier = String(body.tier || "secondary").toLowerCase() === "tertiary" ? "tertiary" : "secondary";
            if (targetTier === "tertiary") {
              nextTertOrder.push(key);
            } else {
              nextSecOrder.push(key);
            }
            nextDisabled.delete(key);
            if (nextSelectedSubs[key] === "disabled") delete nextSelectedSubs[key];
          }
          saveUserSecondaryConfig(reqUser, {
            ...cfg,
            secondaryOrder: nextSecOrder,
            tertiaryOrder: nextTertOrder,
            hiddenBuiltin: Array.from(set),
            disabledModels: Array.from(nextDisabled),
            selectedSubmodels: nextSelectedSubs,
            prefsUpdatedAt: nowIso,
          });
          sendJson(res, 200, { ok: true, secondaryModels: buildUserSecondaryPayload(reqUser, loadSettings()) });
          return;
        }
        if (action === "add_custom") {
          const check = validateCustomSecondaryInput(body.modelId, body.label, body.note);
          if (!check.ok) {
            sendJson(res, 400, { error: check.error });
            return;
          }
          const targetTier = String(body.tier || "secondary").toLowerCase() === "tertiary" ? "tertiary" : "secondary";
          const existingIdx = cfg.custom.findIndex((c) => c.key === check.item.key || c.familyId === check.item.familyId);
          if (existingIdx < 0 && cfg.custom.length >= 500) {
            sendJson(res, 400, { error: "Model lineup limit reached. Move unused models to the Reserve Pool first." });
            return;
          }
          const nextCustom = [...cfg.custom];
          if (existingIdx >= 0) {
            nextCustom[existingIdx] = { ...nextCustom[existingIdx], ...check.item, addedAt: nowIso };
          } else {
            nextCustom.push({ ...check.item, addedAt: nowIso });
          }
          const nextSecOrder = (cfg.secondaryOrder || []).filter((k) => k !== check.item.key);
          const nextTertOrder = (cfg.tertiaryOrder || []).filter((k) => k !== check.item.key);
          const nextDisabled = new Set(cfg.disabledModels || []);
          nextDisabled.delete(check.item.key);
          if (targetTier === "tertiary") {
            nextTertOrder.push(check.item.key);
          } else {
            nextSecOrder.push(check.item.key);
          }
          const nextRemoved = { ...(cfg.removedCustomAt || {}) };
          delete nextRemoved[check.item.modelId];
          delete nextRemoved[`family:${check.item.familyId}`];
          const nextSavedCatalog = [...(cfg.savedCatalog || []), { modelId: check.item.modelId, label: check.item.label, note: check.item.note }];
          saveUserSecondaryConfig(reqUser, {
            ...cfg,
            secondaryOrder: nextSecOrder,
            tertiaryOrder: nextTertOrder,
            custom: nextCustom,
            savedCatalog: nextSavedCatalog,
            removedCustomAt: nextRemoved,
            disabledModels: Array.from(nextDisabled),
            prefsUpdatedAt: nowIso,
          });
          sendJson(res, 200, { ok: true, secondaryModels: buildUserSecondaryPayload(reqUser, loadSettings()) });
          return;
        }
        if (action === "set_custom_variant") {
          const key = String(body.key || "").trim();
          const idx = cfg.custom.findIndex((c) => c.key === key);
          if (idx < 0) {
            sendJson(res, 404, { error: "Model not found in your active lineup." });
            return;
          }
          const check = validateCustomSecondaryInput(body.modelId, "", cfg.custom[idx].note || "");
          if (!check.ok) {
            sendJson(res, 400, { error: check.error });
            return;
          }
          const nextCustom = [...cfg.custom];
          nextCustom[idx] = {
            ...nextCustom[idx],
            variantLabel: check.item.variantLabel,
            label: check.item.label,
            modelId: check.item.modelId,
            addedAt: nowIso,
          };
          const nextDisabled = (cfg.disabledModels || []).filter((k) => k !== key);
          const nextSavedCatalog = [...(cfg.savedCatalog || []), { modelId: check.item.modelId, label: check.item.label, note: nextCustom[idx].note || "" }];
          saveUserSecondaryConfig(reqUser, {
            ...cfg,
            custom: nextCustom,
            savedCatalog: nextSavedCatalog,
            disabledModels: nextDisabled,
            prefsUpdatedAt: nowIso,
          });
          sendJson(res, 200, { ok: true, secondaryModels: buildUserSecondaryPayload(reqUser, loadSettings()) });
          return;
        }
        if (action === "remove_custom") {
          const key = String(body.key || "").trim();
          const removedItem = cfg.custom.find((c) => c.key === key);
          const nextRemoved = { ...(cfg.removedCustomAt || {}) };
          const nextSavedCatalog = [...(cfg.savedCatalog || [])];
          if (removedItem && removedItem.modelId) {
            nextRemoved[removedItem.modelId] = nowIso;
            if (removedItem.familyId) nextRemoved[`family:${removedItem.familyId}`] = nowIso;
            nextSavedCatalog.push({ modelId: removedItem.modelId, label: removedItem.label, note: removedItem.note });
          }
          saveUserSecondaryConfig(reqUser, {
            ...cfg,
            secondaryOrder: (cfg.secondaryOrder || []).filter((k) => k !== key),
            tertiaryOrder: (cfg.tertiaryOrder || []).filter((k) => k !== key),
            custom: cfg.custom.filter((c) => c.key !== key),
            savedCatalog: nextSavedCatalog,
            removedCustomAt: nextRemoved,
            disabledModels: (cfg.disabledModels || []).filter((k) => k !== key),
            prefsUpdatedAt: nowIso,
          });
          sendJson(res, 200, { ok: true, secondaryModels: buildUserSecondaryPayload(reqUser, loadSettings()) });
          return;
        }
        if (action === "set_disabled_models") {
          const nextDisabled = [];
          const seen = new Set();
          for (const rawK of (Array.isArray(body.disabledModels) ? body.disabledModels : [])) {
            if (typeof rawK !== "string") continue;
            const k = rawK.trim();
            if (!k || seen.has(k)) continue;
            if (BUILTIN_MODEL_KEYS.has(k) || /^custom_[a-z0-9_]{1,52}$/.test(k)) {
              seen.add(k);
              nextDisabled.push(k);
            }
          }
          const nextSelectedSubs = { ...(cfg.selectedSubmodels || {}) };
          if (body.selectedSubmodels && typeof body.selectedSubmodels === "object") {
            for (const [pKey, subVal] of Object.entries(body.selectedSubmodels)) {
              if (BUILTIN_MODEL_KEYS.has(pKey) && typeof subVal === "string" && subVal.trim()) {
                nextSelectedSubs[pKey] = subVal.trim().slice(0, 80);
              }
            }
          }
          saveUserSecondaryConfig(reqUser, {
            ...cfg,
            disabledModels: nextDisabled,
            selectedSubmodels: nextSelectedSubs,
            prefsUpdatedAt: nowIso,
          });
          sendJson(res, 200, { ok: true, secondaryModels: buildUserSecondaryPayload(reqUser, loadSettings()) });
          return;
        }
        if (action === "reset") {
          const seededKeys = new Set(DEFAULT_SEEDED_CUSTOM_FAMILIES.map((s) => s.key));
          const nextRemoved = { ...(cfg.removedCustomAt || {}) };
          const nextSavedCatalog = [...(cfg.savedCatalog || []), ...(cfg.custom || [])];
          for (const item of (cfg.custom || [])) {
            if (item && item.modelId && !seededKeys.has(item.key)) {
              nextRemoved[item.modelId] = nowIso;
              if (item.familyId) nextRemoved[`family:${item.familyId}`] = nowIso;
            }
          }
          for (const s of DEFAULT_SEEDED_CUSTOM_FAMILIES) {
            delete nextRemoved[s.modelId];
            delete nextRemoved[`family:${s.familyId}`];
          }
          const preservedPrimaryDisabled = (cfg.disabledModels || []).filter((k) => PRIMARY_MODEL_KEYS.has(k));
          const resetSelectedSubs = {};
          for (const [pKey, subVal] of Object.entries(cfg.selectedSubmodels || {})) {
            if (PRIMARY_MODEL_KEYS.has(pKey) && typeof subVal === "string" && subVal.trim()) {
              resetSelectedSubs[pKey] = subVal.trim();
            }
          }
          saveUserSecondaryConfig(reqUser, {
            tierSchemaVersion: TIER_SCHEMA_VERSION,
            secondaryOrder: [...DEFAULT_SECONDARY_ORDER],
            tertiaryOrder: [...DEFAULT_TERTIARY_ORDER],
            hiddenBuiltin: ["ergo"],
            custom: DEFAULT_SEEDED_CUSTOM_FAMILIES.map((s) => ({ ...s, addedAt: nowIso })),
            savedCatalog: nextSavedCatalog,
            removedCustomAt: nextRemoved,
            disabledModels: preservedPrimaryDisabled,
            selectedSubmodels: resetSelectedSubs,
            prefsUpdatedAt: nowIso,
          });
          sendJson(res, 200, { ok: true, secondaryModels: buildUserSecondaryPayload(reqUser, loadSettings()) });
          return;
        }
        sendJson(res, 400, { error: "Unknown secondary model action." });
        return;
      }
    }

    if (req.method === "POST" && url.pathname.startsWith("/api/settings/")) {
      if (reqUser && reqUser.role !== "host") {
        sendJson(res, 403, { error: "Only the Host can change server API keys." });
        return;
      }
      const provider = url.pathname.slice("/api/settings/".length);
      const body = await readBody(req);
      const settings = loadSettings();
      const nowSetIso = new Date().toISOString();

      if (provider === "openrouter") {
        if (typeof body.apiKey === "string") {
          const hadKey = Boolean(settings.openrouterApiKey);
          settings.openrouterApiKey = body.apiKey.trim();
          settings.openrouterUpdatedAt = nowSetIso;
          if (settings.openrouterApiKey && !hadKey) {
            settings.mistralEnabled = true;
            settings.providerFlagsUpdatedAt = nowSetIso;
          }
          if (!settings.openrouterApiKey) {
            settings.mistralEnabled = false;
            settings.perplexityEnabled = false;
            settings.kimiEnabled = false;
            settings.ergoEnabled = false;
            if (CLOUD_MODE || !settings.deepseekApiKey) settings.deepseekEnabled = false;
            if (CLOUD_MODE || !settings.grokApiKey) settings.grokEnabled = false;
            settings.providerFlagsUpdatedAt = nowSetIso;
          }
        }
      } else if (provider === "deepseek") {
        if (!CLOUD_MODE && typeof body.apiKey === "string") {
          settings.deepseekApiKey = body.apiKey.trim();
          if (settings.deepseekApiKey && !("enabled" in body)) settings.deepseekEnabled = true;
          if (!settings.deepseekApiKey && !settings.openrouterApiKey) settings.deepseekEnabled = false;
          settings.providerFlagsUpdatedAt = nowSetIso;
        }
        if (typeof body.enabled === "boolean") {
          settings.deepseekEnabled = body.enabled && Boolean((!CLOUD_MODE && settings.deepseekApiKey) || settings.openrouterApiKey);
          settings.providerFlagsUpdatedAt = nowSetIso;
        }
      } else if (provider === "grok") {
        if (!CLOUD_MODE && typeof body.apiKey === "string") {
          settings.grokApiKey = body.apiKey.trim();
          if (settings.grokApiKey && !("enabled" in body)) settings.grokEnabled = true;
          if (!settings.grokApiKey && !settings.openrouterApiKey) settings.grokEnabled = false;
          settings.providerFlagsUpdatedAt = nowSetIso;
        }
        if (typeof body.enabled === "boolean") {
          settings.grokEnabled = body.enabled && Boolean((!CLOUD_MODE && settings.grokApiKey) || settings.openrouterApiKey);
          settings.providerFlagsUpdatedAt = nowSetIso;
        }
      } else if (provider === "mistral" || provider === "perplexity" || provider === "kimi" || provider === "ergo") {
        if (typeof body.enabled === "boolean") {
          settings[`${provider}Enabled`] = body.enabled && Boolean(settings.openrouterApiKey);
          settings.providerFlagsUpdatedAt = nowSetIso;
        }
      } else {
        sendJson(res, 404, { error: "Unknown provider" });
        return;
      }

      saveSettings(settings);
      if (!CLOUD_MODE) scheduleLocalCloudSync("models", 1200);
      const hasOR = Boolean(settings.openrouterApiKey);
      const hasDS = CLOUD_MODE ? hasOR : Boolean(settings.deepseekApiKey || hasOR);
      const hasGK = CLOUD_MODE ? hasOR : Boolean(settings.grokApiKey || hasOR);
      sendJson(res, 200, {
        ok: true,
        openrouter: { available: hasOR },
        mistral: { available: hasOR, enabled: Boolean(settings.mistralEnabled && hasOR) },
        deepseek: { available: hasDS, enabled: Boolean(settings.deepseekEnabled && hasDS), directKey: Boolean(!CLOUD_MODE && settings.deepseekApiKey) },
        grok: { available: hasGK, enabled: Boolean(settings.grokEnabled && hasGK), directKey: Boolean(!CLOUD_MODE && settings.grokApiKey) },
        perplexity: { available: hasOR, enabled: Boolean(settings.perplexityEnabled && hasOR) },
        kimi: { available: hasOR, enabled: Boolean(settings.kimiEnabled && hasOR) },
        ergo: { available: hasOR, enabled: Boolean(settings.ergoEnabled && hasOR) },
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/projects") {
      const body = await readBody(req);
      const name = String(body.name || "").trim();
      if (!name) {
        sendJson(res, 400, { error: "Project name is required." });
        return;
      }
      const store = loadStore(reqUser);
      const project = {
        id: crypto.randomUUID(),
        name: name.slice(0, 80),
        createdAt: new Date().toISOString(),
      };
      store.projects.unshift(project);
      saveStore(store, reqUser);
      sendJson(res, 200, {
        ok: true,
        project,
        projects: store.projects,
        chats: summarizeChats(store.chats),
      });
      return;
    }

    if (req.method === "PATCH" && url.pathname.startsWith("/api/projects/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/projects/".length));
      const body = await readBody(req);
      const store = loadStore(reqUser);
      const project = store.projects.find((p) => p.id === id);
      if (!project) {
        sendJson(res, 404, { error: "Project not found" });
        return;
      }
      if (typeof body.archived === "boolean") {
        project.archived = body.archived;
      }
      if (typeof body.name === "string" && body.name.trim()) {
        project.name = body.name.trim().slice(0, 80);
      }
      if ("archiveFolderId" in body) {
        const fid = body.archiveFolderId ? String(body.archiveFolderId) : null;
        project.archiveFolderId = fid && (store.archiveFolders || []).some((f) => f.id === fid) ? fid : null;
      }
      if (typeof body.archivePinned === "boolean") {
        project.archivePinned = body.archivePinned;
      }
      saveStore(store, reqUser);
      sendJson(res, 200, {
        ok: true,
        project,
        projects: store.projects,
        chats: summarizeChats(store.chats),
        archiveFolders: store.archiveFolders || [],
      });
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/projects/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/projects/".length));
      const store = loadStore(reqUser);
      const nowIso = new Date().toISOString();
      store.projects = store.projects.filter((p) => p.id !== id);
      store.chats = store.chats.map((c) => (c.projectId === id ? { ...c, projectId: null, metaUpdatedAt: nowIso } : c));
      if (!store.deletedIds) store.deletedIds = { chats: {}, projects: {}, archiveFolders: {} };
      store.deletedIds.projects[id] = nowIso;
      saveStore(store, reqUser);
      sendJson(res, 200, {
        ok: true,
        projects: store.projects,
        chats: summarizeChats(store.chats),
        archiveFolders: store.archiveFolders || [],
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/archive-folders") {
      const body = await readBody(req);
      const name = String(body.name || "").trim().slice(0, 60);
      if (!name) {
        sendJson(res, 400, { error: "Folder name is required" });
        return;
      }
      const store = loadStore(reqUser);
      if (!Array.isArray(store.archiveFolders)) store.archiveFolders = [];
      const folder = {
        id: `af_${crypto.randomBytes(6).toString("hex")}`,
        name,
        createdAt: new Date().toISOString(),
      };
      store.archiveFolders.push(folder);
      saveStore(store, reqUser);
      sendJson(res, 200, {
        ok: true,
        folder,
        archiveFolders: store.archiveFolders,
      });
      return;
    }

    if (req.method === "PATCH" && url.pathname.startsWith("/api/archive-folders/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/archive-folders/".length));
      const body = await readBody(req);
      const store = loadStore(reqUser);
      if (!Array.isArray(store.archiveFolders)) store.archiveFolders = [];
      const folder = store.archiveFolders.find((f) => f.id === id);
      if (!folder) {
        sendJson(res, 404, { error: "Folder not found" });
        return;
      }
      const name = String(body.name || "").trim().slice(0, 60);
      if (!name) {
        sendJson(res, 400, { error: "Folder name is required" });
        return;
      }
      folder.name = name;
      folder.updatedAt = new Date().toISOString();
      saveStore(store, reqUser);
      sendJson(res, 200, {
        ok: true,
        folder,
        archiveFolders: store.archiveFolders,
      });
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/archive-folders/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/archive-folders/".length));
      const store = loadStore(reqUser);
      const nowIso = new Date().toISOString();
      store.archiveFolders = (store.archiveFolders || []).filter((f) => f.id !== id);
      store.projects = store.projects.map((p) => (p.archiveFolderId === id ? { ...p, archiveFolderId: null, updatedAt: nowIso } : p));
      store.chats = store.chats.map((c) => (c.archiveFolderId === id ? { ...c, archiveFolderId: null, metaUpdatedAt: nowIso } : c));
      if (!store.deletedIds) store.deletedIds = { chats: {}, projects: {}, archiveFolders: {} };
      store.deletedIds.archiveFolders[id] = nowIso;
      saveStore(store, reqUser);
      sendJson(res, 200, {
        ok: true,
        archiveFolders: store.archiveFolders,
        projects: store.projects,
        chats: summarizeChats(store.chats),
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/chats") {
      if (!CLOUD_MODE) triggerThrottledLocalCloudSync(5000);
      const store = loadStore(reqUser);
      const usersSnapshot = (!reqUser || reqUser.role === "host" || reqUser.role === "guest") ? loadUsers() : null;
      const invitePayload = !usersSnapshot
        ? {}
        : (!reqUser || reqUser.role === "host")
          ? {
              guests: usersSnapshot.guests.map(summarizeGuestForHost),
              inviteRequests: (usersSnapshot.inviteRequests || []).map(summarizeInviteRequest),
              welcomeInvites: listWelcomeInvitesForUser(usersSnapshot, reqUser),
            }
          : {
              subguests: usersSnapshot.guests
                .filter((g) => g && g.role === "subguest" && (g.invitedByGuestId === reqUser.id || (reqUser.email && normSyncEmail(g.invitedByEmail) === normSyncEmail(reqUser.email))))
                .map(summarizeGuestForHost),
              welcomeInvites: listWelcomeInvitesForUser(usersSnapshot, reqUser),
            };
      const freshSettingsForChats = loadSettings();
      sendJson(res, 200, {
        projects: store.projects,
        chats: summarizeChats(store.chats),
        archiveFolders: store.archiveFolders || [],
        modelsState: buildLiveModelsSnapshot(reqUser, freshSettingsForChats),
        ...invitePayload,
      });
      return;
    }

    const mediaUpdateMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/messages\/(\d+)\/media$/);
    if (req.method === "PATCH" && mediaUpdateMatch) {
      const id = decodeURIComponent(mediaUpdateMatch[1]);
      const msgIdx = Number(mediaUpdateMatch[2]);
      const body = await readBody(req);
      const store = loadStore(reqUser);
      const chat = store.chats.find((c) => c.id === id);
      if (!chat || !chat.messages[msgIdx]) {
        sendJson(res, 404, { error: "Message not found" });
        return;
      }
      const msg = chat.messages[msgIdx];
      if (body.action === "hide") {
        msg.mediaHidden = Boolean(body.hidden);
      } else if (body.action === "delete" && msg.media) {
        const kind = String(body.kind || "");
        const targetUrl = String(body.url || "").trim();
        const targetNorm = normalizeMediaKey(targetUrl);
        const removedKeys = new Set();
        if (targetUrl) removedKeys.add(targetUrl);
        if (targetNorm) removedKeys.add(targetNorm);
        if (["images", "videos", "audio", "files"].includes(kind) && Array.isArray(msg.media[kind])) {
          msg.media[kind] = msg.media[kind].filter((it) => {
            const keys = collectMediaItemKeys(it);
            const isMatch = mediaItemUrl(it) === targetUrl || (targetNorm && keys.includes(targetNorm));
            if (isMatch) {
              for (const k of keys) removedKeys.add(k);
              return false;
            }
            return true;
          });
        }
        if (removedKeys.size > 0) {
          if (!Array.isArray(msg.mediaSeenUrls)) msg.mediaSeenUrls = [];
          if (!Array.isArray(store.blockedMediaUrls)) store.blockedMediaUrls = [];
          for (const k of removedKeys) {
            if (!msg.mediaSeenUrls.includes(k)) msg.mediaSeenUrls.push(k);
            if (!store.blockedMediaUrls.includes(k)) store.blockedMediaUrls.push(k);
          }
        }
      }
      chat.updatedAt = new Date().toISOString();
      saveStore(store, reqUser);
      sendJson(res, 200, { ok: true, media: msg.media || null, mediaHidden: Boolean(msg.mediaHidden) });
      return;
    }

    const mediaMoreMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/messages\/(\d+)\/media\/more$/);
    if (req.method === "POST" && mediaMoreMatch) {
      const id = decodeURIComponent(mediaMoreMatch[1]);
      const msgIdx = Number(mediaMoreMatch[2]);
      const body = await readBody(req).catch(() => ({}));
      const preferredKind = String(body?.preferredKind || "");
      const store = loadStore(reqUser);
      const chat = store.chats.find((c) => c.id === id);
      if (!chat || !chat.messages[msgIdx]) {
        sendJson(res, 404, { error: "Message not found" });
        return;
      }
      const msg = chat.messages[msgIdx];
      if (!msg.media) {
        msg.media = { query: "", images: [], videos: [], audio: [], files: [] };
      }
      const currentCount =
        (msg.media.images?.length || 0) +
        (msg.media.videos?.length || 0) +
        (msg.media.audio?.length || 0) +
        (msg.media.files?.length || 0);
      const openSlots = Math.max(0, 3 - currentCount);
      if (openSlots === 0) {
        sendJson(res, 200, {
          ok: true,
          slotsFull: true,
          media: msg.media,
          mediaHidden: false,
          addedCount: 0,
          message: "All 3 media slots are full.",
        });
        return;
      }
      let promptText = String(msg.media?.query || "").trim();
      for (let i = msgIdx - 1; i >= 0; i--) {
        if (chat.messages[i]?.role === "user" && chat.messages[i]?.text) {
          promptText = String(chat.messages[i].text).trim();
          break;
        }
      }
      if (!promptText) promptText = String(chat.title || "creative inspiration");
      const runAuthCtx = resolveAuthRunContext(reqUser);
      if (!runAuthCtx.ok) {
        sendJson(res, runAuthCtx.status || 403, { error: runAuthCtx.error || "Not authorized to generate media." });
        return;
      }
      const mediaOrKey = String(runAuthCtx.openrouterApiKeyOverride || loadSettings().openrouterApiKey || process.env.OPENROUTER_API_KEY || "").trim();
      const nextRound = Math.max(1, Number(msg.mediaGenRound || 1)) + 1;
      const combinedSeenUrls = [
        ...(Array.isArray(msg.mediaSeenUrls) ? msg.mediaSeenUrls : []),
        ...(Array.isArray(store.blockedMediaUrls) ? store.blockedMediaUrls : []),
      ];
      const answerTextForMore = [msg.essayTitle, msg.essaySubtitle, msg.text].filter(Boolean).join("\n\n");
      const more = await generateMoreMediaForPrompt(promptText, mediaOrKey, msg.media, {
        openSlots,
        roundOffset: nextRound,
        preferredKind,
        seenUrls: combinedSeenUrls,
        answerText: answerTextForMore,
      });
      if (!msg.media.query) msg.media.query = promptText.slice(0, 140);
      msg.media.images = [...(msg.media.images || []), ...(more.images || [])];
      msg.media.videos = [...(msg.media.videos || []), ...(more.videos || [])];
      msg.media.audio = [...(msg.media.audio || []), ...(more.audio || [])];
      if (!Array.isArray(msg.mediaSeenUrls)) msg.mediaSeenUrls = [];
      for (const it of [...(more.images || []), ...(more.videos || []), ...(more.audio || [])]) {
        for (const mk of collectMediaItemKeys(it)) {
          if (!msg.mediaSeenUrls.includes(mk)) msg.mediaSeenUrls.push(mk);
        }
      }
      msg.mediaGenRound = nextRound;
      msg.mediaHidden = false;
      chat.updatedAt = new Date().toISOString();
      saveStore(store, reqUser);
      const addedCount = (more.images?.length || 0) + (more.videos?.length || 0) + (more.audio?.length || 0);
      sendJson(res, 200, { ok: true, media: msg.media, mediaHidden: false, addedCount });
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/chats/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/chats/".length));
      const store = loadStore(reqUser);
      const chat = store.chats.find((c) => c.id === id);
      if (!chat) {
        sendJson(res, 404, { error: "Chat not found" });
        return;
      }
      if (chat.pendingRun && chat.pendingRun.status === "running" && !activeRunningChats.has(chat.id)) {
        chat.pendingRun.status = "interrupted";
        if (!chat.pendingRun.pauseReason) {
          chat.pendingRun.pauseReason = "Response was interrupted before completing.";
        }
        saveStore(store, reqUser);
      }
      const meta = activeRunMeta.get(chat.id) || null;
      const runHealth = {
        isActiveOnServer: activeRunningChats.has(chat.id),
        startedAt: meta ? meta.startedAt : ((chat.pendingRun && chat.pendingRun.startedAt) || null),
        lastActivityAt: meta ? meta.lastActivityAt : null,
        elapsedMs: meta ? Math.max(0, Date.now() - meta.startedAt) : ((chat.pendingRun && chat.pendingRun.startedAt) ? Math.max(0, Date.now() - chat.pendingRun.startedAt) : 0),
        idleMs: meta ? Math.max(0, Date.now() - meta.lastActivityAt) : 0,
        stage: meta ? meta.stage : ((chat.pendingRun && chat.pendingRun.taskSnapshot && chat.pendingRun.taskSnapshot.step) || ""),
        completedPeers: meta ? meta.completedPeers : Object.keys((chat.pendingRun && chat.pendingRun.completedPeers) || {}).length,
        totalPeers: meta ? meta.totalPeers : ((chat.pendingRun && chat.pendingRun.taskSnapshot && Array.isArray(chat.pendingRun.taskSnapshot.models)) ? chat.pendingRun.taskSnapshot.models.length : 0),
        taskSnapshot: (meta && meta.taskSnapshot) || (chat.pendingRun && chat.pendingRun.taskSnapshot) || null,
        serverNow: Date.now(),
      };
      sendJson(res, 200, { chat, runHealth });
      return;
    }

    if (req.method === "PATCH" && url.pathname.startsWith("/api/chats/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/chats/".length));
      const body = await readBody(req);
      const store = loadStore(reqUser);
      const chat = store.chats.find((c) => c.id === id);
      if (!chat) {
        sendJson(res, 404, { error: "Chat not found" });
        return;
      }
      const nowIso = new Date().toISOString();
      const descendantSubchats = collectDescendantChats(store.chats, chat.id);
      if ("projectId" in body) {
        const pid = body.projectId ? String(body.projectId) : null;
        chat.projectId = pid && store.projects.some((p) => p.id === pid) ? pid : null;
        for (const sub of descendantSubchats) {
          sub.projectId = chat.projectId;
          sub.metaUpdatedAt = nowIso;
        }
      }
      if (typeof body.title === "string" && body.title.trim()) {
        chat.title = body.title.trim().slice(0, 80);
      }
      if (typeof body.archived === "boolean") {
        chat.archived = body.archived;
        if (body.archived) {
          delete chat.unarchivedIndependently;
          for (const sub of descendantSubchats) {
            sub.archived = true;
            delete sub.unarchivedIndependently;
            if (!("archiveFolderId" in body)) {
              sub.archiveFolderId = chat.archiveFolderId || null;
            }
            sub.metaUpdatedAt = nowIso;
          }
        } else {
          if (findArchivedAncestorChat(store.chats, chat)) {
            chat.unarchivedIndependently = true;
          } else {
            delete chat.unarchivedIndependently;
          }
          for (const sub of descendantSubchats) {
            sub.archived = false;
            delete sub.unarchivedIndependently;
            sub.metaUpdatedAt = nowIso;
          }
        }
      }
      if ("archiveFolderId" in body) {
        const fid = body.archiveFolderId ? String(body.archiveFolderId) : null;
        chat.archiveFolderId = fid && (store.archiveFolders || []).some((f) => f.id === fid) ? fid : null;
        for (const sub of descendantSubchats) {
          if (sub.archived) {
            sub.archiveFolderId = chat.archiveFolderId;
            sub.metaUpdatedAt = nowIso;
          }
        }
      }
      const touchedNonPinField =
        ("projectId" in body) ||
        (typeof body.title === "string" && body.title.trim()) ||
        (typeof body.archived === "boolean") ||
        ("archiveFolderId" in body);
      if (typeof body.archivePinned === "boolean") {
        chat.archivePinned = body.archivePinned;
      }
      chat.metaUpdatedAt = nowIso;
      if (touchedNonPinField) {
        chat.updatedAt = nowIso;
      }
      saveStore(store, reqUser);
      sendJson(res, 200, {
        ok: true,
        chat,
        projects: store.projects,
        chats: summarizeChats(store.chats),
        archiveFolders: store.archiveFolders || [],
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/game-state") {
      const body = await readBody(req);
      const chatId = String(body.chatId || "").trim();
      const messageId = String(body.messageId || "").trim();
      const userState = (body.userState && typeof body.userState === "object") ? body.userState : null;
      if (!chatId || !messageId || !userState) {
        sendJson(res, 400, { error: "Missing chatId, messageId, or userState." });
        return;
      }
      const store = loadStore(reqUser);
      const chat = store.chats.find((c) => c.id === chatId);
      if (!chat || !Array.isArray(chat.messages)) {
        sendJson(res, 404, { error: "Chat not found." });
        return;
      }
      const msg = chat.messages.find((m) => m && m.id === messageId && m.gameData);
      if (!msg) {
        sendJson(res, 404, { error: "Game message not found." });
        return;
      }
      msg.gameData.userState = userState;
      const nowIso = new Date().toISOString();
      msg.updatedAt = nowIso;
      chat.updatedAt = nowIso;
      saveStore(store, reqUser);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/chats/")) {
      const id = decodeURIComponent(url.pathname.slice("/api/chats/".length));
      const store = loadStore(reqUser);
      store.chats = store.chats.filter((c) => c.id !== id);
      if (!store.deletedIds) store.deletedIds = { chats: {}, projects: {}, archiveFolders: {} };
      store.deletedIds.chats[id] = new Date().toISOString();
      saveStore(store, reqUser);
      sendJson(res, 200, {
        ok: true,
        projects: store.projects,
        chats: summarizeChats(store.chats),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/upload") {
      const body = await readBody(req);
      const rawName = String(body.filename || "uploaded.txt");
      const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._ -]/g, "_");
      const base64 = String(body.contentBase64 || "");
      const buf = Buffer.from(base64, "base64");
      if (buf.length > 10 * 1024 * 1024) {
        sendJson(res, 413, { error: "File is too large (max 10 MB per file)." });
        return;
      }
      const { dir, relPrefix } = getUploadsDirForUser(reqUser);
      const dest = path.join(dir, safeName);
      fs.writeFileSync(dest, buf);
      pruneOldUploads(dir, 40 * 1024 * 1024, 25);
      if (CLOUD_MODE) pruneOldUploads(UPLOADS_DIR, 250 * 1024 * 1024, 60);
      const info = inspectSingleAttachment(buf, safeName, dest);
      sendJson(res, 200, {
        ok: true,
        file: `${relPrefix}/${safeName}`,
        files: listWorkspaceFiles(reqUser),
        extractedInfo: {
          kind: info.kind,
          words: info.words || 0,
          truncated: Boolean(info.truncated),
          note: info.note || "",
        },
      });
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/uploads/")) {
      const rawName = decodeURIComponent(url.pathname.slice("/api/uploads/".length));
      const safeName = path.basename(rawName);
      const { dir } = getUploadsDirForUser(reqUser);
      const target = path.resolve(dir, safeName);
      if (target.startsWith(dir) && fs.existsSync(target)) {
        try { fs.unlinkSync(target); } catch {}
      }
      sendJson(res, 200, { ok: true, files: listWorkspaceFiles(reqUser) });
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/generated/")) {
      const rawName = decodeURIComponent(url.pathname.slice("/api/generated/".length)).replace(/^\/+/, "");
      const safeName = path.basename(rawName);
      if (!safeName || safeName !== rawName || !/^[a-zA-Z0-9._-]+$/.test(safeName)) {
        res.writeHead(400);
        res.end("Invalid asset name");
        return;
      }
      const fullPath = path.join(GENERATED_DIR, safeName);
      if (!fs.existsSync(fullPath)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(safeName).toLowerCase();
      const mime =
        ext === ".mp4" ? "video/mp4" :
        ext === ".webm" ? "video/webm" :
        ext === ".mp3" ? "audio/mpeg" :
        ext === ".wav" ? "audio/wav" :
        ext === ".ogg" ? "audio/ogg" :
        ext === ".m4a" ? "audio/mp4" :
        ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" :
        ext === ".webp" ? "image/webp" : "image/png";
      const stat = fs.statSync(fullPath);
      const isDownload = url.searchParams.get("download") === "1";
      const customName = String(url.searchParams.get("name") || safeName).replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 80) || safeName;
      const baseHeaders = {
        "Content-Type": mime,
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=86400",
      };
      if (isDownload) {
        const dlName = customName.endsWith(ext) ? customName : `${customName}${ext}`;
        baseHeaders["Content-Disposition"] = `attachment; filename="${dlName}"`;
      }
      const range = req.headers.range;
      if (range && !isDownload) {
        const m = String(range).match(/bytes=(\d*)-(\d*)/);
        if (m) {
          const start = m[1] ? Number(m[1]) : 0;
          const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
          if (start <= end && start < stat.size) {
            res.writeHead(206, {
              ...baseHeaders,
              "Content-Range": `bytes ${start}-${end}/${stat.size}`,
              "Content-Length": end - start + 1,
            });
            fs.createReadStream(fullPath, { start, end }).pipe(res);
            return;
          }
        }
      }
      res.writeHead(200, { ...baseHeaders, "Content-Length": stat.size });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/download-media") {
      const targetUrl = String(url.searchParams.get("url") || "").trim();
      const rawName = String(url.searchParams.get("name") || "media").replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 72) || "media";
      if (targetUrl.startsWith("/api/generated/")) {
        const safeName = path.basename(targetUrl.slice("/api/generated/".length));
        const fullPath = path.join(GENERATED_DIR, safeName);
        if (!fs.existsSync(fullPath)) { res.writeHead(404); res.end("Not found"); return; }
        const ext = path.extname(safeName).toLowerCase() || ".bin";
        const dlName = rawName.toLowerCase().endsWith(ext) ? rawName : `${rawName}${ext}`;
        const mime = ext === ".mp4" ? "video/mp4" : ext === ".webm" ? "video/webm" : ext === ".mp3" ? "audio/mpeg" : ext === ".wav" ? "audio/wav" : ext === ".ogg" ? "audio/ogg" : ext === ".m4a" ? "audio/mp4" : ext === ".jpg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
        res.writeHead(200, { "Content-Type": mime, "Content-Disposition": `attachment; filename="${dlName}"` });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }
      let parsed = null;
      try { parsed = new URL(targetUrl); } catch {}
      if (!parsed || parsed.protocol !== "https:" || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|::1)/i.test(parsed.hostname)) {
        res.writeHead(400);
        res.end("Invalid media URL");
        return;
      }
      const upstream = await fetch(targetUrl, {
        headers: { "User-Agent": "ModelCollabStudio/4.2" },
        signal: AbortSignal.timeout(30000),
      }).catch(() => null);
      if (!upstream || !upstream.ok) {
        res.writeHead(502);
        res.end("Could not fetch media");
        return;
      }
      const ct = (upstream.headers.get("content-type") || "application/octet-stream").split(";")[0].trim();
      const ext =
        ct.includes("mp4") ? ".mp4" :
        ct.includes("webm") ? ".webm" :
        ct.includes("ogg") ? ".ogv" :
        ct.includes("jpeg") || ct.includes("jpg") ? ".jpg" :
        ct.includes("webp") ? ".webp" :
        ct.includes("gif") ? ".gif" :
        ct.includes("png") ? ".png" : (path.extname(parsed.pathname) || ".bin");
      const dlName = rawName.toLowerCase().endsWith(ext) ? rawName : `${rawName}${ext}`;
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(200, {
        "Content-Type": ct,
        "Content-Length": buf.length,
        "Content-Disposition": `attachment; filename="${dlName}"`,
      });
      res.end(buf);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/tts") {
      const body = await readBody(req);
      const rawText = String(body.text || "").trim();
      if (!rawText) {
        sendJson(res, 400, { error: "No text provided to narrate." });
        return;
      }
      const allowedVoices = ["alloy", "ash", "ballad", "cedar", "coral", "echo", "fable", "marin", "onyx", "nova", "sage", "shimmer", "verse"];
      const reqVoice = String(body.voice || "marin").toLowerCase().trim();
      const voice = allowedVoices.includes(reqVoice) ? reqVoice : "marin";
      const runAuthCtx = resolveAuthRunContext(reqUser);
      if (!runAuthCtx.ok) {
        sendJson(res, runAuthCtx.status || 403, { error: runAuthCtx.error || "Not authorized for AI Voice narration." });
        return;
      }
      const apiKey = String(runAuthCtx.openrouterApiKeyOverride || loadSettings().openrouterApiKey || process.env.OPENROUTER_API_KEY || "").trim();
      if (!apiKey) {
        sendJson(res, 400, { error: "Add an OpenRouter API key to use AI Voice narration, or switch to Device voice." });
        return;
      }
      const cleanPassage = rawText.slice(0, 3600);
      const hash = crypto.createHash("sha256").update(`tts_v2|${voice}|${cleanPassage}`).digest("hex").slice(0, 24);
      const mp3Name = `tts_${hash}.mp3`;
      const wavName = `tts_${hash}.wav`;
      const mp3Path = path.join(GENERATED_DIR, mp3Name);
      const wavPath = path.join(GENERATED_DIR, wavName);
      if (fs.existsSync(mp3Path)) {
        sendJson(res, 200, { ok: true, url: `/api/generated/${mp3Name}`, cached: true, voice, format: "mp3" });
        return;
      }
      if (fs.existsSync(wavPath)) {
        sendJson(res, 200, { ok: true, url: `/api/generated/${wavName}`, cached: true, voice, format: "wav" });
        return;
      }
      const headers = openrouterHeaders(apiKey);
      let lastErr = "AI Voice model did not return audio.";

      // Tier 1: OpenRouter dedicated Text-to-Speech endpoint (POST /api/v1/audio/speech -> raw MP3 bytes)
      for (const ttsModel of ["openai/gpt-4o-mini-tts", "openai/tts-1"]) {
        try {
          const ttsResp = await fetch(`${OR_API_BASE}/audio/speech`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              model: ttsModel,
              input: cleanPassage,
              voice,
              response_format: "mp3",
            }),
            signal: AbortSignal.timeout(90000),
          });
          if (!ttsResp.ok) {
            const errTxt = await ttsResp.text().catch(() => "");
            lastErr = `${ttsModel} HTTP ${ttsResp.status}${errTxt ? ": " + errTxt.slice(0, 140) : ""}`;
            continue;
          }
          const ct = String(ttsResp.headers.get("content-type") || "").toLowerCase();
          if (ct.includes("application/json")) {
            const jd = await ttsResp.json().catch(() => null);
            if (jd?.url && typeof jd.url === "string") {
              const dl = await fetch(jd.url, { signal: AbortSignal.timeout(45000) });
              if (dl.ok) {
                const audioBuf = Buffer.from(await dl.arrayBuffer());
                if (audioBuf.length > 500) {
                  if (!fs.existsSync(GENERATED_DIR)) fs.mkdirSync(GENERATED_DIR, { recursive: true });
                  fs.writeFileSync(mp3Path, audioBuf);
                  sendJson(res, 200, { ok: true, url: `/api/generated/${mp3Name}`, cached: false, voice, model: ttsModel, format: "mp3" });
                  return;
                }
              }
            }
            if (jd?.audio && typeof jd.audio === "string" && jd.audio.length > 200) {
              const audioBuf = Buffer.from(jd.audio, "base64");
              if (!fs.existsSync(GENERATED_DIR)) fs.mkdirSync(GENERATED_DIR, { recursive: true });
              fs.writeFileSync(mp3Path, audioBuf);
              sendJson(res, 200, { ok: true, url: `/api/generated/${mp3Name}`, cached: false, voice, model: ttsModel, format: "mp3" });
              return;
            }
            lastErr = jd?.error?.message || jd?.error || `${ttsModel} returned unexpected JSON`;
            continue;
          }
          const audioBuf = Buffer.from(await ttsResp.arrayBuffer());
          if (audioBuf.length > 500) {
            if (!fs.existsSync(GENERATED_DIR)) fs.mkdirSync(GENERATED_DIR, { recursive: true });
            fs.writeFileSync(mp3Path, audioBuf);
            sendJson(res, 200, { ok: true, url: `/api/generated/${mp3Name}`, cached: false, voice, model: ttsModel, format: "mp3" });
            return;
          }
        } catch (e) {
          lastErr = e instanceof Error ? e.message : String(e);
        }
      }

      // Tier 2: OpenRouter Chat Completions audio output (requires stream: true + format: "pcm16", wrapped as 24kHz WAV)
      const pcm16ToWav = (pcmBuf, sampleRate = 24000, channels = 1, bitsPerSample = 16) => {
        const byteRate = (sampleRate * channels * bitsPerSample) / 8;
        const blockAlign = (channels * bitsPerSample) / 8;
        const header = Buffer.alloc(44);
        header.write("RIFF", 0);
        header.writeUInt32LE(36 + pcmBuf.length, 4);
        header.write("WAVE", 8);
        header.write("fmt ", 12);
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(1, 20);
        header.writeUInt16LE(channels, 22);
        header.writeUInt32LE(sampleRate, 24);
        header.writeUInt32LE(byteRate, 28);
        header.writeUInt16LE(blockAlign, 32);
        header.writeUInt16LE(bitsPerSample, 34);
        header.write("data", 36);
        header.writeUInt32LE(pcmBuf.length, 40);
        return Buffer.concat([header, pcmBuf]);
      };

      const lineup = await getLineupAudioModels(apiKey).catch(() => []);
      const candidateIds = [];
      for (const fb of ["openai/gpt-audio", "openai/gpt-4o-audio-preview", "openai/gpt-audio-mini"]) {
        if (!candidateIds.includes(fb)) candidateIds.push(fb);
      }
      for (const m of lineup) {
        if (m && m.id && !candidateIds.includes(m.id)) candidateIds.push(m.id);
      }
      for (const modelId of candidateIds.slice(0, 3)) {
        try {
          const resp = await fetch(`${OR_API_BASE}/chat/completions`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              model: modelId,
              stream: true,
              modalities: ["text", "audio"],
              audio: { voice, format: "pcm16" },
              messages: [
                {
                  role: "system",
                  content: "You are a warm, articulate audiobook narrator. Read the user text aloud verbatim with natural pacing and clear phrasing. Do not add any introduction, commentary, summary, or closing remarks—read only the provided text.",
                },
                { role: "user", content: cleanPassage },
              ],
            }),
            signal: AbortSignal.timeout(120000),
          });
          if (!resp.ok) {
            const errTxt = await resp.text().catch(() => "");
            lastErr = `${modelId} HTTP ${resp.status}${errTxt ? ": " + errTxt.slice(0, 140) : ""}`;
            continue;
          }
          const sseText = await resp.text();
          const pcmParts = [];
          for (const rawLine of sseText.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const obj = JSON.parse(payload);
              const b64 = obj?.choices?.[0]?.delta?.audio?.data || obj?.choices?.[0]?.message?.audio?.data || "";
              if (b64 && typeof b64 === "string") {
                pcmParts.push(Buffer.from(b64, "base64"));
              }
            } catch {}
          }
          const pcmBuf = pcmParts.length ? Buffer.concat(pcmParts) : Buffer.alloc(0);
          if (pcmBuf.length > 1000) {
            const wavBuf = pcm16ToWav(pcmBuf, 24000, 1, 16);
            if (!fs.existsSync(GENERATED_DIR)) fs.mkdirSync(GENERATED_DIR, { recursive: true });
            fs.writeFileSync(wavPath, wavBuf);
            sendJson(res, 200, {
              ok: true,
              url: `/api/generated/${wavName}`,
              cached: false,
              voice,
              model: modelId,
              format: "wav",
            });
            return;
          }
          lastErr = `${modelId} returned no audio stream chunks.`;
        } catch (e) {
          lastErr = e instanceof Error ? e.message : String(e);
        }
      }
      sendJson(res, 502, { error: lastErr });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/media-search") {
      const q = String(url.searchParams.get("q") || "").trim();
      const type = String(url.searchParams.get("type") || "all").toLowerCase();
      if (!q) {
        sendJson(res, 200, { query: "", images: [], videos: [], audio: [], files: [] });
        return;
      }
      const wantImages = type === "all" || type === "both" || type === "images";
      const wantVideos = type === "all" || type === "both" || type === "videos";
      const wantAudio = type === "all" || type === "audio";
      const wantFiles = type === "all" || type === "files";
      const [images, videos, audio, files] = await Promise.all([
        wantImages ? fetchWebImages(q, 6).catch(() => []) : Promise.resolve([]),
        wantVideos ? fetchWebVideos(q, 4).catch(() => []) : Promise.resolve([]),
        wantAudio ? fetchWebAudio(q, 4).catch(() => []) : Promise.resolve([]),
        wantFiles ? fetchWebFiles(q, 4).catch(() => []) : Promise.resolve([]),
      ]);
      sendJson(res, 200, { query: q, images, videos, audio, files });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/streamline-route") {
      const authCtx = resolveAuthRunContext(reqUser);
      if (!authCtx.ok) {
        sendJson(res, authCtx.status || 403, { error: authCtx.error, code: authCtx.code || "" });
        return;
      }
      const body = await readBody(req);
      const prompt = String(body.prompt || "").trim();
      if (!prompt) {
        sendJson(res, 400, { error: "Please enter a prompt first." });
        return;
      }
      const disabledSet = resolveEffectiveDisabledSet(reqUser, loadSettings(), body);
      authCtx.disabledModels = disabledSet;
      const rawRouterKey = String(body.routerKey || "gemini").trim();
      const rawCandidates = Array.isArray(body.candidates) ? body.candidates : [];
      const candidates = rawCandidates
        .filter((c) => c && typeof c.key === "string" && c.key.trim() && !disabledSet.has(c.key.trim()))
        .map((c) => ({ key: c.key.trim(), label: String(c.label || c.key).trim() }));
      if (!candidates.length) {
        for (const fallbackCand of [
          { key: "gemini", label: "Gemini" },
          { key: "codex", label: "ChatGPT" },
          { key: "claude", label: "Claude" },
        ]) {
          if (!disabledSet.has(fallbackCand.key)) candidates.push(fallbackCand);
        }
      }
      if (!candidates.length) {
        sendJson(res, 400, { error: "All models are currently turned off in the bottom-left model menu. Turn on at least one model first." });
        return;
      }
      const routerKey = (!disabledSet.has(rawRouterKey) && candidates.some((c) => c.key === rawRouterKey))
        ? rawRouterKey
        : candidates[0].key;
      const customSecondaries = (Array.isArray(body.customSecondaries) ? body.customSecondaries : []).filter((c) => c && c.key && !disabledSet.has(c.key));
      const customSecObj = customSecondaries.find((c) => c && c.key === routerKey) || null;
      const submodels = body.submodels && typeof body.submodels === "object" ? body.submodels : {};
      const subKey = (submodels[routerKey] && submodels[routerKey] !== "disabled") ? resolveSubmodel(routerKey, submodels[routerKey]).key : undefined;
      const routerEntry = candidates.find((c) => c.key === routerKey);
      const routerLabel = routerEntry ? routerEntry.label : (customSecObj?.label || routerKey);
      const userSecCfgForRoute = getUserSecondaryConfig(reqUser);
      const routeSecSet = new Set(userSecCfgForRoute.secondaryOrder || DEFAULT_SECONDARY_ORDER);
      const routeTertSet = new Set(userSecCfgForRoute.tertiaryOrder || DEFAULT_TERTIARY_ORDER);
      const describeRouteTier = (mKey) => {
        if (PRIMARY_MODEL_KEYS.has(mKey)) return "Tier I · Primary Model (flagship anchor)";
        if (routeTertSet.has(mKey) && !routeSecSet.has(mKey)) return "Tier III · Tertiary Specialist (high scrutiny — pick ONLY if prompt specifically demands its niche strength)";
        return "Tier II · Secondary Specialist (favored domain specialist with presumptive relevance advantage)";
      };
      const listLines = candidates.map((c) => `- key: "${c.key}" (${c.label}) [${describeRouteTier(c.key)}]`).join("\n");
      const routingPrompt = `You are an editorial and cost-conscious AI model router applying a strict three-tier hierarchy:\n- Tier I (Primary Models) are the flagship generalist anchors.\n- Tier II (Secondary Specialists) carry a favored specialist advantage whenever their domain lens fits the prompt.\n- Tier III (Tertiary Specialists) are subject to heightened scrutiny: select a Tier III model over Tier I and Tier II ONLY when the prompt specifically demands a niche capability, live-discourse angle, or architectural strength where that Tier III model holds a decisive edge.\n\nYour ONLY job is to pick the single best-suited model from the available list below to answer the user's prompt. Do NOT answer the user's prompt itself.\n\nAvailable models:\n${listLines}\n\nUser prompt:\n${prompt.slice(0, 1200)}\n\nReply with ONLY valid JSON in this exact format:\n{"bestKey":"<one key from the list above>","reason":"<1-2 concise sentences explaining why this model clears its tier threshold for this specific prompt>"}`;
      const started = Date.now();
      const result = await runModel(routerKey, routingPrompt, subKey, 45, authCtx, [], customSecObj, { maxTokens: 450, role: "router", disabledModels: disabledSet });
      if ((authCtx.role === "guest" || authCtx.role === "subguest") && authCtx.guestId) {
        recordGuestUsage(authCtx.guestId, authCtx.billingSource, [routerKey], Date.now() - started, Number(result?.costUsd || 0));
      }
      if (!result || !result.ok) {
        sendJson(res, 502, { error: result?.text || "Router model could not complete the recommendation." });
        return;
      }
      let bestKey = "";
      let reason = "";
      const rawText = String(result.text || "").trim();
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed && typeof parsed.bestKey === "string") bestKey = parsed.bestKey.trim();
          if (parsed && typeof parsed.reason === "string") reason = parsed.reason.trim();
        } catch {}
      }
      let matched = candidates.find((c) => c.key.toLowerCase() === bestKey.toLowerCase());
      if (!matched) {
        const lower = rawText.toLowerCase();
        matched = candidates.find((c) => lower.includes(c.key.toLowerCase()) || lower.includes(c.label.toLowerCase())) || candidates[0];
      }
      if (!reason) {
        reason = `${matched.label} is the strongest single-model match for this prompt.`;
      }
      sendJson(res, 200, {
        ok: true,
        routerKey,
        routerLabel,
        bestKey: matched.key,
        bestLabel: matched.label,
        reason,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/run") {
      const authCtx = resolveAuthRunContext(reqUser);
      if (!authCtx.ok) {
        sendJson(res, authCtx.status || 403, { error: authCtx.error, code: authCtx.code || "" });
        return;
      }
      const body = await readBody(req);
      const prompt = String(body.prompt || "").trim();
      if (!prompt) {
        sendJson(res, 400, { error: "Please enter a message." });
        return;
      }
      const clientRunId = typeof body.clientRunId === "string" && body.clientRunId.trim() ? body.clientRunId.trim() : "";
      if (clientRunId && cancelledClientRunIds.has(clientRunId)) {
        sendJson(res, 200, { ok: true, cancelled: true });
        return;
      }
      let chatId = typeof body.chatId === "string" && body.chatId.trim() ? body.chatId.trim() : "";
      const requestedProjectId =
        typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : null;
      const requestedParentChatId =
        typeof body.parentChatId === "string" && body.parentChatId.trim() ? body.parentChatId.trim() : null;

      const store = loadStore(reqUser);
      let chat = chatId ? store.chats.find((c) => c.id === chatId) : null;

      let lockedEns = null;
      if (!chat && requestedParentChatId) {
        const sourceChatForEns = store.chats.find((c) => c.id === requestedParentChatId);
        if (sourceChatForEns) {
          const rootParentIdForEns = sourceChatForEns.parentChatId || sourceChatForEns.id;
          const rootParentForEns = store.chats.find((c) => c.id === rootParentIdForEns) || sourceChatForEns;
          lockedEns = extractChatEnsemble(rootParentForEns) || extractChatEnsemble(sourceChatForEns);
        }
      }

      let mode = String(body.mode || "ask");
      if (mode === "synthesis") mode = "ask";
      if (lockedEns && mode === "streamline") mode = "ask";
      if ((mode === "sophist" || mode === "games") && lockedEns) {
        if (mode === "games" || lockedEns.scope !== "all3") {
          lockedEns = null;
        }
      }
      const gameType = mode === "games" && ["masquerade", "parody", "ventriloquist"].includes(body.gameType)
        ? String(body.gameType)
        : "masquerade";
      const parodyTarget = mode === "games" && typeof body.parodyTarget === "string"
        ? body.parodyTarget.trim()
        : "";
      const gamePlayers = (mode === "games" && Array.isArray(body.gamePlayers))
        ? body.gamePlayers.map((k) => String(k || "").trim()).filter(Boolean)
        : null;
      const depth = ["auto", "brief", "exhaustive"].includes(body.depth) ? body.depth : "auto";
      const settings = loadSettings();
      const baseDisabledSet = resolveEffectiveDisabledSet(reqUser, settings, body);
      const incomingScopeRaw = String(lockedEns ? lockedEns.scope : (body.scope || "all3"));
      const rawDirector = (mode === "sophist" && incomingScopeRaw !== "all3" && !body.director)
        ? incomingScopeRaw
        : ((mode === "sophist" && body.scope && body.scope !== "all3")
            ? String(body.scope)
            : (body.director || (lockedEns ? lockedEns.director : "gemini")));
      const preferredDirector = (mode === "sophist" && (BUILTIN_MODEL_KEYS.has(rawDirector) || /^custom_[a-z0-9_]{1,52}$/.test(rawDirector)))
        ? rawDirector
        : (["gemini", "codex", "claude"].includes(rawDirector) ? rawDirector : "gemini");
      const director = baseDisabledSet.has(preferredDirector)
        ? (["gemini", "codex", "claude"].find((k) => !baseDisabledSet.has(k)) || preferredDirector)
        : preferredDirector;
      let scope = (mode === "sophist" || mode === "games") ? "all3" : incomingScopeRaw;
      const attachedFiles = Array.isArray(body.files) ? body.files : [];
      const isGuest = isGuestLike(reqUser);
      const isSub = isSubGuest(reqUser);
      const hasOR = isSub
        ? Boolean(authCtx.openrouterApiKeyOverride || (authCtx.billingSource === "host" && settings.openrouterApiKey))
        : Boolean(authCtx.openrouterApiKeyOverride || settings.openrouterApiKey);
      const userSecCfg = getUserSecondaryConfig(reqUser, settings);
      const hiddenSec = new Set(userSecCfg.hiddenBuiltin || []);

      const reqRedTeamMode = ["auto", "manual", "none"].includes(String(body.redTeamMode || "").toLowerCase())
        ? String(body.redTeamMode).toLowerCase()
        : "auto";
      const reqRedTeamModels = Array.isArray(body.redTeamModels)
        ? Array.from(new Set(body.redTeamModels.map((k) => String(k || "").trim()).filter((k) => k && k !== director))).slice(0, 24)
        : [];
      const draftedRedTeamSet = (mode === "ask" && scope === "all3" && reqRedTeamMode === "manual")
        ? new Set(reqRedTeamModels)
        : new Set();
      const disabledSet = new Set(baseDisabledSet);
      for (const dk of draftedRedTeamSet) disabledSet.delete(dk);
      authCtx.disabledModels = disabledSet;

      if (scope !== "all3" && disabledSet.has(scope)) {
        if (!lockedEns) {
          sendJson(res, 400, { error: "That model is currently turned off in your bottom-left model menu." });
          return;
        }
        scope = "all3";
      }

      let includeGemini, includeClaude, includeCodex, includeMistral, includeDeepSeek, includeGrok, includePerplexity, includeKimi, includeErgo;
      if (lockedEns && lockedEns.scope === "all3") {
        includeGemini = !disabledSet.has("gemini") && Boolean(lockedEns.includeGemini || draftedRedTeamSet.has("gemini"));
        includeClaude = !disabledSet.has("claude") && Boolean(lockedEns.includeClaude || draftedRedTeamSet.has("claude"));
        includeCodex = !disabledSet.has("codex") && Boolean(lockedEns.includeCodex || draftedRedTeamSet.has("codex"));
        includeMistral = !disabledSet.has("mistral") && Boolean((lockedEns.includeMistral || draftedRedTeamSet.has("mistral")) && hasOR);
        includeDeepSeek = !disabledSet.has("deepseek") && Boolean((lockedEns.includeDeepSeek || draftedRedTeamSet.has("deepseek")) && (hasOR || (!CLOUD_MODE && !isGuest && settings.deepseekApiKey)));
        includeGrok = !disabledSet.has("grok") && Boolean((lockedEns.includeGrok || draftedRedTeamSet.has("grok")) && (hasOR || (!CLOUD_MODE && !isGuest && settings.grokApiKey)));
        includePerplexity = !disabledSet.has("perplexity") && Boolean((lockedEns.includePerplexity || draftedRedTeamSet.has("perplexity")) && hasOR);
        includeKimi = !disabledSet.has("kimi") && Boolean((lockedEns.includeKimi || draftedRedTeamSet.has("kimi")) && hasOR);
        includeErgo = !disabledSet.has("ergo") && Boolean((lockedEns.includeErgo || draftedRedTeamSet.has("ergo")) && hasOR);
      } else {
        includeGemini = !disabledSet.has("gemini") && (body.includeGemini !== false || draftedRedTeamSet.has("gemini"));
        includeClaude = !disabledSet.has("claude") && (body.includeClaude !== false || draftedRedTeamSet.has("claude"));
        includeCodex = !disabledSet.has("codex") && (body.includeCodex !== false || draftedRedTeamSet.has("codex"));
        includeMistral = Boolean(
          !disabledSet.has("mistral") && (!hiddenSec.has("mistral") || draftedRedTeamSet.has("mistral")) && hasOR && (draftedRedTeamSet.has("mistral") || (typeof body.includeMistral === "boolean" ? body.includeMistral : true))
        );
        includeDeepSeek = Boolean(
          !disabledSet.has("deepseek") && (!hiddenSec.has("deepseek") || draftedRedTeamSet.has("deepseek")) && (hasOR || (!CLOUD_MODE && !isGuest && settings.deepseekApiKey)) && (draftedRedTeamSet.has("deepseek") || (typeof body.includeDeepSeek === "boolean" ? body.includeDeepSeek : true))
        );
        includeGrok = Boolean(
          !disabledSet.has("grok") && (!hiddenSec.has("grok") || draftedRedTeamSet.has("grok")) && (hasOR || (!CLOUD_MODE && !isGuest && settings.grokApiKey)) && (draftedRedTeamSet.has("grok") || (typeof body.includeGrok === "boolean" ? body.includeGrok : true))
        );
        includePerplexity = Boolean(
          !disabledSet.has("perplexity") && (!hiddenSec.has("perplexity") || draftedRedTeamSet.has("perplexity")) && hasOR && (draftedRedTeamSet.has("perplexity") || (typeof body.includePerplexity === "boolean" ? body.includePerplexity : true))
        );
        includeKimi = Boolean(
          !disabledSet.has("kimi") && (!hiddenSec.has("kimi") || draftedRedTeamSet.has("kimi")) && hasOR && (draftedRedTeamSet.has("kimi") || (typeof body.includeKimi === "boolean" ? body.includeKimi : true))
        );
        includeErgo = Boolean(
          !disabledSet.has("ergo") && (!hiddenSec.has("ergo") || draftedRedTeamSet.has("ergo")) && hasOR && (draftedRedTeamSet.has("ergo") || (typeof body.includeErgo === "boolean" ? body.includeErgo : true))
        );
      }

      let customSecondaries = [];
      if (hasOR) {
        if (lockedEns && lockedEns.scope === "all3") {
          const lockedCustKeys = new Set([
            ...(Array.isArray(lockedEns.customSecondaryKeys) ? lockedEns.customSecondaryKeys : []),
            ...(!BUILTIN_MODEL_KEYS.has(scope) && scope !== "all3" ? [scope] : []),
            ...draftedRedTeamSet,
          ]);
          const byKey = new Map();
          for (const c of (Array.isArray(lockedEns.customSecondaries) ? lockedEns.customSecondaries : [])) {
            if (c && c.key && lockedCustKeys.has(c.key) && !disabledSet.has(c.key)) byKey.set(c.key, c);
          }
          for (const c of (userSecCfg.custom || [])) {
            if (c && c.key && lockedCustKeys.has(c.key) && !disabledSet.has(c.key)) byKey.set(c.key, c);
          }
          customSecondaries = [...byKey.values()];
        } else {
          const reqCustomSecKeys = Array.isArray(body.customSecondaryKeys) ? new Set(body.customSecondaryKeys.map((k) => String(k))) : null;
          customSecondaries = (userSecCfg.custom || []).filter((c) => c && c.key && !disabledSet.has(c.key) && (draftedRedTeamSet.has(c.key) || !reqCustomSecKeys || reqCustomSecKeys.has(c.key) || scope === c.key));
        }
      }

      if (scope === "all3" && !includeGemini && !includeClaude && !includeCodex) {
        const enabledSecKeys = [
          includeMistral ? "mistral" : "",
          includeDeepSeek ? "deepseek" : "",
          includeGrok ? "grok" : "",
          includePerplexity ? "perplexity" : "",
          includeKimi ? "kimi" : "",
          includeErgo ? "ergo" : "",
          ...customSecondaries.map((c) => c.key),
        ].filter(Boolean);
        if (!enabledSecKeys.length) {
          sendJson(res, 400, { error: "All models are currently turned off in the bottom-left model menu. Turn on at least one model to send a prompt." });
          return;
        }
        if (enabledSecKeys.length === 1) {
          scope = enabledSecKeys[0];
        }
      }

      const pickSubKey = (prov) => {
        if (lockedEns && lockedEns.submodels && lockedEns.submodels[prov] && lockedEns.submodels[prov] !== "disabled") {
          return lockedEns.submodels[prov];
        }
        const reqVal = body.submodels?.[prov];
        if (reqVal && reqVal !== "disabled") return reqVal;
        return settings.defaults?.[prov] || undefined;
      };
      const submodels = {
        gemini: resolveSubmodel("gemini", pickSubKey("gemini")).key,
        claude: resolveSubmodel("claude", pickSubKey("claude")).key,
        codex: resolveSubmodel("codex", pickSubKey("codex")).key,
        mistral: resolveSubmodel("mistral", pickSubKey("mistral")).key,
        deepseek: resolveSubmodel("deepseek", pickSubKey("deepseek")).key,
        grok: resolveSubmodel("grok", pickSubKey("grok")).key,
        perplexity: resolveSubmodel("perplexity", pickSubKey("perplexity")).key,
        kimi: resolveSubmodel("kimi", pickSubKey("kimi")).key,
        ergo: resolveSubmodel("ergo", pickSubKey("ergo")).key,
      };
      const nowIso = new Date().toISOString();

      if (!chat && requestedParentChatId) {
        const sourceChat = store.chats.find((c) => c.id === requestedParentChatId);
        if (sourceChat) {
          const rootParentId = sourceChat.parentChatId || sourceChat.id;
          const rootParent = store.chats.find((c) => c.id === rootParentId) || sourceChat;
          chatId = crypto.randomUUID();
          const title = prompt.replace(/\s+/g, " ").slice(0, 52) + (prompt.length > 52 ? "…" : "");
          const validProjectId =
            sourceChat.projectId ||
            (requestedProjectId && store.projects.some((p) => p.id === requestedProjectId) ? requestedProjectId : null);
          chat = {
            id: chatId,
            title,
            projectId: validProjectId,
            parentChatId: rootParentId,
            followUpFromChatId: sourceChat.id,
            clientRunId: clientRunId || undefined,
            createdAt: nowIso,
            updatedAt: nowIso,
            messages: [],
          };
          rootParent.updatedAt = nowIso;
          store.chats.unshift(chat);
        }
      }

      if (!chat) {
        chatId = crypto.randomUUID();
        const title = prompt.replace(/\s+/g, " ").slice(0, 52) + (prompt.length > 52 ? "…" : "");
        const validProjectId =
          requestedProjectId && store.projects.some((p) => p.id === requestedProjectId)
            ? requestedProjectId
            : null;
        chat = {
          id: chatId,
          title,
          projectId: validProjectId,
          parentChatId: null,
          clientRunId: clientRunId || undefined,
          createdAt: nowIso,
          updatedAt: nowIso,
          messages: [],
        };
        store.chats.unshift(chat);
      }

      chat.messages.push({
        id: crypto.randomUUID(),
        role: "user",
        text: prompt,
        mode,
        files: attachedFiles,
        timestamp: nowIso,
      });
      if (clientRunId && cancelledClientRunIds.has(clientRunId)) {
        sendJson(res, 200, { ok: true, cancelled: true });
        return;
      }
      cancelledChats.delete(chat.id);
      if (mode === "games") {
        const candidateActiveCount = [
          includeGemini ? "gemini" : "",
          includeCodex ? "codex" : "",
          includeClaude ? "claude" : "",
          includeMistral ? "mistral" : "",
          includeDeepSeek ? "deepseek" : "",
          includeGrok ? "grok" : "",
          includePerplexity ? "perplexity" : "",
          includeKimi ? "kimi" : "",
          includeErgo ? "ergo" : "",
          ...customSecondaries.map((c) => c.key),
        ].filter(Boolean);
        const effPlayers = (Array.isArray(gamePlayers) && gamePlayers.length)
          ? gamePlayers.filter((k) => candidateActiveCount.includes(k))
          : candidateActiveCount;
        if (effPlayers.length < 2) {
          chat.messages.pop();
          sendJson(res, 400, { error: "Games require at least 2 active models. Enable or select at least two models to play." });
          return;
        }
      }
      const redTeamMode = reqRedTeamMode;
      const redTeamModels = reqRedTeamModels;
      chat.pendingRun = {
        clientRunId: clientRunId || "",
        startedAt: Date.now(),
        mode,
        ...(mode === "games" ? { gameType, parodyTarget, gamePlayers } : {}),
        depth,
        director,
        scope,
        includeGemini,
        includeClaude,
        includeCodex,
        includeMistral,
        includeDeepSeek,
        includeGrok,
        includePerplexity,
        includeKimi,
        includeErgo,
        redTeamMode,
        redTeamModels,
        customSecondaries,
        disabledModels: Array.from(disabledSet),
        submodels,
        prompt,
        files: attachedFiles,
        disableAutoMedia: Boolean(body.disableAutoMedia),
        completedPeers: {},
        status: "running",
        pauseReason: "",
      };
      chat.updatedAt = nowIso;
      saveStore(store, reqUser);

      await executeRunWithCheckpoints(chat.id, res, reqUser, authCtx);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/resume") {
      const body = await readBody(req);
      const chatId = String(body.chatId || "").trim();
      if (cancelledChats.has(chatId)) {
        sendJson(res, 404, { error: "That prompt was cancelled." });
        return;
      }
      const store = loadStore(reqUser);
      const chat = store.chats.find((c) => c.id === chatId);
      if (!chat || !chat.pendingRun) {
        sendJson(res, 404, { error: "No paused question found to resume." });
        return;
      }
      if (activeRunningChats.has(chat.id)) {
        const meta = activeRunMeta.get(chat.id) || null;
        const runHealth = {
          isActiveOnServer: true,
          startedAt: meta ? meta.startedAt : ((chat.pendingRun && chat.pendingRun.startedAt) || null),
          lastActivityAt: meta ? meta.lastActivityAt : null,
          elapsedMs: meta ? Math.max(0, Date.now() - meta.startedAt) : 0,
          idleMs: meta ? Math.max(0, Date.now() - meta.lastActivityAt) : 0,
          stage: meta ? meta.stage : "",
          completedPeers: meta ? meta.completedPeers : Object.keys((chat.pendingRun && chat.pendingRun.completedPeers) || {}).length,
          totalPeers: meta ? meta.totalPeers : ((meta && meta.taskSnapshot && Array.isArray(meta.taskSnapshot.models)) ? meta.taskSnapshot.models.length : 0),
          taskSnapshot: (meta && meta.taskSnapshot) || (chat.pendingRun && chat.pendingRun.taskSnapshot) || null,
          serverNow: Date.now(),
        };
        sendJson(res, 200, { alreadyRunning: true, chat, runHealth });
        return;
      }
      const disabledSet = resolveEffectiveDisabledSet(reqUser, loadSettings(), body);
      chat.pendingRun.disabledModels = Array.from(disabledSet);
      saveStore(store, reqUser);
      await executeRunWithCheckpoints(chat.id, res, reqUser);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/restart") {
      const body = await readBody(req);
      const chatId = String(body.chatId || "").trim();
      if (cancelledChats.has(chatId)) {
        sendJson(res, 404, { error: "That prompt was cancelled." });
        return;
      }
      const store = loadStore(reqUser);
      const chat = store.chats.find((c) => c.id === chatId);
      if (!chat || !chat.pendingRun) {
        sendJson(res, 404, { error: "No paused question found to restart." });
        return;
      }
      const disabledSet = resolveEffectiveDisabledSet(reqUser, loadSettings(), body);
      chat.pendingRun.disabledModels = Array.from(disabledSet);
      chat.pendingRun.completedPeers = {};
      delete chat.pendingRun.sophistState;
      delete chat.pendingRun.gameState;
      chat.pendingRun.status = "running";
      chat.pendingRun.pauseReason = "";
      chat.updatedAt = new Date().toISOString();
      saveStore(store, reqUser);
      await executeRunWithCheckpoints(chat.id, res, reqUser);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/drop-model") {
      const body = await readBody(req);
      const reqChatId = String(body.chatId || "").trim();
      const reqClientRunId = String(body.clientRunId || "").trim();
      const modelKey = String(body.modelKey || "").trim();
      if (!modelKey) {
        sendJson(res, 400, { error: "Missing modelKey." });
        return;
      }

      let resolvedChatId = reqChatId;
      if (!resolvedChatId && reqClientRunId) {
        for (const [cId, live] of activeRunLiveState.entries()) {
          if (live && live.clientRunId === reqClientRunId) {
            resolvedChatId = cId;
            break;
          }
        }
      }

      const store = loadStore(reqUser);
      const targetChat = store.chats.find((c) =>
        (resolvedChatId && c.id === resolvedChatId) ||
        (reqClientRunId && (c.clientRunId === reqClientRunId || c.pendingRun?.clientRunId === reqClientRunId))
      );
      if (targetChat && !resolvedChatId) resolvedChatId = targetChat.id;

      const live = resolvedChatId ? activeRunLiveState.get(resolvedChatId) : null;
      if (!live && (!targetChat || !targetChat.pendingRun)) {
        sendJson(res, 404, { error: "No active prompt found." });
        return;
      }

      if (targetChat && targetChat.pendingRun) {
        const pr = targetChat.pendingRun;
        const prevDropped = Array.isArray(pr.droppedModels) ? pr.droppedModels : [];
        if (!prevDropped.includes(modelKey)) pr.droppedModels = [...prevDropped, modelKey];
        if (modelKey === "gemini") pr.includeGemini = false;
        else if (modelKey === "claude") pr.includeClaude = false;
        else if (modelKey === "codex") pr.includeCodex = false;
        else if (modelKey === "mistral") pr.includeMistral = false;
        else if (modelKey === "deepseek") pr.includeDeepSeek = false;
        else if (modelKey === "grok") pr.includeGrok = false;
        else if (modelKey === "perplexity") pr.includePerplexity = false;
        else if (modelKey === "kimi") pr.includeKimi = false;
        else if (modelKey === "ergo") pr.includeErgo = false;
        if (Array.isArray(pr.customSecondaries)) {
          pr.customSecondaries = pr.customSecondaries.filter((c) => c && c.key !== modelKey);
        }
        if (pr.completedPeers && pr.completedPeers[modelKey] && !pr.completedPeers[modelKey].ok) {
          delete pr.completedPeers[modelKey];
        }
        targetChat.updatedAt = new Date().toISOString();
        saveStore(store, reqUser);
      }

      let droppedLabel = modelKey;
      let nextDirectorInfo = null;
      if (live) {
        live.droppedModels.add(modelKey);
        delete live.livePartials[modelKey];
        if (typeof live.prettyProviderName === "function") {
          droppedLabel = live.prettyProviderName(modelKey);
        }
        const ctrl = live.modelControllers.get(modelKey);
        if (ctrl) {
          try { ctrl.abort("dropped_by_user"); } catch {}
        }
        const trigger = live.dropTriggers.get(modelKey);
        if (typeof trigger === "function") {
          try { trigger(); } catch {}
        }
        // If user dropped the Director while Phase 1 peers are still running, preview the new Director immediately in Task history
        if (live.director === modelKey && !live.modelControllers.has(modelKey)) {
          const candKeys = ["gemini", "codex", "claude", ...(live.plannedPeers || [])].filter(
            (k) => k && k !== modelKey && !live.droppedModels.has(k)
          );
          if (candKeys[0]) {
            const nk = candKeys[0];
            const roleWord = live.mode === "sophist" ? "First Speaker" : "Director";
            const nLbl = typeof live.prettyProviderName === "function" ? `${live.prettyProviderName(nk)} (${roleWord})` : nk;
            nextDirectorInfo = { key: nk, label: nLbl };
          }
        }
        if (typeof live.emit === "function") {
          live.emit("model_dropped", {
            chatId: resolvedChatId,
            model: modelKey,
            label: droppedLabel,
            nextDirector: nextDirectorInfo,
            step: `${droppedLabel} dropped — continuing without it...`,
          });
        }
      }

      sendJson(res, 200, {
        ok: true,
        chatId: resolvedChatId,
        droppedModel: modelKey,
        label: droppedLabel,
        nextDirector: nextDirectorInfo,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/stop-and-show") {
      const body = await readBody(req);
      const reqChatId = String(body.chatId || "").trim();
      const reqClientRunId = String(body.clientRunId || "").trim();
      const clientPartialPeers = (body && body.clientPartialPeers && typeof body.clientPartialPeers === "object")
        ? body.clientPartialPeers
        : null;

      let resolvedChatId = reqChatId;
      if (!resolvedChatId && reqClientRunId) {
        for (const [cId, live] of activeRunLiveState.entries()) {
          if (live && live.clientRunId === reqClientRunId) {
            resolvedChatId = cId;
            break;
          }
        }
      }

      const store = loadStore(reqUser);
      let targetChat = store.chats.find((c) =>
        (resolvedChatId && c.id === resolvedChatId) ||
        (reqClientRunId && (c.clientRunId === reqClientRunId || c.pendingRun?.clientRunId === reqClientRunId))
      );
      if (targetChat && !resolvedChatId) resolvedChatId = targetChat.id;

      if (!targetChat) {
        sendJson(res, 404, { error: "No active prompt found to stop." });
        return;
      }

      const liveSnapshot = activeRunLiveState.get(targetChat.id)
        ? {
            ...activeRunLiveState.get(targetChat.id),
            completedMap: { ...(activeRunLiveState.get(targetChat.id).completedMap || {}) },
            livePartials: { ...(activeRunLiveState.get(targetChat.id).livePartials || {}) },
            liveDirector: activeRunLiveState.get(targetChat.id).liveDirector
              ? { ...activeRunLiveState.get(targetChat.id).liveDirector }
              : null,
          }
        : null;

      stoppedForProgressChats.add(targetChat.id);
      const ctrl = activeRunControllers.get(targetChat.id);
      if (ctrl) {
        try { ctrl.abort("stop_and_show"); } catch {}
      }

      const freshStore = loadStore(reqUser);
      targetChat = freshStore.chats.find((c) => c.id === resolvedChatId) || targetChat;
      const lastMsg = Array.isArray(targetChat.messages) && targetChat.messages.length
        ? targetChat.messages[targetChat.messages.length - 1]
        : null;

      let assistantMsg = null;
      if (!lastMsg || lastMsg.role === "user") {
        assistantMsg = buildStoppedProgressAssistantMessage({
          chat: targetChat,
          run: targetChat.pendingRun || null,
          liveState: liveSnapshot,
          clientPartialPeers,
        });
        if (!Array.isArray(targetChat.messages)) targetChat.messages = [];
        targetChat.messages.push(assistantMsg);
      } else {
        assistantMsg = lastMsg;
      }
      const stampIso = new Date(Date.now() + 1000).toISOString();
      delete targetChat.pendingRun;
      targetChat.updatedAt = stampIso;
      targetChat.metaUpdatedAt = stampIso;
      saveStore(freshStore, reqUser);
      activeRunControllers.delete(targetChat.id);
      activeRunLiveState.delete(targetChat.id);
      activeRunningChats.delete(targetChat.id);
      activeRunMeta.delete(targetChat.id);

      sendJson(res, 200, {
        ok: true,
        chatId: targetChat.id,
        projectId: targetChat.projectId || null,
        parentChatId: targetChat.parentChatId || null,
        message: assistantMsg,
        messages: targetChat.messages,
        projects: freshStore.projects,
        chats: summarizeChats(freshStore.chats),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/cancel") {
      const body = await readBody(req);
      const chatId = String(body.chatId || "").trim();
      const clientRunId = String(body.clientRunId || "").trim();
      if (chatId) cancelledChats.add(chatId);
      if (clientRunId) cancelledClientRunIds.add(clientRunId);

      for (const [liveChatId, live] of activeRunLiveState.entries()) {
        if ((chatId && liveChatId === chatId) || (clientRunId && live && live.clientRunId === clientRunId)) {
          cancelledChats.add(liveChatId);
          const ctrl = activeRunControllers.get(liveChatId);
          if (ctrl) {
            try { ctrl.abort("cancelled"); } catch {}
          }
        }
      }
      if (chatId && activeRunControllers.has(chatId)) {
        try { activeRunControllers.get(chatId).abort("cancelled"); } catch {}
      }

      const store = loadStore(reqUser);
      store.deletedIds = normalizeDeletedIds(store.deletedIds);
      const tombIso = new Date(Date.now() + 5000).toISOString();

      const matchedIndices = [];
      for (let i = 0; i < store.chats.length; i++) {
        const c = store.chats[i];
        if (!c) continue;
        if (
          (chatId && c.id === chatId) ||
          (clientRunId && (c.clientRunId === clientRunId || c.pendingRun?.clientRunId === clientRunId))
        ) {
          matchedIndices.push(i);
        }
      }

      if (matchedIndices.length === 0) {
        if (chatId) {
          store.deletedIds.chats[chatId] = tombIso;
          saveStore(store, reqUser);
        }
        sendJson(res, 200, {
          ok: true,
          chatDeleted: true,
          chat: null,
          projects: store.projects,
          chats: summarizeChats(store.chats),
        });
        return;
      }

      let chatDeleted = false;
      let survivingChat = null;
      for (let mIdx = matchedIndices.length - 1; mIdx >= 0; mIdx--) {
        const idx = matchedIndices[mIdx];
        const chat = store.chats[idx];
        cancelledChats.add(chat.id);
        if (activeRunControllers.has(chat.id)) {
          try { activeRunControllers.get(chat.id).abort("cancelled"); } catch {}
        }
        const hadPending = Boolean(chat.pendingRun);
        delete chat.pendingRun;
        while (
          Array.isArray(chat.messages) &&
          chat.messages.length > 0 &&
          chat.messages[chat.messages.length - 1].role === "user" &&
          (hadPending || chat.messages.length >= 1)
        ) {
          const popped = chat.messages.pop();
          if (popped && popped.id) {
            store.deletedIds.messages[popped.id] = tombIso;
          }
          break;
        }
        if (!chat.messages || chat.messages.length === 0) {
          store.deletedIds.chats[chat.id] = tombIso;
          store.chats.splice(idx, 1);
          chatDeleted = true;
        } else {
          chat.updatedAt = tombIso;
          chat.metaUpdatedAt = tombIso;
          survivingChat = chat;
        }
      }

      saveStore(store, reqUser);
      sendJson(res, 200, {
        ok: true,
        chatDeleted,
        chat: chatDeleted ? null : survivingChat,
        projects: store.projects,
        chats: summarizeChats(store.chats),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/pdf-cache") {
      prunePdfExportCache();
      const rawName = String(url.searchParams.get("filename") || "Model-Collab-Response.pdf").trim();
      const safeName = (rawName.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").replace(/\.pdf$/i, "").slice(0, 72) || "Model-Collab-Response") + ".pdf";
      const buf = await readRawBuffer(req, 25 * 1024 * 1024);
      if (!buf || buf.length < 100 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
        sendJson(res, 400, { error: "Invalid PDF payload." });
        return;
      }
      const token = crypto.randomBytes(12).toString("hex");
      pdfExportCache.set(token, { buffer: buf, filename: safeName, createdAt: Date.now() });
      const basePath = `/api/pdf-cache/${token}/${encodeURIComponent(safeName)}`;
      sendJson(res, 200, { ok: true, token, filename: safeName, inlineUrl: basePath, downloadUrl: `${basePath}?download=1` });
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/pdf-cache/")) {
      prunePdfExportCache();
      const parts = url.pathname.slice("/api/pdf-cache/".length).split("/").filter(Boolean);
      const token = String(parts[0] || "").trim();
      const entry = token ? pdfExportCache.get(token) : null;
      if (!entry || !entry.buffer) {
        sendJson(res, 404, { error: "Cached PDF expired or not found." });
        return;
      }
      const download = url.searchParams.get("download") === "1";
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${entry.filename}"`,
        "Content-Length": entry.buffer.length,
        "Cache-Control": "private, max-age=600",
      });
      res.end(entry.buffer);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/print-doc") {
      const chatId = String(url.searchParams.get("chatId") || "").trim();
      const guestId = String(url.searchParams.get("guestId") || "").trim();
      const msgId = String(url.searchParams.get("msgId") || "").trim();
      const msgIndex = url.searchParams.has("msgIndex") ? Number(url.searchParams.get("msgIndex")) : -1;
      const peerIndex = url.searchParams.has("peerIndex") ? Number(url.searchParams.get("peerIndex")) : -1;
      const includePanelists = peerIndex >= 0 ? false : (url.searchParams.get("panelists") === "1");
      const autoPrint = url.searchParams.get("autoprint") === "1";
      const found = findMessageForExport(chatId, msgId, msgIndex, reqUser, Number.isInteger(peerIndex) ? peerIndex : -1, { guestId });
      if (!found) {
        res.writeHead(302, { Location: "/" });
        res.end();
        return;
      }
      const styleOpts = {
        font: String(url.searchParams.get("font") || "").trim(),
        spacing: String(url.searchParams.get("spacing") || "").trim(),
        justify: String(url.searchParams.get("justify") || "").trim(),
        scale: String(url.searchParams.get("scale") || "").trim(),
      };
      const pdfQuery = new URLSearchParams(url.searchParams);
      pdfQuery.delete("autoprint");
      pdfQuery.set("raw", "1");
      const inlinePdfHref = `/api/pdf?${pdfQuery.toString()}`;
      pdfQuery.set("download", "1");
      const dlPdfHref = `/api/pdf?${pdfQuery.toString()}`;
      const filename = slugifyFilename(found.peerLabel ? `${found.chat.title} - ${found.peerLabel}` : found.chat.title);
      let docHtml = buildPdfHtml(found.chat, found.msg, found.userMsg, includePanelists, styleOpts);
      const toolbarHtml = `
        <style>
          .mc-print-bar {
            position: sticky; top: 0; z-index: 999;
            display: flex; align-items: center; justify-content: space-between; gap: 8px;
            padding: max(12px, calc(env(safe-area-inset-top) + 8px)) 14px 11px 14px;
            margin: -12px -12px 20px -12px;
            background: rgba(247, 246, 242, 0.97);
            backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
            border-bottom: 1px solid #e2ded5;
            font-family: "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          }
          .mc-pbtn {
            appearance: none; border: 1px solid #d5d0c5; background: #ffffff; color: #1c1b18;
            font-size: 13px; font-weight: 600; padding: 7px 13px; border-radius: 8px;
            text-decoration: none; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
          }
          .mc-pbtn.primary { background: #2557a7; border-color: #2557a7; color: #ffffff; }
          .mc-pbtn.close-x { padding: 7px 11px; font-weight: 700; }
          .mc-float-exit {
            position: fixed;
            right: max(16px, env(safe-area-inset-right));
            bottom: max(20px, calc(env(safe-area-inset-bottom) + 14px));
            z-index: 1000;
            appearance: none; border: 1px solid rgba(255,255,255,0.22);
            background: #1e293b; color: #ffffff;
            font-family: "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, sans-serif;
            font-size: 13px; font-weight: 700; padding: 9px 15px; border-radius: 999px;
            box-shadow: 0 6px 20px rgba(0,0,0,0.26); cursor: pointer;
            display: inline-flex; align-items: center; gap: 6px;
          }
          .mc-print-wrap { max-width: 760px; margin: 0 auto; padding: 12px 16px 76px; }
          @media print { .mc-print-bar, .mc-float-exit { display: none !important; } .mc-print-wrap { max-width: none; padding: 0; } }
        </style>
        <div class="mc-print-bar">
          <button type="button" class="mc-pbtn" id="mcBackBtn">← Exit</button>
          <div style="display:flex;gap:7px;align-items:center;">
            <button type="button" class="mc-pbtn primary" id="mcDoPrintBtn">Print</button>
            <button type="button" class="mc-pbtn" id="mcSavePdfBtn">Save PDF</button>
            <button type="button" class="mc-pbtn close-x" id="mcTopXBtn" aria-label="Exit">✕</button>
          </div>
        </div>
        <button type="button" class="mc-float-exit" id="mcFloatExitBtn" aria-label="Exit PDF view">✕ Exit</button>`;
      const helperScript = `<script>
        (function(){
          var pdfFile = null;
          var pdfBlob = null;
          var fname = ${JSON.stringify(filename)};
          var inlineUrl = ${JSON.stringify(inlinePdfHref)};
          var dlUrl = ${JSON.stringify(dlPdfHref)};
          var targetChatId = ${JSON.stringify(chatId)};
          var pdfPromise = fetch(inlineUrl, { credentials: "same-origin" }).then(function(r){ return r.ok ? r.blob() : null; }).then(function(b){
            if (b) {
              pdfBlob = b;
              try { pdfFile = new File([b], fname, { type: "application/pdf" }); } catch(e){}
            }
            return pdfFile;
          }).catch(function(){ return null; });
          function exitBackToChat() {
            try { if (targetChatId) sessionStorage.setItem("mc_restore_chat", targetChatId); } catch(e){}
            window.location.replace("/");
          }
          document.getElementById("mcBackBtn").onclick = exitBackToChat;
          document.getElementById("mcTopXBtn").onclick = exitBackToChat;
          document.getElementById("mcFloatExitBtn").onclick = exitBackToChat;
          function triggerShareSheet() {
            if (pdfFile && navigator.share && navigator.canShare && navigator.canShare({ files: [pdfFile] })) {
              navigator.share({ files: [pdfFile] }).catch(function(){});
              return true;
            }
            if (pdfBlob) {
              var u = URL.createObjectURL(pdfBlob);
              var a = document.createElement("a");
              a.href = u; a.download = fname; document.body.appendChild(a); a.click(); a.remove();
              setTimeout(function(){ try { URL.revokeObjectURL(u); } catch(e){} }, 30000);
              return true;
            }
            return false;
          }
          var saveBtn = document.getElementById("mcSavePdfBtn");
          saveBtn.onclick = function(){
            if (triggerShareSheet()) return;
            saveBtn.textContent = "Ready — Tap to Save";
            pdfPromise.then(function(){ saveBtn.textContent = "Tap to Save PDF"; });
          };
          document.getElementById("mcDoPrintBtn").onclick = function(){
            if (window.navigator && window.navigator.standalone === true) {
              if (!triggerShareSheet()) pdfPromise.then(function(){ saveBtn.textContent = "Tap to Save / Print"; });
              return;
            }
            window.print();
          };
          if (${autoPrint ? "true" : "false"} && !(window.navigator && window.navigator.standalone === true)) {
            window.addEventListener("load", function(){ setTimeout(function(){ try { window.print(); } catch(e){} }, 350); });
          }
        })();
      <\/script>`;
      docHtml = docHtml.replace("<body>", `<body>${toolbarHtml}<div class="mc-print-wrap">`).replace("</body>", `</div>${helperScript}</body>`);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(docHtml);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/pdf") {
      const chatId = String(url.searchParams.get("chatId") || "").trim();
      const guestId = String(url.searchParams.get("guestId") || "").trim();
      const msgId = String(url.searchParams.get("msgId") || "").trim();
      const msgIndex = url.searchParams.has("msgIndex") ? Number(url.searchParams.get("msgIndex")) : -1;
      const peerIndex = url.searchParams.has("peerIndex") ? Number(url.searchParams.get("peerIndex")) : -1;
      const includePanelists = peerIndex >= 0 ? false : (url.searchParams.get("panelists") === "1");
      const download = url.searchParams.get("download") === "1";
      const found = findMessageForExport(chatId, msgId, msgIndex, reqUser, Number.isInteger(peerIndex) ? peerIndex : -1, { guestId });
      if (!found) {
        sendJson(res, 404, { error: "Response not found." });
        return;
      }
      const styleOpts = {
        font: String(url.searchParams.get("font") || "").trim(),
        spacing: String(url.searchParams.get("spacing") || "").trim(),
        justify: String(url.searchParams.get("justify") || "").trim(),
        scale: String(url.searchParams.get("scale") || "").trim(),
      };
      const pdfBuf = generatePdfBuffer(found.chat, found.msg, found.userMsg, includePanelists, styleOpts);
      const filename = slugifyFilename(found.peerLabel ? `${found.chat.title} - ${found.peerLabel}` : found.chat.title);
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${filename}"`,
        "Content-Length": pdfBuf.length,
        "Cache-Control": "no-store",
      });
      res.end(pdfBuf);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/pdf-direct") {
      const body = await readBody(req);
      const chatId = String(body.chatId || "").trim();
      const guestId = String(body.guestId || "").trim();
      const msgId = String(body.msgId || "").trim();
      const msgIndex = Number.isInteger(body.msgIndex) ? body.msgIndex : -1;
      const peerIndex = Number.isInteger(body.peerIndex) ? body.peerIndex : -1;
      const includePanelists = peerIndex >= 0 ? false : Boolean(body.includePanelists);
      const found = findMessageForExport(chatId, msgId, msgIndex, reqUser, peerIndex, {
        guestId,
        title: body.title,
        msgSnapshot: body.msgSnapshot,
        userMsgSnapshot: body.userMsgSnapshot,
      });
      if (!found) {
        sendJson(res, 404, { error: "Response not found." });
        return;
      }
      const styleOpts = {
        font: String((body.styleOpts && body.styleOpts.font) || "").trim(),
        spacing: String((body.styleOpts && body.styleOpts.spacing) || "").trim(),
        justify: String((body.styleOpts && body.styleOpts.justify) || "").trim(),
        scale: String((body.styleOpts && body.styleOpts.scale) || "").trim(),
      };
      const pdfBuf = generatePdfBuffer(found.chat, found.msg, found.userMsg, includePanelists, styleOpts);
      const filename = slugifyFilename(found.peerLabel ? `${found.chat.title} - ${found.peerLabel}` : found.chat.title);
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": pdfBuf.length,
        "Cache-Control": "no-store",
      });
      res.end(pdfBuf);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/shared-pdf") {
      if (!reqUser) {
        sendJson(res, 401, { error: "Sign in required." });
        return;
      }
      const body = await readBody(req);
      const chatId = String(body.chatId || "").trim();
      const guestId = String(body.guestId || "").trim();
      const msgId = String(body.msgId || "").trim();
      const msgIndex = Number.isInteger(body.msgIndex) ? body.msgIndex : -1;
      const peerIndex = Number.isInteger(body.peerIndex) ? body.peerIndex : -1;
      const includePanelists = peerIndex >= 0 ? false : Boolean(body.includePanelists);
      const clientPdfBuf = decodeClientPdfBase64(body.pdfBase64);
      const found = findMessageForExport(chatId, msgId, msgIndex, reqUser, peerIndex, {
        guestId,
        title: body.title,
        msgSnapshot: body.msgSnapshot,
        userMsgSnapshot: body.userMsgSnapshot,
      });
      if (!found && !clientPdfBuf) {
        sendJson(res, 404, { error: "Response not found." });
        return;
      }
      const styleOpts = {
        font: String((body.styleOpts && body.styleOpts.font) || "").trim(),
        spacing: String((body.styleOpts && body.styleOpts.spacing) || "").trim(),
        justify: String((body.styleOpts && body.styleOpts.justify) || "").trim(),
        scale: String((body.styleOpts && body.styleOpts.scale) || "").trim(),
      };
      const pdfBuf = clientPdfBuf || generatePdfBuffer(found.chat, found.msg, found.userMsg, includePanelists, styleOpts);
      const rawFname = String(body.fileName || "").trim();
      const baseTitle = found
        ? (found.peerLabel ? `${found.chat.title} - ${found.peerLabel}` : found.chat.title)
        : (rawFname.replace(/\.pdf$/i, "") || String(body.title || "Response"));
      const filename = slugifyFilename(baseTitle);
      const record = createSharedPdfRecord(pdfBuf, filename, baseTitle);
      const origin = getRequestOrigin(req);
      sendJson(res, 200, {
        ok: true,
        token: record.token,
        filename: record.filename,
        inlineUrl: record.inlineUrl,
        downloadUrl: record.downloadUrl,
        fullUrl: `${origin}${record.inlineUrl}`,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/email/resend/config") {
      if (!reqUser || reqUser.role !== "host") {
        sendJson(res, 403, { error: "Host sign-in required." });
        return;
      }
      const body = await readBody(req);
      const settings = loadSettings();
      if (body.clear) {
        delete settings.resend;
        saveSettings(settings);
        sendJson(res, 200, { ok: true, user: summarizeUserSelf(reqUser) });
        return;
      }
      const apiKey = String(body.apiKey || "").trim();
      const from = String(body.from || process.env.RESEND_FROM || "onboarding@resend.dev").trim();
      if (!apiKey || !apiKey.startsWith("re_")) {
        sendJson(res, 400, { error: "Enter a valid Resend API key (starts with re_)." });
        return;
      }
      settings.resend = { apiKey, from, updatedAt: new Date().toISOString() };
      saveSettings(settings);
      scheduleLocalCloudSync("resend", 800);
      try {
        const users = loadUsers();
        if (users.host && users.host.emailConfig) {
          delete users.host.emailConfig;
          saveUsers(users);
        }
      } catch {}
      sendJson(res, 200, { ok: true, user: summarizeUserSelf(reqUser) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/email/oauth/config") {
      if (!reqUser || reqUser.role !== "host") {
        sendJson(res, 403, { error: "Host sign-in required." });
        return;
      }
      const body = await readBody(req);
      const settings = loadSettings();
      if (body.clear) {
        delete settings.googleOAuth;
        saveSettings(settings);
        sendJson(res, 200, { ok: true, user: summarizeUserSelf(reqUser) });
        return;
      }
      const clientId = String(body.clientId || "").trim();
      const clientSecret = String(body.clientSecret || "").trim();
      if (!clientId || !clientSecret) {
        sendJson(res, 400, { error: "Both Google OAuth Client ID and Client Secret are required." });
        return;
      }
      settings.googleOAuth = { clientId, clientSecret, updatedAt: new Date().toISOString() };
      saveSettings(settings);
      sendJson(res, 200, { ok: true, user: summarizeUserSelf(reqUser) });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/email/gmail/start") {
      if (!reqUser) {
        sendHtml(res, 401, "<h3>Sign in to Model Collab Studio first.</h3>");
        return;
      }
      const oauth = getGoogleOAuthConfig();
      if (!oauth) {
        sendHtml(res, 400, "<h3>Google OAuth is not configured yet.</h3>");
        return;
      }
      const now = Date.now();
      for (const [k, v] of gmailOAuthStates.entries()) {
        if (now - v.createdAt > 10 * 60 * 1000) gmailOAuthStates.delete(k);
      }
      const origin = getRequestOrigin(req);
      const redirectUri = `${origin}/api/email/gmail/callback`;
      const stateToken = crypto.randomBytes(24).toString("hex");
      const users = loadUsers();
      const loginHint = reqUser.role === "host" ? resolveHostSignedInEmail(users) : String(reqUser.email || "").trim().toLowerCase();
      gmailOAuthStates.set(stateToken, {
        role: reqUser.role,
        userId: reqUser.role === "host" ? "host" : reqUser.id,
        redirectUri,
        createdAt: now,
      });
      const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authUrl.searchParams.set("client_id", oauth.clientId);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", "https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/userinfo.email");
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent");
      authUrl.searchParams.set("include_granted_scopes", "true");
      if (loginHint && loginHint.includes("@") && loginHint !== "local@host") {
        authUrl.searchParams.set("login_hint", loginHint);
      }
      authUrl.searchParams.set("state", stateToken);
      res.writeHead(302, { Location: authUrl.toString(), "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/email/gmail/callback") {
      const errParam = url.searchParams.get("error");
      const code = url.searchParams.get("code") || "";
      const stateToken = url.searchParams.get("state") || "";
      const st = gmailOAuthStates.get(stateToken);
      gmailOAuthStates.delete(stateToken);
      const renderPopupResult = (ok, email, msg) => {
        const safePayload = JSON.stringify({ type: "mc-gmail-connected", ok, email: email || "", error: msg || "" }).replace(/</g, "\u003c");
        return `<!doctype html><html><head><meta charset="utf-8"><title>Gmail Connection</title><style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#16171a;color:#f3f4f6;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center}.box{max-width:380px;background:#202227;border:1px solid #32353d;border-radius:14px;padding:24px}a{color:#93c5fd}</style></head><body><div class="box"><h3>${ok ? "Gmail Connected" : "Could Not Connect Gmail"}</h3><p>${ok ? `Connected ${email}. Returning to Model Collab Studio…` : (msg || "Authorization cancelled.")}</p><p><a href="/">Return to Model Collab Studio</a></p></div><script>try{if(window.opener){window.opener.postMessage(${safePayload}, window.location.origin);setTimeout(()=>window.close(), 350);}else if(${ok ? "true" : "false"}){setTimeout(()=>{window.location.href="/";}, 900);}}catch(e){}</script></body></html>`;
      };
      if (errParam) {
        sendHtml(res, 200, renderPopupResult(false, "", errParam === "access_denied" ? "Google sign-in was cancelled." : errParam));
        return;
      }
      if (!st || !code) {
        sendHtml(res, 400, renderPopupResult(false, "", "Invalid or expired OAuth session. Please try again."));
        return;
      }
      const oauth = getGoogleOAuthConfig();
      if (!oauth) {
        sendHtml(res, 400, renderPopupResult(false, "", "Google OAuth is not configured."));
        return;
      }
      try {
        const tokBody = new URLSearchParams({
          code,
          client_id: oauth.clientId,
          client_secret: oauth.clientSecret,
          redirect_uri: st.redirectUri,
          grant_type: "authorization_code",
        });
        const tokResp = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: tokBody.toString(),
          signal: AbortSignal.timeout(15000),
        });
        const tokData = await tokResp.json().catch(() => ({}));
        if (!tokResp.ok || !tokData.access_token) {
          sendHtml(res, 400, renderPopupResult(false, "", tokData.error_description || tokData.error || "Token exchange failed."));
          return;
        }
        let gEmail = "";
        const uiResp = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
          headers: { Authorization: `Bearer ${tokData.access_token}` },
          signal: AbortSignal.timeout(10000),
        }).catch(() => null);
        if (uiResp && uiResp.ok) {
          const uiData = await uiResp.json().catch(() => ({}));
          gEmail = String(uiData.email || "").trim().toLowerCase();
        }
        const users = loadUsers();
        const targetRecord = st.role === "host"
          ? (users.host || (users.host = { email: gEmail || resolveHostSignedInEmail(users), name: "Host" }))
          : users.guests.find((g) => g.id === st.userId);
        if (!targetRecord) {
          sendHtml(res, 404, renderPopupResult(false, "", "Account not found."));
          return;
        }
        if (st.role === "host" && gEmail && (!targetRecord.email || targetRecord.email === "local@host")) {
          targetRecord.email = gEmail;
        }
        const prevRefresh = targetRecord.gmailOAuth && targetRecord.gmailOAuth.refreshToken ? targetRecord.gmailOAuth.refreshToken : "";
        targetRecord.gmailOAuth = {
          email: gEmail || targetRecord.email || "",
          accessToken: tokData.access_token,
          refreshToken: tokData.refresh_token || prevRefresh,
          expiresAt: Date.now() + (Number(tokData.expires_in) || 3500) * 1000,
          updatedAt: new Date().toISOString(),
        };
        saveUsers(users);
        sendHtml(res, 200, renderPopupResult(true, targetRecord.gmailOAuth.email, ""));
      } catch (err) {
        sendHtml(res, 500, renderPopupResult(false, "", err instanceof Error ? err.message : "OAuth error."));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/email/config") {
      if (!reqUser) {
        sendJson(res, 401, { error: "Sign in required." });
        return;
      }
      const body = await readBody(req);
      const users = loadUsers();
      const clear = Boolean(body.clear);
      const targetRecord = reqUser.role === "host"
        ? (users.host || (users.host = { email: resolveHostSignedInEmail(users), name: reqUser.name || "Host" }))
        : users.guests.find((g) => g.id === reqUser.id);
      if (!targetRecord) {
        sendJson(res, 404, { error: "Account not found." });
        return;
      }
      if (clear) {
        delete targetRecord.emailConfig;
        delete targetRecord.gmailOAuth;
        saveUsers(users);
        sendJson(res, 200, { ok: true, user: summarizeUserSelf({ ...reqUser, emailConfig: null, gmailOAuth: null }) });
        return;
      }
      const signedEmail = (reqUser.role === "host" ? resolveHostSignedInEmail(users) : String(reqUser.email || "").trim().toLowerCase());
      const userEmail = String(body.email || signedEmail || "").trim().toLowerCase();
      if (!userEmail || !userEmail.includes("@") || userEmail === "local@host") {
        sendJson(res, 400, { error: "Enter a valid email address for your account." });
        return;
      }
      const pass = String(body.pass || "").trim().replace(/\s+/g, "");
      if (!pass) {
        sendJson(res, 400, { error: "Enter your email App Password." });
        return;
      }
      const inferred = inferSmtpProvider(userEmail);
      const smtpHost = String(body.smtpHost || inferred.host).trim();
      const smtpPort = Number(body.smtpPort) || inferred.port;
      if (reqUser.role === "host" && (!targetRecord.email || targetRecord.email === "local@host")) {
        targetRecord.email = userEmail;
      }
      targetRecord.emailConfig = {
        user: userEmail,
        pass,
        host: smtpHost,
        port: smtpPort,
        secure: smtpPort === 465,
        updatedAt: new Date().toISOString(),
      };
      saveUsers(users);
      sendJson(res, 200, { ok: true, user: summarizeUserSelf({ ...reqUser, email: userEmail }) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/email/send") {
      if (!reqUser) {
        sendJson(res, 401, { error: "Sign in required." });
        return;
      }
      const body = await readBody(req);
      const kind = String(body.kind || "pdf").trim();
      const rawTo = String(body.to || "").trim();
      const toList = rawTo.split(/[;,\s]+/).map((s) => s.trim()).filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
      if (!toList.length) {
        sendJson(res, 400, { error: "Enter at least one valid recipient email address." });
        return;
      }
      const cfg = getEmailSendConfigForUser(reqUser);
      if (!cfg) {
        sendJson(res, 400, { error: "Email sending is not configured yet. Paste your Resend API key in the Email modal." });
        return;
      }
      let subject = String(body.subject || "").trim();
      let text = String(body.body || body.note || "").trim();
      let attachment = null;
      if (kind === "pdf") {
        const chatId = String(body.chatId || "").trim();
        const guestId = String(body.guestId || "").trim();
        const msgId = String(body.msgId || "").trim();
        const msgIndex = Number.isInteger(body.msgIndex) ? body.msgIndex : -1;
        const peerIndex = Number.isInteger(body.peerIndex) ? body.peerIndex : -1;
        const includePanelists = peerIndex >= 0 ? false : Boolean(body.includePanelists);
        const clientPdfBuf = decodeClientPdfBase64(body.pdfBase64);
        const found = findMessageForExport(chatId, msgId, msgIndex, reqUser, peerIndex, {
          guestId,
          title: body.title || subject,
          msgSnapshot: body.msgSnapshot,
          userMsgSnapshot: body.userMsgSnapshot,
        });
        if (!found && !clientPdfBuf) {
          sendJson(res, 404, { error: "Response not found." });
          return;
        }
        const emailStyleOpts = {
          font: String((body.styleOpts && body.styleOpts.font) || "").trim(),
          spacing: String((body.styleOpts && body.styleOpts.spacing) || "").trim(),
          justify: String((body.styleOpts && body.styleOpts.justify) || "").trim(),
          scale: String((body.styleOpts && body.styleOpts.scale) || "").trim(),
        };
        const pdfBuf = clientPdfBuf || generatePdfBuffer(found.chat, found.msg, found.userMsg, includePanelists, emailStyleOpts);
        const rawFname = String(body.fileName || "").trim();
        const filename = found
          ? slugifyFilename(found.peerLabel ? `${found.chat.title} - ${found.peerLabel}` : found.chat.title)
          : slugifyFilename(rawFname.replace(/\.pdf$/i, "") || subject || "Response");
        attachment = { filename, contentType: "application/pdf", buffer: pdfBuf };
        if (!subject) subject = (found && found.chat && found.chat.title) || "Model Collab Studio Response";
        subject = capPrintTitle(subject, 180);
        if (!text) text = `Please see the attached PDF (${filename}).`;
      } else if (kind === "media") {
        const mediaUrl = String(body.mediaUrl || "").trim();
        const rawTitle = String(body.mediaTitle || "Model_Collab_Media").replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 64) || "Model_Collab_Media";
        let buf = null;
        let contentType = "application/octet-stream";
        let filename = rawTitle;
        if (mediaUrl.startsWith("/api/generated/")) {
          const safeName = path.basename(mediaUrl.slice("/api/generated/".length));
          const src = path.join(GENERATED_DIR, safeName);
          if (!fs.existsSync(src)) { sendJson(res, 404, { error: "Media file not found." }); return; }
          buf = fs.readFileSync(src);
          const ext = (path.extname(safeName) || ".png").toLowerCase();
          filename = rawTitle.toLowerCase().endsWith(ext) ? rawTitle : `${rawTitle}${ext}`;
          contentType = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : ext === ".mp4" ? "video/mp4" : ext === ".webm" ? "video/webm" : "image/png";
        } else if (/^https:\/\//i.test(mediaUrl)) {
          const resp = await fetch(mediaUrl, { headers: { "User-Agent": "ModelCollabStudio/4.2" }, signal: AbortSignal.timeout(25000) }).catch(() => null);
          if (!resp || !resp.ok) { sendJson(res, 502, { error: "Could not download media for emailing." }); return; }
          const ct = (resp.headers.get("content-type") || "image/png").split(";")[0].trim().toLowerCase();
          const ext = ct.includes("mp4") ? ".mp4" : ct.includes("webm") ? ".webm" : ct.includes("jpeg") ? ".jpg" : ct.includes("webp") ? ".webp" : ".png";
          filename = rawTitle.toLowerCase().endsWith(ext) ? rawTitle : `${rawTitle}${ext}`;
          contentType = ct || "image/png";
          buf = Buffer.from(await resp.arrayBuffer());
        } else {
          sendJson(res, 400, { error: "Unsupported media URL." });
          return;
        }
        attachment = { filename, contentType, buffer: buf };
        if (!subject) subject = String(body.mediaTitle || "Model Collab Studio Media").trim();
        if (!text) text = `Please see the attached file (${filename}).`;
      } else {
        if (!subject) {
          subject = kind === "welcome_info"
            ? "Explore Model Collab Studio — Overview & Narrated Film"
            : "Model Collab Invitation";
        }
        if (!text) {
          sendJson(res, 400, { error: "Email message body is required." });
          return;
        }
      }
      const senderName = String(reqUser.name || "").replace(/[\r\n"]/g, "").trim();
      try {
        const result = await sendDirectEmail(cfg, { senderName, toList, subject, text, attachment });
        let markedInvited = false;
        let welcomeInvitesOut = undefined;
        if (kind === "invite" && body.guestId) {
          const users = loadUsers();
          const g = users.guests.find((x) => x.id === String(body.guestId));
          const canMark = g && (reqUser.role === "host" || (g.invitedByGuestId && g.invitedByGuestId === reqUser.id));
          if (canMark) {
            const nowIso = new Date().toISOString();
            if (!g.inviteEmailSentAt) markedInvited = true;
            g.inviteEmailSentAt = g.inviteEmailSentAt || nowIso;
            g.updatedAt = nowIso;
            saveUsers(users);
          }
        } else if (kind === "welcome_info") {
          const users = loadUsers();
          recordWelcomeInvites(users, reqUser, {
            emails: toList,
            name: body.recipientName || "",
            note: body.personalNote || "",
            via: "email",
          });
          saveUsers(users);
          welcomeInvitesOut = listWelcomeInvitesForUser(users, reqUser);
        }
        sendJson(res, 200, {
          ok: true,
          sentFrom: result.sentFrom,
          to: toList,
          filename: attachment ? attachment.filename : "",
          markedInvited,
          ...(welcomeInvitesOut ? { welcomeInvites: welcomeInvitesOut } : {}),
        });
      } catch (err) {
        sendJson(res, 502, { error: err instanceof Error ? err.message : "Could not send email." });
      }
      return;
    }

    if ((req.method === "OPTIONS" || req.method === "POST") && url.pathname === "/api/share-mac") {
      const remote = req.socket?.remoteAddress || "";
      const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      const reqOrigin = String(req.headers.origin || "");
      const allowedOrigin = (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin) || /^https:\/\/(www\.)?modelcollabstudio\.com$/i.test(reqOrigin)) ? reqOrigin : "";
      const corsHeaders = allowedOrigin ? {
        "Access-Control-Allow-Origin": allowedOrigin,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Private-Network": "true",
      } : {};
      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }
      const sendMacJson = (code, payload) => {
        res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders });
        res.end(JSON.stringify(payload));
      };
      if (!isLoopback) {
        sendMacJson(403, { error: "Local share helper is only available in the Local Version." });
        return;
      }
      const body = await readBody(req);
      const kind = String(body.kind || "pdf").trim();
      const target = String(body.target || "mail");
      const users = loadUsers();
      const fromEmail = String(body.fromEmail || (reqUser ? (reqUser.role === "host" ? resolveHostSignedInEmail(users) : reqUser.email) : "")).trim();
      const toEmail = String(body.to || "").trim();
      if (kind === "invite" && target === "mail") {
        const subject = String(body.subject || "Model Collab Invitation").trim();
        const bodyText = String(body.body || "").trim();
        const ok = openMacMailCompose({ fromEmail, toEmail, subject, bodyText, attachmentPath: "" });
        sendMacJson(200, { ok: true, target: "mail", usedFrom: ok ? fromEmail : "" });
        return;
      }
      const chatId = String(body.chatId || "").trim();
      const guestId = String(body.guestId || "").trim();
      const msgId = String(body.msgId || "").trim();
      const msgIndex = Number.isInteger(body.msgIndex) ? body.msgIndex : -1;
      const peerIndex = Number.isInteger(body.peerIndex) ? body.peerIndex : -1;
      const includePanelists = peerIndex >= 0 ? false : Boolean(body.includePanelists);
      const clientPdfBuf = decodeClientPdfBase64(body.pdfBase64);
      const found = findMessageForExport(chatId, msgId, msgIndex, reqUser, peerIndex, {
        guestId,
        title: body.title || body.subject,
        msgSnapshot: body.msgSnapshot,
        userMsgSnapshot: body.userMsgSnapshot,
      });
      if (!found && !clientPdfBuf) {
        sendMacJson(404, { error: "Response not found." });
        return;
      }
      const macStyleOpts = {
        font: String((body.styleOpts && body.styleOpts.font) || "").trim(),
        spacing: String((body.styleOpts && body.styleOpts.spacing) || "").trim(),
        justify: String((body.styleOpts && body.styleOpts.justify) || "").trim(),
        scale: String((body.styleOpts && body.styleOpts.scale) || "").trim(),
      };
      const pdfBuf = clientPdfBuf || generatePdfBuffer(found.chat, found.msg, found.userMsg, includePanelists, macStyleOpts);
      const rawFname = String(body.fileName || "").trim();
      const filename = found
        ? slugifyFilename(found.peerLabel ? `${found.chat.title} - ${found.peerLabel}` : found.chat.title)
        : slugifyFilename(rawFname.replace(/\.pdf$/i, "") || body.title || "Response");
      let outPath = path.join(os.tmpdir(), filename);
      const downloadsDir = path.join(os.homedir(), "Downloads");
      let savedToDownloads = false;
      try {
        if (fs.existsSync(downloadsDir)) {
          outPath = path.join(downloadsDir, filename);
          savedToDownloads = true;
        }
      } catch {}
      fs.writeFileSync(outPath, pdfBuf);
      if (target === "mail") {
        const subject = capPrintTitle(String(body.subject || (found && found.chat && found.chat.title) || "Model Collab Studio Response").trim(), 180);
        const bodyText = String(body.note || "").trim() || `Please see the attached PDF (${filename}).`;
        if (IS_MAC) {
          const ok = openMacMailCompose({ fromEmail, toEmail, subject, bodyText, attachmentPath: outPath });
          if (!ok) {
            spawn("/usr/bin/open", ["-a", "Mail", outPath], { detached: true, stdio: "ignore" }).unref();
          }
          sendMacJson(200, { ok: true, target: "mail", filename, usedFrom: ok ? fromEmail : "", savedToDownloads });
          return;
        }
        const mailtoUrl = `mailto:${encodeURIComponent(toEmail || "")}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(bodyText)}`;
        if (IS_WIN) {
          spawn("explorer.exe", [`/select,${outPath}`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
          spawn("cmd", ["/c", "start", "", mailtoUrl], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        } else {
          spawn("xdg-open", [mailtoUrl], { detached: true, stdio: "ignore" }).unref();
        }
        sendMacJson(200, { ok: true, target: "mail", filename, usedFrom: "", savedToDownloads });
        return;
      }
      if (target === "messages") {
        if (IS_MAC) {
          const safePath = outPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          spawnSync("/usr/bin/osascript", ["-e", `set the clipboard to POSIX file "${safePath}"`], { timeout: 5000 });
          spawn("/usr/bin/open", ["-a", "Messages"], { detached: true, stdio: "ignore" }).unref();
        } else if (IS_WIN) {
          spawn("explorer.exe", [`/select,${outPath}`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        } else {
          spawn("xdg-open", [path.dirname(outPath)], { detached: true, stdio: "ignore" }).unref();
        }
        sendMacJson(200, { ok: true, target: "messages", filename, savedToDownloads });
        return;
      }
      sendMacJson(400, { error: "Unsupported share target." });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/share-media-mac") {
      const remote = req.socket?.remoteAddress || "";
      const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      if (!isLoopback) {
        sendJson(res, 403, { error: "Local share helper is only available in the Local Version." });
        return;
      }
      const body = await readBody(req);
      const mediaUrl = String(body.url || "").trim();
      const title = String(body.title || "Model_Collab_Media").replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 64) || "Model_Collab_Media";
      const target = String(body.target || "mail");
      let outPath = "";
      let filename = "";
      if (mediaUrl.startsWith("/api/generated/")) {
        const safeName = path.basename(mediaUrl.slice("/api/generated/".length));
        const src = path.join(GENERATED_DIR, safeName);
        if (!fs.existsSync(src)) { sendJson(res, 404, { error: "Media file not found." }); return; }
        const ext = path.extname(safeName) || ".png";
        filename = title.toLowerCase().endsWith(ext.toLowerCase()) ? title : `${title}${ext}`;
        outPath = path.join(os.tmpdir(), filename);
        fs.copyFileSync(src, outPath);
      } else if (/^https:\/\//i.test(mediaUrl)) {
        const resp = await fetch(mediaUrl, { headers: { "User-Agent": "ModelCollabStudio/4.2" }, signal: AbortSignal.timeout(25000) }).catch(() => null);
        if (!resp || !resp.ok) { sendJson(res, 502, { error: "Could not download media for sharing." }); return; }
        const ct = (resp.headers.get("content-type") || "").toLowerCase();
        const ext = ct.includes("mp4") ? ".mp4" : ct.includes("webm") ? ".webm" : ct.includes("jpeg") ? ".jpg" : ct.includes("webp") ? ".webp" : ".png";
        filename = title.toLowerCase().endsWith(ext) ? title : `${title}${ext}`;
        outPath = path.join(os.tmpdir(), filename);
        fs.writeFileSync(outPath, Buffer.from(await resp.arrayBuffer()));
      } else {
        sendJson(res, 400, { error: "Unsupported media URL." });
        return;
      }
      if (target === "mail") {
        if (IS_MAC) {
          spawn("/usr/bin/open", ["-a", "Mail", outPath], { detached: true, stdio: "ignore" }).unref();
        } else if (IS_WIN) {
          spawn("explorer.exe", [`/select,${outPath}`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        } else {
          spawn("xdg-open", [outPath], { detached: true, stdio: "ignore" }).unref();
        }
        sendJson(res, 200, { ok: true, target: "mail", filename });
        return;
      }
      if (target === "messages") {
        if (IS_MAC) {
          const safePath = outPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          spawnSync("/usr/bin/osascript", ["-e", `set the clipboard to POSIX file "${safePath}"`], { timeout: 5000 });
          spawn("/usr/bin/open", ["-a", "Messages"], { detached: true, stdio: "ignore" }).unref();
        } else if (IS_WIN) {
          spawn("explorer.exe", [`/select,${outPath}`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        } else {
          spawn("xdg-open", [path.dirname(outPath)], { detached: true, stdio: "ignore" }).unref();
        }
        sendJson(res, 200, { ok: true, target: "messages", filename });
        return;
      }
      sendJson(res, 400, { error: "Unsupported share target." });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    } else {
      res.end();
    }
  }
});

// Eliminate Node HTTP server default 5-minute requestTimeout so Exhaustive (and long Auto) runs are never cut off
server.requestTimeout = 0;
server.timeout = 0;
server.headersTimeout = 0;

let listenRetries = 0;
let probingExistingInstance = false;
server.on("error", (err) => {
  const isInternalRestart = process.env.MCS_INTERNAL_RESTART === "1";
  if (err && err.code === "EADDRINUSE") {
    if (listenRetries < 4 || (isInternalRestart && listenRetries < 20)) {
      listenRetries += 1;
      setTimeout(() => server.listen(PORT, "0.0.0.0"), 250);
      return;
    }
    if (!CLOUD_MODE && !isInternalRestart && !probingExistingInstance) {
      probingExistingInstance = true;
      const probe = http.get(
        { host: "127.0.0.1", port: PORT, path: "/api/health", timeout: 1200 },
        (probeRes) => {
          let raw = "";
          probeRes.on("data", (c) => { raw += c; });
          probeRes.on("end", () => {
            if (probeRes.statusCode === 200 && raw.includes('"ok":true')) {
              const localUrl = `http://localhost:${PORT}`;
              console.log(`\n  Model Collab Studio is already running at ${localUrl} — opening browser...\n`);
              try {
                if (process.platform === "darwin") {
                  spawn("/usr/bin/open", [localUrl], { detached: true, stdio: "ignore" }).unref();
                } else if (process.platform === "win32") {
                  spawn("cmd", ["/c", "start", "", localUrl], { detached: true, stdio: "ignore" }).unref();
                } else {
                  spawn("xdg-open", [localUrl], { detached: true, stdio: "ignore" }).unref();
                }
              } catch {}
              setTimeout(() => process.exit(0), 120);
              return;
            }
            probingExistingInstance = false;
            if (listenRetries < 20) {
              listenRetries += 1;
              setTimeout(() => server.listen(PORT, "0.0.0.0"), 250);
              return;
            }
            console.error("Server error:", err);
            process.exit(1);
          });
        }
      );
      probe.on("error", () => {
        probingExistingInstance = false;
        if (listenRetries < 20) {
          listenRetries += 1;
          setTimeout(() => server.listen(PORT, "0.0.0.0"), 250);
          return;
        }
        console.error("Server error:", err);
        process.exit(1);
      });
      probe.on("timeout", () => {
        try { probe.destroy(); } catch {}
      });
      return;
    }
    if (listenRetries < 20) {
      listenRetries += 1;
      setTimeout(() => server.listen(PORT, "0.0.0.0"), 250);
      return;
    }
  }
  console.error("Server error:", err);
  process.exit(1);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`\n  Model Collab Studio v${APP_VERSION} is running (auto-update enabled)!`);
  console.log(`  Defaults: Gemini = Carbon (Default Director) | ChatGPT = GPT-6.3 Astra | Claude = Fable 5.2`);
  console.log(`  On this Mac:  http://localhost:${PORT}`);
  const addrs = getNetworkAddresses();
  for (const a of addrs) {
    const tag = a.ip.startsWith("100.") ? " (Tailscale — use on your phone!)" : " (Local Wi-Fi)";
    console.log(`  Network URL:  http://${a.ip}:${PORT}${tag}`);
  }
  console.log(`\n  Engine will automatically reload itself whenever updated.\n`);
  if (!CLOUD_MODE) {
    setTimeout(() => runLocalCloudSync({ reason: "startup" }).catch(() => {}), 2000);
    setInterval(() => runLocalCloudSync({ reason: "interval" }).catch(() => {}), 30000).unref();
  }
});

// Automatically restart silently in the background whenever server.mjs is updated
let restarting = false;
let restartTimer = null;

function performRestart() {
  if (restarting) return;
  const check = spawnSync(process.execPath, ["--check", __filename], { stdio: "ignore" });
  if (check.status !== 0) return;
  restarting = true;
  pendingRestart = false;
  fs.unwatchFile(__filename);
  let spawned = false;
  const launchNext = () => {
    if (spawned) return;
    spawned = true;
    const child = spawn(process.execPath, [__filename], {
      cwd: ROOT_DIR,
      env: { ...process.env, MCS_INTERNAL_RESTART: "1" },
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    process.exit(0);
  };
  try {
    server.closeAllConnections?.();
  } catch {}
  server.close(launchNext);
  setTimeout(launchNext, 600);
}

const WELCOME_SAMPLE_ESSAY_GZIP_B64 = "H4sIAAAAAAACE6S9W48kSXYm9lcMyYeuckQmZ3ou3MkBNKiuru6umb4Uu4rTXCpfLNwtImzKwyzGzD2zorcE1OgG6G2x0w9aqedBwAILYiEJC2lFXbggwOmF3np+A+tB+hvCuZkd84hskqsHcroyPDzc7XLsnO985zv/7OKQ4v4wXVxfPHl1GK0P5iPnB7fduvT2zb/M5u2brweXpzT3k4/h7Zvfmbgx086Znc9TTEf4553Lk0vB7N1kD7tj9n02NuNVb998rf8aN+aQXHahd2/f/G5lbBjMlGzvzLTz2fjBWTPtUpy3O/O+S8kPFq+J086lfHWxuhh8cv0U08d27caL64sP3d4Hb/72r8xjm9YxmAfv8xUPL1YXLmd7fOGn0V1cX7zv896GafRhi8/2abyTS57P64mval//fXz3l/DuK/zSJ+3bPOO3oVd5OsE3+hh4wG6debSZXBr9xi1/6pPh5Mc69Wvd//+fm+JkxyejPWQ3fJIvrn/wk+/9+IffW11M7hXM92fByVzuY54M3Mf9enZh8nY0Nm3nvQtTNj6Y6Q7+6qbdZe/CNKejeRzD5IMLkx3NYefHmONhdzQeZt1OeFP4SnLmC14c5Srf2xEmffA0qoPLBz8546dsbm2ejA/wBTuawWe7Tc7hc6xMcnnKJgZjg5mDe2X3PrgBFtSv5sH37pp+9tezhRvDu3XvOR+2nbnz0850svK6K/M0+MnbyQ1mfTSf2DTpdY9vvHPm+z9593sZBxoetrej/5K+8HPb/3p2uazQcv2Pv5dp2vrkJ//ruQzwzcU9u+DmAoYi5E1MezeYGKY4xu1xZWCVzj5Pvs8r46Yd/u+0c/wxPNUhjn6i0dw52Irro8m7eEfr207mDv6fmp0pOTvh1sxu3Fy6Wz+4MK2M3+/dAMNB993EOQw4hnaEGbX9NNtxPOKbHFIc5n6Cd+hj6J0d3WAmtz/EZEf92HQvshL4kMmNeNN8dRNuwuXlJfzPH/2ReWbTZJ5em8cxOfP8GKady57G/TEsyZDnTJf+kfn+lfkCXqrO1SfOhgxv3myem/A0mL/91z+uiwDv98LvXWcefP8n7/7Jw5W6iQ0hzqF3ZLMmm1/CF625uVC27+bCPGh+5OEZUygTeGVe7Jx5ErajzzuaYnp7GNAQYUzinMej2fs8Ojv4sL1SD+ReHUbf+2k8muR+5fqJngztY9yYwe0j3FgsWbu3DrCJYoKpuoUrnE2jdwlMbHjpUjbZ7w/j0dylCL/6frK4ZA42we/FIBvi4xmsLlomXnh4+66OSWce3O18vzMZLPZkpmjylPzB2Dt7NLnfxdHCWjC275PDyYdrkuvjrUsmJr/1sMge7xKsGRvgxV3ysDMe4ozNubyjTXYc3Wg+dGlvg5lc2pvu0Xpt5848uLkYqnW/uYDXv7mYw+V69uOAf2om/JDiIWaXjTVdh5uVVuiUvLu1Y9fhGv0MHpIsnnd51W4MXP2HKZvRv3Smy/M6Txasywr/AZMG/+ky2ZyV6Wgf+enY0d7oIl7lb+FPZmdvndnZNDgwaj7AWKpdaqY0+7zPV+Y919s5O3PnaEaND9kPcoKGnUseDNtt7O16Hm06kkkqFhemfx4nGxytQFyce7C+ylTA863H2L+E7d+7jPNG+9/vYxrgiBj9rRvUjGWzSXFvaEVMu5hdHaQ7l1yZ7/FohmTvwlW7ac0YI2x3ehP+6mxHk93g92ip7mJ6CQtibfuXdzYNxVmQLThFMwdaXes47cgEtq+/t4PDM2Yc/davR4cvixf6yeRjntze4oIYj6YfYwa7vNlciQ16l/b2+95uQ8w+Xxs2MBnt1WTDVM7pm9Ce8LCYEhlssHFyXJ6ckUeT580G9ioOKazSTUxbN03wS3FDP9l15kH33PmQb13a4krbOT91D02KccJVZKzZWD/OycHQ7GKICYej69hS4cIfPPwYrtPu7Zuv4IIBNmRAw2fWbrpzLqCF8D2sKTzcJ+8yPYALA6zwNTxUpo2Lz9WZBzQ2foK1TAtxF5P/Es7nZNwtrmyeQ1o45c5wlJn5AOPazBafthuf8mQOo+3dwysDk/M05MnZAU13xmUCd6AH2NnDwYW8KkOtz+PkDg6cAViXbuODy/yt9dEcog846FM01uT5kNweT8GDSxOafHrrt2++gtfODgwd2PU4uJGnt14N8wEWbXR4AR4gfu+uTdfR5oJlM3UdvVBnug6W2ofJuZfm8Ti7667TVgyerexMuuouJjjBkykGCQc6s9vYxTl7ix6QgW0cbDrSN8tnZu9gCcfgcMnu4t7huK7Ke6zgloPPh5gtzIjLk50cLhz0OmAaR5zCya7Ho7G31o94pZ3MzobhyjzTJ9Z4rD/us1mDmYWZZ7fNJvpsxbeuA5Bg4SX0aLpH4c7JBoDzoHpYD+Fxu7XL0+//VRj81pnltb3sW/WlK/MBbL1no50iDoRjr/SDmPaw7p0fYu5otT+C8ytOIw2ZC8OcYM3UOZgihBK9TZPLeA3a9t6lCUKuro9bP8UO7/WR27oRr3m0znGcJ2eeH3zy0wru0k1pHo9m7WieMp255LalacdDvirPMLKzWHw8/PIGfC0b4Og4wBEUtmZrv3RXdc39ch63NoFFAysMCxWcJ1h/X3g4dshIb5LdOzDKK1zHMHvJDXMPPiHsl9EHZ5OhuKLH9U4vHgO8uBvMzUWId/nq5gKNKrouPpu9S/Cglj4GJxnNM7hOZoxh69JPyQjME5g2cBfPXDqZo5uuzJNbF7SLAfPoJwxW8JDBY8yiLxDm0ONwZrCD1hzQ18CjZ5Pil2ADaYvySImdv7TT5UcwzLf5yjzpYT/43rxgt9hPRxi4F+B+w1CX8+Jk3cHxeutHt3XZdCVggbvDtkF7/8uY4L/F1Iu5dpPtd26gGAF8LbDrMr0UDfkcR4x5yO8Ak4UHZdcl9EBdzpdTrL/0F7P+oZWJc8LjH12KQ7I9/8h+71JG1xbM251bo1mLccxoMvC3aBHexTQO6NNKKGC+iCm7FZy8fdwfRocLdO8zR7Uum928R8fQ5wmH6EHXvW8znC7dwytD/4nz7eBlrOHBr3uvLjYfeNHDoP8UfhRvm8sR1HVOJm+qk9d1K1gJB8dxEO43mMKbizhP6HzRAXdzgdOR4l0gDw5/TTwyWNywMbd2K2dz9hNFqxzR0Wjh6tjBUTZF9HJ4mR9izn7tRzwfV2QnKSKFJTCHvYWzDQ1tOWQ3puvwhLqke10Ozk47dHBxq6d52sFS/LPA4Rw4WrjNdy7wSm139aFgEBN+Oe+SDy8zvTA51r74yAmwGFhZb998tbdTjyELzRGG9WQmeFPRn/H83mysT1mHRABIOD5Q1X3xu/NBvPnBuQOEOvBk16az4ze/nXYODpYHs37DhzDgJh5cQIcqmX50Fm22D3zM0LkOy9LRu916d2diALuUCZFqZwTPK3Bs6XL1a8V3/AH5jh/byaX6btfmszDFyxclun/h+l1QkX73JDm/DT53NwERHvLhfuF2yeEBNs0p4EG3YSTiB4BE1MHLO7+ZxJkMdjx+Ca/Ke2eKJtiUyDaRc6gi2oWnuXW5h+GZHOy+D6pTWpZKMdGEN4htbWPUvc+Tfelg7eIJC1NQDsiVWc8TfAvviUch7CiKOueEEcG4uZThBrQqw2beJgv+kHizk0Yf3CH2O4ReqjMJ83bEuVHYDwRbfuMZC7Cp3/nJ9bj/4uas+wjeB7rTl4LPdN01xhJtoCW+ZUHc5uBvXcoEh3k8ZO04ysJ7IFgCuRjbBNsddiLaJLYf5I+u+FSFuHAgD/poHsjTvH3z1d3O4Xpt/ZQ/C/sIZ98ncAyQc65i9g5uBz/hO3T4PvVu+jL3O/ruF34cYeU8i3cusQP+AlyCKdlfIf56NP087n2wk0MQsevA5U0QucvqBkf3BZteWzzi5G7hHcNWLWDwEmGYXQCXQ1bkhzAb4wiH0+lRup8n/mnajPQx+6I09eZTCxO7giel/0DMCg8cngWbHGEaBxhZ8CRoj/mE1mrG6ZdgSU5WAg2ryew6OTIu4enSrcPHf8/hn/EQTy7HOUEQnT1HeQHfGp353o4Qd9FJ4V5NePjKqREPk9/7L/HTCg/YcDR3fhw382jsBKcZGlt0dn89u3RzcSYG4ti7zBBFhwmQZXgMOmAYUBhbI2bs2oYBEB673SaXM3zp5gKWVh/3hMr4YDb2NiY8ln7p0p0PwwwA7QMLM3RrR5chRDY3FyXWvcVHhbD1Dkd5azbJMTqE+Eeu/lS1k+IWHYPd+54DTdhfBzihkmcsTmw9LxrBCZVlWTswZsYHGHXfYzwzxS1up2LWf3glWPA1RQ0troHOf4XpY7gJn0Y46AjF8rQZrs0XOz86Q9E3gwtgUBsIgcbevbL9ZEbIgZiu+w50uevMHTqa6P9ghCoAx3kwu7yJQcBhwJ/DoLLrhuYlcAkPv//L5m8PDSVo6JC0DfLJyR4CuwtG/x0pEDr7GOKzfYo5g0k3ow3D3qaXgLj/iZmSjxiHx/gS4rLPNubDZPd7S9YTkLfnB+f6Hd7u2c6FuHfBCgj3BaB/PO/vVxzkIU6ujIV7dbBgfNuHFRexwv3k9JmtC675O7phY9xGBIB83sPgwciu3ejdhrwaiOf4DLWh38VUvEQw7gAI+d7DOk6CQRKghu6Lg6QJQy/dAYCe5U+V0AKeZvQIDWcaGAwD7mgg6MXBN/xl9L3DiEbG6MFHc84ujSs6tFfm8wh/sPND8BgX8XL3bGfdkOaMKDHgf/wLFK51h51Ne/syBtisCNbBUTYcObfhcwwPYevIb+Dfn9s5Z7TUchJPO8aeE9svZ/IhvnTB3OLz22wOcHjjIMrGuIaB3bHHF4ODD2EwLASyfEP4OffqgKYMUFPn9maDByyYhzhD8MCQAIXWaH6/qO/Ywzm6rR7QgCDK4JK/tZis6zrwXEd0hLuOFsGQ0FNDAB3dNQBm7TztYroyTzDnBbd/MuwBJOH5wPE+8MrGVS+ODj4ehOYQcucekg7gNa/KLgeUjb1qPN0oW8XLg/1ysL8bk/0Ii8+HAA4lLZzBHRzsixgwipzA9SDLsIuIu2NCBG/6qzlPlxAClUWaorrehsn3/lCdULweo6CHV+YZRvkEYfRH2iHGj+MMU/NTE2IoU0tHvZ/miV0tCS5wNDGLgng5B0Ad7Pnf/2Vi6B4+fwEJacmwQjzlJYKXVEkMZSHi0MMdcQ3CMNYUmMl+GzIh+yEaCoxunaBx6OVuZgZZMbCQOLQCsuy0U7iB96tzB1YdnKJuUO8Ag9nH/ZrWyc3FFPluNxf4SvQXt3FpdXNBEJuVue1sB0iC6ycMIvGR4IwUywBQSjrCIWrRvy5jThPiNhtHqUH4RxhGiM8YD+g6zPPnrmsh1TXOjaNNkK/MB3OCV91H2OPgc4AfA++N4P+Anij8Ex03uANYTbhootByAhca8YT9DPhwzBmeout8ncoCcvf2YHvwlado1q7gwHLW1EACIAT3ipPhEBass+BZsD9LIgtNCGa2THL0XYr4cNz6GDgHQfbevnQYX+7n4Hs6ECmgHJ15QA/DT/yQLz6g6WshtJXZzJiqiGFKcYR8bDlJ9nI/CffnFFrH+tHWAh5iPvJ7uC2uciFeqIhbY657+AYlAygtnCx6xzw29/giV+Y9fkZLbtzNBZg1sAC9LMSbCx/KH2F5Aowr+aabC4a4m0BevniLeOXNBWRs+peXiEY+kPMXn41fi86mm4vPAFPGHYHewje/vbnoHgoMQyelmKKbi62FRenDlh4KQE00o2VPETSOKWLntw4coX5nwU135O0Wz3TVpHl3fo0GHsgNfoBkV4h5suPWW179+LopzQdE7nChYdwt74M2Cw5XWyEwPPDYOcB8K+Y12abR5RSoFwALcNOopg7SezZsZ7sFXJ9AjwAWGNFQM8QZFinhhsw2gLAtAQqz8y5h3AzpIZn+P+Yts+Kj44/FqOAzQTIBMjlZM0dUBnDj3Thg0oL8PxhVJEXY8bLSIBiIhkuO8AXY9js7cxhNGAbgoZAyiBtIc7/CpAKMB/zudhczeK6DzzDe9DDtUUiPu8j9dnBWebC9fLRBfr5PcFJh6Ll3XUleFHtvs5nDIcUt+qowmoPbo5OZcLHBoIYWGcsaGpPY40dX5r0U7eASHFwUesPIw5M8kUTEY0xxQ/4YovSWn1KM+BoOkB18lczfIebpzqaG3xNqrEuOPqC41+IxPoH1MbvRfOxufbDZPHiCzBV42Q8wX1fyPkd0GR8BvYdNjMAdBnlL/kunsY4pArqTDzhQFYGkMfWIAvY+A3Z8tzsacKyTsy8Jkqsbjmxx121sX6g5n8Fgd53pgQQywTGACWIZeJrAQ3I7F8jZIKiaporXIOzeQwwMBR5lAGHHJIQB0KSXcAEObNvvUgx0FFnmwMUNGEVKglAqrezpkna4oJH+yIZ8+aGLaWs+tIPdu2QefOTS3gU3A2eIRrenVUo4Hxo+ZjIVZMxPCA85/hnKJPlg4DYFaCsrRNBugQcfdHc+vZzDtsKCo8cl9J67m3OeEKYHeANcHc1kQSyVo54zNodChEOCIAC2vUDo5fPkgrvLDLsXt4n3KpwWcTs7MXcw4+gpwggzMg6OyANgyETKFEMyy+7jnM33f/JPvm8GtwYoGpePnIcUJTGSdnOxjXFAhIVIB5CIhNEDXMVm4E2UDxk2eciH8Id+HDHgHt38pTMPHm02HgPiW6ciUJzBzx1EHDRkd7sIRiLZva20Mhcw363OXEilPbbjSG+Fh7qcCPUqb8OqPkBXfxWH7HN3cJPneN5OkwUaCAZW85qSxhK8Vz+VMgM+CoIKWWIh38Dvi+9bdnncmFufmBGzMoCUeiI9Mei9doQbyai54CxB4s9cYgjhFq9+Ns6Jb4MsL8Y9YQC77hNYkJC1nXs7jxBnlbUPJoZzB5CVAp9hlJQC+d4P9nageCm7V/KoPBKwmB9yFg9OMnKIkR1Hjg8go5cvQ7wb3bB1PzVd9/N5gAX13jyNaHPsYHF/4gIDP1Y5qZjYBQID/N8WE93geDtL+W7MLHF8J/FEE0Ikt50p3Zdj79FGyazCo5iP596Zp8lvbbJwNjLk5LLROAWB24edHVv0YqUoJnub+xkyvchPG/Hl5wAYOial9/jmzobLj+fefGpDDz+XMG2ssDttKQ8yoeYBJ69gI3YPf8rna7nbJzZR/DiC+bJb3ir6eGuAeRjU0a9dgs2t/ohZNmu6D+OA+W2I7pk7Cgy3EUzI5x48usF8HhOEEPwoH3obgje/tNPk9xGieEa8XItwcjpw8peaReYhREl2C2sZBht9yTtnXwoKAUQEPF27X7ij+YwIY0yjw1gViUTXXXcTvn9lOmCsXe7iPm5dYET4WiWe31396HvfM0dcQ7BCFd8rIwAfwJfamc0IiDExsYgyeLeD/Nc2JkplkFFwilageN1f5bnHnOKzMU4+zBnGENhgwDj22dxcrN0xhoFGGJl5wW3J/gnR0EKc+2IX9zabR7+eyZmguyClruOQ0/bTCjP9p3lfduaRTlG++0yDJB0mAJE9umRU7o/TDqO78n7ATHPC2JjQmL97BTSncXPJsR6bz0+rbbru2PViV/Hnv//rtHXBfGTXwCzIFGNxUnO0fo+bYRwrxFdcTUhEqEhLR1k95tnwxKyW0XGwNfi+oK+YyMiKOKw3SqagP5Tvc8bpLF33KaDV4Dc/sf3OPCNWgHn01DyHMxD5uhXNlo8/IU5U3ll2uFV+TrnVM9LPVd7NriMELw5+CgF8iz4GeefBgT/AOEZxTtE2HoAHcevMiMyvgxvsllMakkrkkKgwQN3+sLPZ5yvTPQCI/tp84jM6Qnfor1cm0waJdEQhyZDlw0EeZsdEMUTZK8DgUoppZXKUL+2Bz4pPlwvlWaLjbKiqYWUej3Ye+CEf7+z04bMXVw87cf3pKvTrXkAytZQ+4J+euUTsj1v38CZ8Al40wXUIIQO7gEBjRu9w1UNghWdFjNMpOF+yEgyfdHzc+Rh8njqz9jbrJKmc9cyNA88cMW87TYAuVb+2B+ZrNvluZm6nmGQMAPJeoAWsQzheEvWPSxGuOhwPDC9WsAD6GQHb/A/h3sfNBJgn7B/w66eIiBSm1ySDIZlqu4ZDoaILJRodIPKAifzEpvWctmakZQu5CAg33rPZ9+ZZiuvR7amKozFCDTGZcp/ZdHe7Y8d4hzLTWNzg2HLSoudtW5HtrqOvFU/rDgn/mpeIlQYGAJxsEb+26AQ/6A7Rf/Pb7HNn/th0mAX85rfdQ0jTPjK9TQdcMMDTBf92YpiPQsw9FYOsx9kdkg9TYcj9MVikhyvY9geXYY1NkG0mtiSQEpC3Zs3GB593WNBBJQZoFUO8o6gk6/VLPHWE3u6CecDkwVPO3vtu7+e0JbsMlhzY3WQvCYZjDyAhfDvAzaZofmHDhF/fe2TOgfMatqa3k9tScI35gJAhBvJhmrmS5Rw5ALnItJjyvJdYtyPA0WdGHumV3dBdoZHUSXKyS5L21klvIblBjn4YXDCcX1+7KdkjpIc2JysIw1efSwK3+qy0ic37nz5S35PdmcD2Igwy2uAmMOa5twgr3oTnkBYcVuYpsXHRvgMJ587hqNI4gxepD6fBI2cZweNgul286/RCR/B2TSmjyYGHF4keV0D+EQubGooQsGCymI5DBBKccdNxT3MsS2CiB7iznNPqPnSjrdzpFeXkMJAs4WZvgX4C4VzeuRH2QKWm1GQxhvJAqWBAzEMYmG0PviwSbmhUEXOkIgbC6HJNuqLB+1KWid80aB0Cn5MlToWAgaszw4acJQQQAbToVzAxx808rrCKAiIx4Le9wpMWcEvaDcTeR3Yn8Tk+ILL+CuEJ8oykSO/mQuIMKs1D/HCwQO379ezB+GWHNqrrkFm/TvEllXiBk3mII3I/3qMDAQpUjubd731PyqfKlF4WLPqVh0TKYPLc984NGNaAk4wPgR4pujX4mA7R9pZwhN4Vnto3F8HCAtAlWPCI95S0rV1v943rpRM8CI/w7yLPxk7mT7GGLphPnB9hZcX5FWMLiC1SmIV36ojM9YEPfpoHoHK9+73v/fghBV1IcqPUucriDnG7t4wO0bok5IZKQRQ5SCj3HBQ6TlJidgMLOoTVr/OdSNB8eIVjQWhVOhrATJF8cuvM53wgw8UUjVx+BtUfcN/P5MBJrqBnd9FAunMENo4PYDrXMYVKEoAzFc9pWFj7A+zD62bgGMfr4jx1cqKfLg9xA6m4CKd6DygqF3KoGhaLyUKi+FjmVzMGbDOkAnZ2bz6yuDtr2d9J5j/G8RKJdOC3dZaSKJ1eGi1ZYoWefsHKhSdUGIO494p1A6v+K9rKyNSmx11kcAFSI7/IA0FozhgtjKMn74fI8zHA2Yd7tCuQMXmVRDGHWoRr8xQ5cQ4LlMyTPoa4J4P5GIDMyxeleOa95IetyzeB7gGFMeBBonMG1t5lzbq7xH0khxgfYZDC29pAFpFLc4QxZjHkAH88H3Q4cPC3kWlVO7/djfBT9PXk4AW3o5hMFxKVHzlz8OiHXTNVWz+Kgonw35/HOEEUzUODllMId5Qy3oyFwX5aHteUxMVgjnFukmwYY9jkKFGXHfr+QBhF04gMo4zBGe6JKaqvPri5aBAMSkCdK1igNaSzXJD3iRIDILyPaNyD7/CIBaN8BGsbK/dwEVB4hAxVLP6Fsjwcr89VruKlcweZU8KHM5WHcoHaBxAi7/Tx11AWJNqBeQ8FKD6bqUBKHTzMEJN5NMQU0N0DUAaBCZiDmwsBIsk2EgMNbagQB4RMzBG2e7WzM0LvsKNKLMR7VWgLX/hxk/xgnrtxtCnL78p4EZAg+Cg5PjcXnzCcgHU6/tYFYGYBUqLLdfd+KPXVthn/8ycTMOYccrSIInBAkNUZGOwsbldDTejAEjA7hYtAl7UhW48sEEKXwP/tVFGI3jJ4dIGRVdvmYI8Z8nuINyKERG52ZMwfliDm5KfLBvbX5aWEvNfjqaQ5F6AfRRA/j7tgHtvDDBRijc8TZxOdrjgscUD8oZuLAhXdXCCpEFIACH/BcCrr4wconAA6NJZVwR7N+3mLRgeB9ZpCg8XnA6UD8KUDOA+Y2MErcXjBfmMmh80xBfbaHv/pbLMHsxuADznQ1H/i+p0NmE6jRQEhnTPPCNc43gS+0RIjIYWHZWUjJrorJII1Q696R4kDC+Tkg+0xLCTnHDAKp2QBAL41eXKHy/XxEv6X8tWILIjJS0fIZY/V1CM9P08NlRuo6WW2W5sppEpagfWNldnAqXzf7fGspaKSpV2SYiKgSk1lt5U5g/rIvJJZMHd2fFkLQnr5zcPyN/Go6212goagixvMzkI9DHp3i8LzVSky5cotzgeSycdKFMj/ZcQyZyzNv7loKF5d9+jtm9++9/bNbx+Dq09MejfGAZPbYkzuyDZUX0Fym0B4o+9JJYxUBHFJDEOmP78yH1+ZR5DUDvy7TAYtzBu0XgwbCGKySIufq6Qhc6OSHNr0cCR9K2SVZ/nY72KxhM+S6+eUY6KDmqdLVcoD5relg7XrnvstMuQ+SG6GciaLhywcQ4XH3hAKCezp04y2C4wklJhuESJsXA68IRXz1tq47lPb76b0+3+1hfznS6krRJpVQpebFQQw/rBgOiFIxdlBALwwkSX9m+y8twa4uRhNYeTErB706PFst3iyq6SPFW4E8J3xfEG0BWNZKsVT9JhSN+7MAYZaqph4+BFKeSyUJQKuSrkLLtn2w6f7Wg1z1FOEJEcpqCBwoDUBgArMIxFetP9ih1ss4OJ0gaqXKcobVMH/azSXU2MukVCJ2Ysrhqp/gfx/YHVivKlMTX5JW7OvLwR8K1XbDhO3KBwxnZCrukrJG4olKlBPVwnbZwlgttoWxf9a1I7QpVikXylgEmVx5Rwy2gvjCyyCu9perUzDJCs/Wkl0t3b0wwpqJWu943iEl8d0IOKixAZPx5+aNI+Oh2e0d+WB+fuJmPajhDRESJqnWA8ewDDxkGHWzMNFguE5+Q9gDRWEna+LG2o+4hQ+fOGxgt856Mn1BlyFnecElI8B41FcgZW720Nu0wVMHUb2XW0YMCHY28FB+QCXR926BhNfHFFFoeQFaguFS4ED+XGvzdPMgPQ9qj7IJjNPwxAvn8xAKLMBcONbH+h99j8z3YNbb837zh2eO/cSUgG/9O5OXMDHEDXjED3eQamRW0o6fGJ33/zm+M1vgjXvzcOw83m/WoS2UESFPP0tcLELhn5GfuDmgpFgTJqjzbeqpomCVoiMfGD0DWJZuo7Q540lumjXtS9NnKhELjLM5kZcFEHkMpILJgkYMVKIBzAiD5DgusaIiCPCPs4J0QFmPx5SBDhAaoP4mAIJmKyxZDKD79uISzGONrFhexpOR3pluuP//S9AiuT/+fq/WXFigerTscp5ZwFR/GMdr2E8cff7/7MzD/7f//J/WGEBc7jkC5kuh9clQgTAcktJQOHYwSOsqYyfiGzFr1kUjGHB9BFvtp+5kJXqFHBhH+IIhXc4Ox/b+CWllaBq6Gh281obLNwjcfSQ0XFuLJQ2O/LJwUtrMt1/+O/+w78JRzt985uukHF+cYxTNM/7XYwjjOanZI5ha+6BGROCtwJ8nGj3QCX/aYHHp9/8ZvvNb9Kv5kAHxyff/GbYHe3ev6zr3IhAjBtMl2/tevfNb26hLpRUVqi8eKpcCrT3Cc7Ivozpw5Uy8Iw/EF+7JNaYCozG+EF3SHb65t9MR5vtfp4O3/xmsB0vS8jyiuGHY7t/KZUeYtZpAsGecBKeN+PP7cHi5u46PZbkkkFdYYiku/AL53/lzaeQ1p4sJAq/kuLjasMKEgfYWE1Gi+2S8LuBCcrqBiawRkat6QiyvHWd4VgTHdAHkPxccHDBd15ppjgzsyYMAsFxohQGkt4fVoyurC5YnJ5u3/2H/74stIcVRLfBdALytQ9U/C0aZPh9+rukVBSSB2iUZ8ANxl90M1asgFNPdRLFuqWwF2HHmnqP4IeV6IHL591SVeYxpoAT6BQ85qG/BtvDJ99jOOmRI0XlCVzpQL/2eUSMlWgffFJ8mCKeEo8AGhwg7za4/TFPfnNEpxDoD/oEBE2FsfiMGRLMoN9A2jotERy4E1wfNkSo6SMot6mMrQckxlWuCvb4iaM6gB6R3owx/adRgPi5qCZQ7sGavI9QJbS2E5R72MylESr/E2tZCy7R3LqTBG/eugSciOvFuRfXmSt90IlQOkecTqVUzeo82bupKyw8a80cpyIasmcdk+g7yC/fJ4/4FcetyUFaDQ9e1otSRp55DzSlHooBFPpKpQW42qS88cr8U3DTbLJDfCWH6h2U+j/aO/gWrdZyEvNxTvXt4FwmCBcbkJEZpb6ZRzxr4LzFw6/FwrEQVOr+YSos+o/ipo4OkjU5pxgBxYe8o+MQm7zol55Ij5gi5d0UezeAL4t1ZGc9NNIZzG5QeFbdWM93doh3WMUmSS+AzjlwDs6Cifz1bAHAAqbbYu0oLaW2ghFXKCQ3mHOTKyf1PbT5wDLBysXuynzk8zJrRXmYCUMjIGWMCP2XcuBbojeoYx8gA84DH+b16HtKFhC9Ju8jPgflPqSK+O2brw7WJy5sI4Z9DFj9AD+rSDrizGESGpyPlx0eiT3mHOhXiBfIkg9I9RkQ9tEBH/t39fdA6TFPQC5DbrWfRBviU+FBPY/sA19VOtu9+DAJDsyJUAUqhTTulUvAEceDSiCLQpLw2xCTQPJ1AQmDVpJkOyq0UGJzPNoYEG5i6kCkFM5niD/yxfV/+s8uRpYqZZD0b//KfICr/EdX716sLlJE2dGMSXSbjqATWjU7f/KTd7/3wyLZ+Uf1yd4BHt37jTqhrKz7ogsKr0RCcaltiJgUyWj9RyknQkZYayequ/9jdBNZCAgrjlkbEXP8iFZkTgpAfg/3FJGKrxcKb8AlAo+btPRgR+w49YEMjwJTCU+x4MAr4fWuqmIWvH1R7jvVzqSznbTycLAatbx7xfHckSTxiMrEanhqOqEGk9Xw5gNmqAGyZx08pB4VllGpa8wANQO502BpGwgm+Enqp1fEjpNVi3V0Sh9xVQQ9YWCECMM6ByRMgK7Ki7toNs7SLxOVB40EptynXUFXN3Ec4x1VhlzCKT8RVlMkFmEk79w4Cu5Gu/gKDvwdiaOh9iiLUlKuDU4qZHE26baNFq0ojB7r96S9IGKTcKATBf2c2mQ7+FQUi6bAqnWFhwtVhwhMg3ZVawTWlw0OVgL6iXCGxAPHSKCt4zAOA0ElJYRrSyDL09AK493BrphHYLZkQu3ALxe/c01blYmVSICIoZTWrHOPFbRUjVgIJZvkMjLI0sREASsSi5dEw6MnYC9VnNShSh+uhb59UFZGG6nt7HHnUVL+OwQPdzavSmV1iBNROUD1jGsroNyCfs6TbkImw9FK6a10zS8dqf04O+E8KZE8UZx7gDddNcRhritaauRVabx3slL1S6yAxwB/I30nV7Nc3ggk7aJ095Lq87TE3aFReD6VuvPTidodlQM2JnBlTghmPCAvWEp18Nt9XTeeVzsz7ZB01GrIiWYc6sRd09XFzJxNSCN3/7zm3kPmjd06EsNEpRUyGcViwImDZy2dFEhwU6pW5cBARURMCiMHAZily3OL3rru46KEIE46CsddV3Uc1kiC7QNPQSkZpWEHknWrKhtKknwQIso4HsBn1sJiwEWhxxAZQS8lNaQoSfOwZvEWz+ay4LHwk2xdqn3U06dW/Xm5uO4hHZMURJCKMGnGiZc5soSBCqgS12T6hcqkBsY3ikF4ZbonSPokcGsf02H3zW+7apeKKC05CXuslobiAkISMSqAdEClh54hhvpATMMyIKAYiCOCuTyud8OVsdCOK+F9ISjtCpGW97MHTiFZ8DwlN+EIxRmO+vEO8tukzEaV3+AawtNUlbsR8p+UkCkicKz8hiKNQPVyzM8yp8JsvEH56WzyWZ/wxGofLY4ei8JhHhfvD28GV3Eh7pV5oevS4LTJbrx1uXF5OKeNa4JmuVDn1TfUMuYlR6StsM0yCagFt4UZS67cwg0wC0/VOl2qxxFZkbkeJOtmilAcKQlw4paIBP9IsTjkZxeNCsslam0F+QMlE9fqwhWUiE0U0kBFlpaVBsgKYOqO1ocPtxEHbSkA9whmqKj+5GuW7k42fzdJ3ROGOx4llH0nk/SPfmNUHsjKE9BDfQ+KTwcfRw6UOESmQkM4KkQFEa8Tr90qUhxnSDBbBFdjkQj4iueiCDTqkQgEJ0LOkKRbaSm4Rl4VdyZXuWMtHCAegssVj7i+DheZU5kf8yDx6VXGFctKUB5Or9w6fHgivTZP8IrXjOAon8Rm8xpZ200I+vomvL68vCz/B7cgpbvXpgMKLYqDk618TQcD1G7J4kb3/yXODQhqkUYD0D8wLKd3txhW4J3ryfVa/Bq4fQB6EPgarynm4+NdlDbFDKHBxft8IhR5iXdfV9lym+meXG807+XBa3QEvUDIaYaUuUMCI6kv50Jxpx8qEwy/kHCzbD3qrtLJAX+CFF3I9enBlWPBXKKaNGi5GDG8PaZ6X0u9HFRiyU16lHbDTU7XI7IihFWCTvEWVDf2uorwZhThNa/NB/N4UhhdEQKwoHQw4G0q2+B10czDytBV8QSQ10DlY7C8qOpVbkLhRnED8J5VHhJGT1TkzIOlyNxD85oUW+iUEx9NKzKviszcawnvFE6DnJ8sfE1Xtw/XJMLsn9cRB7P/SaORCBUjWEIjwnoQV4d8B07t+gg8KUJ5+XhBGYsTlW29/xd3bDTGKQu9PoplDmUI9pTnraokTyeRkbvjRVZOXxJV3ipjQOXI8OqfNTZy8bY70nsikQzYXSQH6dxLpf4oImElnC5veZ/0IziRkv7T26soPT4kCw2KqGMp82D+W9MnwiVm2jcij+zj3+3ivhEPtcdc4FATnCfp02SPUCxoBrBD1C+BVaFFFqSsfQzcNYYGTH4sjCGEGA1jwGS02KaMoR9ljReqkSQQraULqTXLNUWv4yCSHm0IVNa8RLM/pNEal2Ks6G5p+IpdXwVX4bjjmV7UWEWEdaHBihkVrt1hFVY4ecBRwEgYq6LYbYOoHyp2JQRS6qqNrmopShO4JK5B+UADAezo6gl/B6psR78t0lN45TusrdoKql4JaojK4EC/OLs74JEH5GrusFJqymbrN9NVsxl8ZjTwFDlGXzxQcSTPEvuACNNfKoVteSMSkQDpQlSU4DV1RVn5mwuMGm2tLQbI8sfvNpAl73Yt+UjqVbfkDBalHvAF4eWZM905eLs11Dly3bJibYm4DVI+46VMFCM6IU6XRzetCtdbWaBKuoLX/azIZcqwW1ICiHtHJmw379ejS/DGn9UMBRIwRZ5DbY4VtBvg4FjkKFgAlINMOWcUH1f7lVDOxBHIQswTgAtV4Y6DRav1MpKBRpuB5pP+gJJtNR/B2+rmAh8ePEFAfz8CUJSahFSfdnTIimi2fTlo2faAwApKtIhEVeMeY/EW8LdybcFQtjNh1wBKKU00hRLoDCACqa4HOl2F7Hbx4DhaubkgrbY16EcFPDAA0oZSRs0iYnUmdFUjJZ4JU4E6J+dTLuiemKsfKZFRpvoXTN2gplsrMVrVK7P1Z7Nwa7fF8Ap/VGnEKgmD++Q4EZKfkA6Cc6shP9XACRFT9OMGgq5gvLBKD/7Bbu3O75U/QV4fmMFGiALW+1L1qpW0LBuK0FvqHGLba0gSUstd6pLRdxrRSolIiv4kMC2K/CQLIKLgcVG5PtGLItdQiJtUGU4ScRw4ivho1YcsxDQM0VHHEPF+luPUGqYwJ2Df/uShwYYo5CPgXFJ0BV3NiD581RYdY/YIynR7fxh59PgfKGqGSRYIMtBgiOmn2gCuxW51sVR3Nv4uKQRWzUaQ3jknuEkZaX5MPo1KZRWDukWlstFlWmutR9SyLQqUoqbP/1yRK1j7QjRwKJQY4yEFvgeWUBRJCaiRECU1tUbZdROFDaP0F4tJQOyMz6UzlKVzInvoK4g3aKcp+TW+GUyBKLAK2Upw8FaMUPQH6XAmAcIFAXRVyDXELOsbEi9EAkC4QcYdDV2u4rmgzxeoPRnDf5jL78d5cIOoQ7KWI5PcG00ar9TZW2lLyYsLnYrpP3REIHJKWsiN1OWK7AvdUTAG+i7ubNSmkMdZo+pJmZkSq3pZFMXnkWRBKm1SqrAlbi9A4GiJoMfDNC0ILzEyQelX1GEkthDJ8KHVg2gF5PYd2AusQBH9Vzx4qJcarnWv1b8WAsBqJer0d5U5qyKO7+TSbKOtK/N0OqNMLKprlcWb53zwffVD0a86o5aIpuefPFwZlYkSHI90LFSJqWskGitxfhJ/zRI7VNFuVNnAFTCBd/aQm3Jout/ybqsCoqtcWvmpJnTACJeJ83X1XZlHGnKCA829mgqyy7qbfFxDyYwbiJldjB4dgMusg2eiLMvzALGb6lP02UkuiRRRo1OoPwbjyHVeONoPilomVVYo9Uw9lLQvRHdYGjlx7Rf94yFbiYWEJ5A1XJbuB4ckm8uU4nXG7O04stJpA/FX4UyJi0Q7swKQJTqlp4LKGaWWSWoGPNxF+ZbTTmVsIJsLThikcRYKmsBhgh1CKmyXkPu7KrKnsJ9XrVXBki1cYMXhA/Qc8oxQHWhRrY2/iK6iDnNL/pIfAWewFvdXATyJkeNGF6SIMEOeWrG2q3rRO2R/SLHnODLcSZJzICKaJa/AYy/NBOEFhtgDpdUpAwJhRRyutOyraDLWncaBxTWKUxU9YyUQGiLK2NhX+DDwmXvle6QWFYlGMKZ+y9G0zxJOg3v8fOm9yjmtqimpnGDMDoN7StGEnUX5VNTmXZlaAMWKnj6ZLTh7gcTwlCzpGeHzlfLZMFyRmI7rZKhlJY3EQ84qgL8jLQaPSh7PoX9c4xc0RWPMvI+aAE3OEReGa/yP0WM3RkYqQehe+P0kzoChL3wLVSYxUkbWTpVGReevYUeRq47dr3alArrqQBFGxQUZ5FtDIL/iU/9Ez/Tmggob7wRSpXNq7ViLWLw0qAkh0riIm0IeE7PyQNARaVZqDXEqzqoJ5/TZSuFP9BMAQZGKNEN/EB7v5ayW4OnHVyT0WYvNvcu0C1irFGrEeuFd3KeQOiMIn7Ynssjv5EolY6GQuhjojtwxyKVcISW/p39DuUTNbeP2JWtKD+0XMqDSUUfCAG6GhuIr5LxRlu8fJSxqnnCXYWSrlEbEsHOp1WLhalwp7wKYGrXWmX/uDshBQK6CnpN+L5r65ubilz6ORShNoUSQ6FCesOjHCrpBtcqAAji2kCzMUkaL5pK1ULtOwE9sap1Ybx8Mggpcl+xhiqFQiaPpXcyZjZpKxUz9DNYpeO2731zo59o3b9cImn4sl42I8fjAtdyZXW4yYLVzWCMCx2lGsvGogwq+N2wpVC7FcheUaWrES/Nkhe9QPfBrPCFFQHYRS8BOVoI7eOJusPGjUle9RwQVGTSjq78+4/4tYwXBZPlmqaWW6ukT5dR6XjG5C1HXeALBY2E4RPFndBxlc+stq/p2ANOHKORQCY6gOa4PNYvX2qOUuvBS5V+B9Ba5w23eS/uTqPet6KDWonCoVGR52bZc/OYCA2ykqFbyN/sLAZI9GGBjupvq5/XsX3GJ/IrkN9mjobjrMKc8O4oSsEndtMs83qh0iddWecvBbUYWz0QloCvDV43Y6+A89Zqf5c7R3b7w07R10K0VJps9sVaMkoXbPCLDwLihRk0AWs0lYbOE90ClA9+93usdYa1TIelRpM6EgFb6Bs+oV7domU7SJoQwyxiQqi2J5mmBT3ui3Cmy6JZFROBT7jcHvht032497aJKiMYbDkzsiFHzbUqudYkb3EMfQBqLewXJkYYghvy1yoJCNt0D8AJW5tZLES8dqJ8FR0hB0XnljqIT5rkgQxZB6oElcrUmsOWkgGhprOi/WNeSYQd9mtxcLKVm2dPIleEa3KtZVugzbgqeRUU+k6QhWAPSBVkZEHVHJUoV/q7MHowk2mTpK65P/DPiIQUWAx23w/T3yYewasiV6IS8k5U2CVeBnoqCiKqp1Lz3qLRybf5+3Q6Fi4lyx1VReE5KRhrwFEKga6qhqdkZpb0V1hksdKTZLjXBCRNIlNrzYjGqFeGpRzPI3CVKeUE+etVIPrVLG5xaUXdKBAFQGpHRLyWTJaSkl4IFcXxJZ9F3iTq9o2Xcru+RZ7LqPESCJTJHyK1TbGY4CIvf+SdX5hF2IAGMhzdxXtDVmdwDARrO8s8wqyftwTlbnKF6bM5SAyR84RK0MTqRrOeabbGrSvz+UxcPkmk1qt8C5E6KKC+7Uxfm04Um77Hxd+CAZJ+GFh47rR/6MaO25HZGd8NOot8L5zJK95JZ4dJfniKfqbhnPC4rMDIG/9rQEECD/Axwu5mr1UjZtlq9Ks1lm+tO1YuvIId4vzlFcfcjZpNNiVeXtbGq1TwscpDCjogYoMA3vAv59sCONbfcO1ccaMqdcDOrtqBFeCKTOczAPCOMWm5/JrbPrTbxgSRImZEHqxkI6I1vqY8jpkgBoVmp8rfd6ZCDN/ysOfaJ0kGUStJgbPYkcUg44bdqXYRFWxG8HI+mmwtS1HHJQgyNeUKRUM6AVqDD/PfqH9uiG4lYN2vZED6Sdg69fbCaGyZbQ+kd1z1aCsvPReWMDwj2g7xHChJKb27eW16gW2JjzekWPEXJ4oM7BUzxmVr49pHwF+A/5OncGYDeoQKedeKr5GVEEKkwnlZooDEjtWIS1Yr4NkiEhnNuiMBgj8WGWJwsArorzirLojSDZsdANwVQORfegWIv2HzjkX5nj02ylplUlchD/IK6HZqyvuCd6mpTuD6FlECx2r1JAoIT7gDSbzuMMd2X6TSK761rQninLuqCKJ2LTzQVpIsmE8p9HK6r9Zy8G64u/rOVqhFjzZS//Svz46sfmEdQpvb3Fom9+5Pv//AnPz5XJYbViW/ffK2KW96++Z3WaG5JWjjmb998fU8J2ds3v6M+r7RY763l0C3YQJ/l7Zuv7y1z/R0F65yMKOcdBu6/RiVNIqLtKVBGCWjvpl2RSuvPqqMhQCjF+PRV1u1rB0elvZODs+SksuY9OqHAV6FofeJprIJaSkB8tOuYSnfRRXNNUtFeCkNirg5AoGnBtEYYL27Msq3Oypy2f1mZtq0I3TfMe4dVlZBMpuEsmv7ESZ7q+2ygLwHJOK/0YbQs2mnQS6yqnWidY2PaUjGj60a5iPi4wpBB+qyh21qCkNrvfqV6iOSatyy7U8SjdVIMm0rwAoZWIhBo1BZcWMifqbmwdPEA+jkzzMga4pLZYUOPRA19Bix+AV7JQGlYBepVfLjau5VOWq1qW8iThia64zTTAkne95ZxmIUyviZZtglbSkjKKCohYeXmUukApJSOEAI3SqR3bQ8eda9cWmc2bf7YKtZsWEnA66Wrs7x48q65owp4prTlMqmeYfL4SsyKCPhjuV3NHkI27y6WOgt0FzHW8+Cud92Z0fyu3VzP41xNudSww/ltpUWXvPpPq+QU1rnHLQt4yuGqAkXOiDd99qSJ+QodCGpwBlpIuRf6nwr+ddc8UrcXdSTzlKt3OYi4x07/rNb6vtC0TxaMswJCvH3z9aE17W/ffK2MPblVlMiHmfYDKLehijwmWKAcohDTCJAU7xHg2tgjpMS0UgheEtXisMSg5nPsY6mTeEqaPaQGjAVAdu/HI+1eRqmaN6pLlrn6z1pow7w2z+vGlb8pgj59R5j7QPkuHH7zVICA16o5E31Ea0lxtulGTNbGWz0Gyj5f/iSXH+h7chPw738W6PafqBZI/NvFHyFqvqKnf0bJV2DSU15XPuBex69LJ1r6a0NXf22eMMuo/JQuO3ptnkGmAPnPVGRET7PQP4O71p5nr3kLg2+tMtRDpDhlHClvWHy+wqZNi9kUhgvEq0AR3jkSPTgPLdJJsTk28REa7EDpKmruQOA+pDFw8m2mJdwceSp3HpM2uajZiwW0uOTxFdATK2YLo5PxSFSugg/JwVn3iC9H7YjKHhRlybAiHR9SVLMjTQ7ipggluqI8zMx4VjGfg0vMHr5afCL45eLPjUDk8kNFSZW/SnQjSke9M/Mhqs6rwltrvkUyk6VHBIJWNGFeuqgQ9+8xW5c2gNYeHSGkDjK43HylNtLFWkJ8DDjDc/k75K4SuT3jcVGzc0fgLDUzpYdShBB4VUzCSsnN3ga/wTJfwix5Y0v5mp5ERSrRC+NQ7MJPm25n91w+BxTt0qU+5y9kj6asxfuR4FVlNRF6IFgiQjxQ0oXlFNzdhEtQcZ+oFoi3JQXCJ2oratpRa4uuW6j6vauLx1qr3QAs/BLSEYeibRRsRlHFAYr9lYqtDEnmWuK9/RXuIN1lHp3/0yjlis+KCvbT5pPIDo23ch/htVERtGCNZ4u9dKHXEwa7iZujVsgHEVANNYn/sNKu51WoohRdccwNxUTUGIIP4raeSy+K+lwDcDhd7cHWOM813OeiVS5OOanfQh5awdo4iGtqswoA1BRpfez8Ovgv9XtlvUmVP+lT7XZXmarcaE6OMC76YtaVVk6mixRMp+qXi5TD+aqv51T1xQe87gY6LLtPqrW9bw9rZrfywxWdWxqkkuOjlmyiCLe00XLAwqFiCSXj4aUYW1OhLlVHwcalhcZ9BBtKg090yTBxgV1ZXO6TP6iUfm6rhphUyTGksWOOlREHUSxKhUhmBMXKJFt4dr8zd2VwUMjJGEAjEtduQTICWxSjykR6L3qrLOvcnBfUtBvX1N4H4QQhxVjIelVvqC0Ma93up1cLX17LhUhbilofJK0wWj/8nIamDgXxxsolkXjnnJg0a/HwMIjIyTLaocxg8ffxHug8/CcURiDQx7YbT9XqqqAZ/xk9H4dlIIi3q9LspU4Jb4sNVbvBZvPcedh5IDiATcJBqiphzAPF9dBOes3V8kR+yUixEiE7IKDM+zVWqNng93bMRWUHW0VdqR+lns7YZPaawUalDULUM6k3TK61wTZLUWHZWDr6pH5sRcsPGqxXUm/XnS975GPvvLyJlDbckizVLUzTliMkeA4eT5wYFkw4Uv1n3PysfILcVqoFrH8kYN4n8XzqJyUtsa/ycePRQFtSsCJ44VNh+y0LC3FEpfoQEwZc2gKPi2vjvXk6V3ZPHjdqbclr4kGMIQA2vQatPXwS1qYZGPprnfIzobuq+VmWXDItv3X13nNaqBPW99KolLpLbF157oSNtY54tWzDgowYPEaLzMTbN1/pHt4VMRDRMuF6MZ+vWafcvalZqoyVMw+LpS94zfoTzTKi6nDf41OTU/ZMxu4RuRVlWdgpxu5FQj/wc3GnmIiwHrIjnk66uG0BYQ3u1o3xgMkWhT3rzkMWKfZMlLDH2smIRTZwc7LSUs2wNv7lF+0wkD+6PgLKMTT493ernOlIEyRgsWw9L9nkTWXU2zdfzZkkdUvtFAYZ7U+vAFKxI5Ph4LMqyIWwfII/Fiy5aGXBZ5R2RL0tNEtHEgNvTjuYm0DxCZV/1SMKDX0H/T+6DkeGjc3nSEmWdUktphdHqDjETGVu5W+pkcItpqYb2gyqm3F8wdWqdIdH69Jotanmq7ENZ4ablSYag1f00KLkPAcZLVawDWCmAPiBYBkidrUKVUVeuAnUIWJVIxet6UeI6YJ+N7cUnVad6zzOuMNDBltM2pD30MtuoMOslXdnqRDm8j5bakBygpaaAeBLsveCyIRKOxXLVhtYYJbEOwa/pQX0lXmBp6RI4L1983U1fbDe6A+YL+R/xuZfgqPjkg4D/EnZv98hSxgRc+f2xN4CrMPdloZjdLy5/ToOOldAZZ+o+L3wXfPVqbOkq7QV8ludIc4AjY0SHzxvrVhpdfmy0l9ze2yvI6BkLQnCaY1YJVo6F1N+ufQ5R6W+rKu5hU9xjc2261oTVT8i6usXVgQjyoGx76rWdG0mLUI8z0QUEZts40gg+lB6M/BaKHoVwiC7Z9vjy5ZDOiYzus2EByzadB6eR5qNp3pycEPdLykD97f/+serZs6E5u+p5rsknPF5EIOkJUqwTrGME1Cwi8DBHNwrKLCH78/QEtDXMLS+RlkShfHMp53o0kVqalB9NlxhTXVU0/1XVhAeHvDcy5Dh6RVbgadVDgnbYp8Icr4owlo1jtd2RAqcTzryIpgoBEduIV0Tdos+sA416UhKy9a2tdxuS2dc6om4iNPOHJY4pzt3QkikH19kVIphXGr65cZxr4J4KPgugja0SYsOFqr06KQTdxVrxPFA3Fa/A+ljjO4WxouekX6WyxjLdv32b/7u3//zP/wX3/7P3/7b2hSg68zbN18JaalohJKGFllP3oZ/ePPtv/3Db779mz/8V+Ue5aXkNrXehH3qy7o24R5/99f//Nt//+3/+IfffPu/fPvvvv0/8CZF00duotR35C52giqnl3yXb//d3/31//bt//rt3/zhPy89eeXLyBxqWptgYARc7TPWtmg4Kpewne9s5owk4hL2QblVEVSTi31asOlPYEQq7wXaV5T2ktzXVesUYjzIOoWiFSWQbt2srHKkIbJyTuJb0pKsjIPxWHDdM3CU1a8n+V5x6a+53wtPpMSDHKMtsP8yJLSw5ckLdedERRBRQlpvjIxuE8zWIO/IzaAlfV6jhPKc923IShBQb5+jcFXcfu2GgX7oTHRLoXehupS8dflZVk/HuLYS+UT8HvFStjBNg08o61OVcnjdCul9DLSX0H4O/O5UwkowI64igu5q/4AzQCwcjgCxbbGUv8n9VAICnXMQAUG8N8zoUdp58ptZmgSil47rzEeEpGCiHOi7SYMvUit7D75XYhv0zWFL4WLbRnLKaK5zMVoSmZfAqKlRzhn0sSfR8NZJl2XbItqEApCqpWGhsbFVkhN/VMFnfHf5Bx09rcRLSROM7hWFvbV8vqQDywFTcyGkoIvvymqt4n0BSkgF/IJz14AcVEn2RX+ZdYgP0CpngN4khx1G9tLtlqjeGOYrBsa92UV1kLWvXE5SKvBQZyjws1AQhU+tVjTah2J8qDzxxNKRHmrl6Kit5aEBnc3ERFEHX/mpbDo+fCZvu2ttUdhMEneSNsYBfAWV11Kql/V4FPkoS1JlsMCbQgWWZw7FcJUlecZeloW4OId9PmOMTjre41XYfBWJYFiBB3KlGSSC4FjJOxRFhv1DghAbPIJkG1DPbLzcNN1oeV3UH5WFdz5xVXZJiQCXNV5nghNqdggK9JyhJz8TJSSnE+INGSFcWCM4uIhj2R6gutENRGZYPgSNpcqX6juq3CfTFJWc7YxC5U0mS1gYmSFiZAG8/a//RUnnwn9/gIwAPNUIvZqK/Cr7Ti/EeW/44ZUKyjJWV3ItcwzuuRqLSMu1hT0q8tw9tzLydf3We8x50XxOOnudxu6EbJaorUqP0OEiqxp/5MmtC0s8CMX8YBP0eGSx2uEJPeuJXNampvFG2EyGtKjmUDYoi6ujvnnVWwGoskD17hX1iECZ2LJE6gQrVeG6yIoIJNiFOZT2HY4hUzru+h5pMygBjcN0asuLhEMZAjgFJWq1tA0S0zSxqwvHzs3ANo48qrRyFNdYjTM8L5GRO1uco1tP7qmhtv7NKp0PC+MQfZiqGEGNEmtM98urkwjo2rxQP/IeEctOQzzSJC4M+BOoqH07hKoyNw5hRKGB0nFjiI0r3SwGh6naluo2qwu1rk6R8oVgFjT/BGCv7D5sEZpnGfuCLHspP4X2aPBekFccsa8n7MW3b75mZWMs1WfElUeAg3aVYKihQFaayiUYbJCLVa1vzZXHDgcUKv9xoxMs8/FnVPLBRQUEpUBV+GZ/FrDt2d9DPZHOEPU9YA5UsgKZFAjHcUaUoEPdhzWGTcJ9UPkypVKMUCaogs1ENigpMRS+6WhIfYBRvcS3RST/abgcXLr8wo3TJU4F4fhnlK9b6iYb6+d+mq3I7X2kYbjCM+UPnxHJn6wtaRwPDMcS3g2bEWtK8a+fLeK2ZhoJCUbIn5Sbep/6eS8kAA+QEJ3p0NosK5dh0azqMZIQIEzwe667vkcXllpHNANC+RQNi/hQOrmNBUPCsea8nvDZ+KvYsxdiCmmku0cRLo5BakBVfqOo8eSdP3CVTFkJwuQxn82JWjjUx0X6ZSb1yGbd81TshaQlIpinbowYJdGH53AZoiuX8+UU8a+nfoy2GiBMQ3kc9rZJN4ubJBeejsQQhdZluS/yib+CzCNHsJ5y+/bYtFypl2NGiVor0xHJERcfaNjcRQX41a3ldf6oASWcF0pc83cU4+Q/l/7vogom2YdHJh8sOqNIcJVXPc2/sVuEwyZGC3c+Z8IV4/28ZL9Ky0GeVbejsCUdaUvHaXQ09jYBV7b8ILkU1VfAjk74BTnjn6rWwoR4Z0lMArw9SRVCWbm85IRKcGk+BdV9HJsvyEW6hB5uBeVtrQekZbCxLP75+Us/8nc/Y32MeBgdfyVWy/gPG17TdScLGsf0L+aTIf1ix14cj5/wTjM3msPOaA6dGeA69eCPY18Sx004MBuqOj/igsSYRHRRsbCMix1xuuoPQ1lSAnkYKFC+Aw+PUlFW0Bfc8Qffz5Baw93aoM+CsQN14uD6sgxP+d5Fzq0omzFiJ/0fVnoTqlLiWLoCUA80ameDTOw5nZSMYNZ2udSLRRM2odpsMnmc12V6bWl6UJbgUhfsUFaSMn31gChkn3zWI1Sxant00zZ31NmhOQba8WhP8fNX8pnDJTYGGx6LoB5GtILYX5vFbqdRKhmwBggDPGOLNE04XmrYy1nWtcPWygUDamBw8t7XKdrBLVq6nUs46NKHwl1CI1OYmFSy1dBi5cCkBpKLA+gHV+bJmY7wp8cNLizpKliO+0Yyl0iSeBai3KV2a5Uz/qD7C+en0pH9Xsfo1I/L7BXVVQj115Q4W3h4HDLjEse7NrlsDKs4w+IGJiKqx1QRJ9cuvDj5BOn61J7WL/fzknn6AfP1xXiS7t+pA8a8RFTVvcQMNXAToWcJt0elZHrNgdOIFEbjs1Iq8ARbylb3o3hMRFg8Q0vJTsfZxFNxsDSyW04hxBUlSCOYBmu7SUFDkgcse8yyoldtsMEKirRHKs8bn1UJQGJZJwmctqUoxXEWR4JjI/QV0HclYSXyDU57wyBN48T3fcKNeH3QHU1kjPG3P0ArbyFKX5m99gUJwAGdojCJRBKUpA+0/8cj8zjX9HwjV9zsi4Ei2hXoImGhcVslRy9efdv6U7yuZSCCccPMRu0pUbuKDAEVS4ovUBmWfF1dV5FTQYogYgYHEnRyLUNAJq5px5Fv0CzmkhoCNOepsXvpYkY3pMPXY70WBAHi7ajOMBN+sJwnztzgHeXi1lBgDcTdEtpqRNLvWijrJP+sIK0K6KNdX6h+Yg58ieaLx0YKFedgyqnVqVx4U8jIgF7moN5jS4ONgsCwA8MYnZjDojqp9irKAE4FbOJvsHkkdQHS/AAiCOnP05VtTLaIpw/fbccWh8wPOeXe9FT67ogGLyHqVCbhNJJQZnEAZlLhNS0XTt6QStQJdQcVIvw3gZLsyRW1YWXGG5Liio0QAk/l9UoACu5C88fNnNBZbmGMT46N1iu9GJqp3NoPqPJvqDj7I6Ii9I1iUPDZmy6J9JZPS77MimryiNyGsuol81Gzq82EYIcqO2ZZmmr6z9WT2ua1bDNCEwsQsgkkvTCKefQ++0B03fgnSmDOHQgsF+RBUAcyD+ypsUfIhU6EbtwBrrTYmmoizhAhMZJv0gbtvL1Y4E5A3B+pHydDtG2zmVPXlYjJeGg3qvEFuPwlOXEfL1tdvGhp6wWJ/AB78SHC953sSJWaUo0Cqn81kfps3W18Lutc/s41jNXd4nEqXXVLnSN2kytcVZRK0bU+XC+3p2aWi6wo/sAv3C7BaxDZEpBj5LCxKymVKmVifCizIGz8cz2toKFJLg2A+tEmqEk8R7+vQLfWN66NSFi4XY0sSrtCykgToCu1sOHOVZIsdXxmWiGmIJmlPlGzqyJR9P2rcyIQahqonjsr/dKyTt4v99SFXZD+HrJGb4SDL+kEtE/luzqKbOKRzDVaFZdcFGG9Nu9DQhe4PG0gs/SLn9g0ShPP2tvqCR6ekoVuu8LVQq7gew1N6UJYLmFsKrXcCMFa84VS37RIDH9XjdZjbiugq7m4r7e+tW5xRXLHpS7opOCqaAjbhYhD08pN5Zix3VXTtap5kNKSpySFE5cyPyKsgmy0CFxAaZAuE26mkjwEFc7CtnNTJTAwERihCuzR+AL4ozhjoOMX7xYE+gqXnFTfiRcTaCfQ4SlPv2J4hR3vZieq3IPgCA24VvuIYS3v3oFaEf03t2zH/+atOSUQI5KGRN9VuomZTCZcSnC2vNiqIT/FfqEgSXS8WgeQSrhKCABMzTNCH0gzwKIXvgtMObObtPVQ55hYLhBuWITBhXyLocT3rwz104KHA9oq1bk0jyQGJNfik3evTJUELV/zYr6ILQPhhRQ0/kNrWpYciHp0n2M8ABBHSIAYdmYGS3+vtlq2HhyQ5pVHw5sElHqUfgKYaKZVuCQnfhiHaqZVvQ4x9KkYpTb45CtrOWctGL5c1jmWPDtVJuJXlBlBSTDVg48SdPulWVJqHuAhzaPQlezUnmE0WeG+NHDpcmsL4xIbkGzoVqXTFffQhaejUlU83Uv/7fI452u2CttNSM5XhYmG4pkhsyL2d0hs4iaCKszFNWUEu061gNMzXwncwvYGWK8IabfiAAu3k3U4NQZdYwMlsHkCxFGzVpvbI29hF5RKC1eiOAXD6FIYOzrqnmoe/N1fv/n2//r2f/r2fyfC6sPzpF00Js1vsynBRSMnepXhkf7OsD10tniS90CkF0ADbvVBzATqICh8BSLon3SNbd+6cPH4FBpcOOq74H7GDmWk1ytVJIg0Sw9B6hPAUAhiGLFHaYqBaiyx5qI8LTfo5jJkhoxpbeONKNW4dtW3wyCDfgSBUIWV17zgxrtxqHU0BTHg066ts4Ncx3kGnHL8kIqVHQimouMDrv6yxy21gIFUwImtlG0mkDFtGtT0ziKO3qA6sHPkjU8AMWzuAHdhIqxyfLMCqPpIKl2SuSMnhLg9a+YgPTLZ9jA5IyyqvqYAk8NOpzTtLtz6FMNe6NmPsE1Z6DHCydnR+38apbmYGjgAzCHhuIkJwh5wJKjkOpfmAfI2isakk6mcNHAJMuZv33y14GWzE+RPVU2qYslhnFPp0sr2HGglQDI+0H9DAeR6JkQ0DMifhCc86nepsbYIeUh0pcrIl4z70kiCGaHFNuFMxInqTULGoqZerR1Ra6KVo4RQqncnwiTEnh5O8g7Q5bG2jmRb0c+jznksaHxPA4SGMAd/KtyRxzTE8DT1bhA3Pvj+T370w4f37Z6zvSsbEAkEKV0pI/eYNa0JBfQ/lgEelSjfupJBIzilKoudpEi7zgVuQonh9Ifg4I0jh9F/RtKacsWqOFtkXGpSGc32ssks3lB60D68ViIAbcKSm8iyHhpKxbEAXjxMfl8+YedYsnZsD5On/hK0EKzayLvjkKKDMUwQp0GQwt/hLaW+RE2g9e6XfJAkaNXV1Xsv78SeQUUbKlG+KZvHNj6QWD2kCE6IG6SVKRi3L10VDhps4G5M6tBh6ppeM6Vo6ta1xRRNCNbuU4mEgMUvZyp+KYriZT5J2PLUDz7z7KOVv/XuriIujfDEYifd35XPhxw3FtkbyntuwqszbiD2VdLB5AZrHzCWKqc6x1JnKlaQ0h6oQI/HWNrwyAPXYZY+4uCwiqQWOp/QESA1zB0SSVqxZjMUwQL2MMk5hpKtbW57YZV+dCVUwabBQG1KulKC1LR4alMkWTyLzrUnzgvI19pe6fcRP2itK7pQjntF/pmaiu8SfPii7QRbYgYCwmOSVS+EO2loHZbyGh+5igiNR1H1L0HSWCDmjX/lBh0O29DWi3V14CBluE02TGcHsWrKwswewLNLrNSiO7/W3A+o0d+V+BMCb9oXbWeSM8ehDbHpU1PblNDbbUVMlPOEtSUw+kXMbVAv0JT8t1UBpQBwoztkQs9lqADdBqm/1BJqZg4H4qkgS0+3/4R5EInEe0i/jRRvUcIkoXVdGCkCifWXKa5BdrIb8gKmfqp6nH5Qe5yWNszvn/Q4JQCz3fWqZhMuWYiw6vJUxa7PJdXCzSJOii3vbYb69s1XTSX/V6JPttA9aJVfyxnwATg9OxKm64bf/6W+qMMauB6ykwHJM+Ox7dCKi1ogcM6uN6wR4MExwiauUp63W0c5YXbIbAh+58eafF4I1lKVC0DTxS3wwUDrUamXXHa4pOJD0SBExb6qkkIfPq+NJaU5qe30r8tE5iLvhV0h7Ni+Iehvb3dTAZPOwVc72zS8UGYIiJHn6+17myBxU8uzdXFboRXBEv4BopFZs42y8pS504ITr2+NqQmgJ5LUAJR10xbDhOYPl50DhbkuG2vRDkxIzUqmoDhhVzfhR6yMIaSZRjAgbqBzh+S2MdGl9GV9ya3RrlXbpbAS7xOcFbV5MfQUHS+sgcii6twKgw3cSWJB/jopGyVjSnTRA7ukyh0rGkiqemlw2SdxSqnD3yHFV5D3YzW1kt9WlL3kzFmVWYWMFKZ5zbtAxxmNtNeVvazqEknZkjFc5Hwt6VlI3+jGty5KIUtzWu0pjvRj1fvgfBX6fRiXzU03Zr1J/4HYcf16r8AeApPww9w1sq8MZWSlpktN+0CK22YIFcC7inPK0pDmDNDxsXpo1UhmqRJW5UI5TKl5O0u4ael3SZppta1g7aJMFADE77YzaPhNjnSxifV13yM+RzhI3YcW89o1VUFsZxndpRG4EpSD+eNcj14IuFh4UFVhiKwveEaBAAoUXN6Q2EIsil2xDlU8jIIXorXQmOyT5i1lcFW5Ezs3yIDexVBmqOuWfb3JP2Tx7dOejbw5j0KHlF7FdEQtwRBSrJJiqED9GdFNfEo6Jfc01GF6RJEJ/+TIjcTFpGJ1L3wBiRaSX5TjdhLwk8XEuFF8of0XpjmQcOiNpCPl+lia6ZJyNNZJwMFfm/Mu2rZhxIRTQ6xqJsfhISELGEsiX5HnLm3SPJOLUOrczoMvS+m96glypCW/w1Vu9EsfQz8r6sxG9/IT0XXhmuJYiEdQqU6LlFE5pbjVQe2IvuKmlZVBQ9FznPOJz1J7eyjC81IO/nyLbclDKk4ItIvoqYQYroIjU5pfcB6SIBh9dha1SdN1J121YaGf2rUGAz6pQG1aPZOg5LV5bMOixmjd9Ein+OJneoeWPCLLLe5EmCD5bcRmAfJLyyQkheRPhj0YRH4EHO2mox2jKqR4qbMIQkrEZG0VurTS5+5U8hK7MMa7ehaIBFKV0NzM48aPFYB+VHxEdkAEHSXDr7hM9zakLxz9p/QHk/3IpMmEXxGDgEZgJdp51RaskTZVmwuR/W+DaGT+US9QiNOoVWwJpeXwkQ1ZPiC7Aw9R/9aOGVEvKckmkHQ1NUWXFOxdPsmR+azfQwrqrXadGYEvTOgmopc1pvuBe9UZuzZYWR8NqfagTL5aSzCwnOrh5AU+OVSZXi5Fq0mkALGH+lSA3I1xONLZCn41Uklh3qYd8EqlMvYWOzqjBxDixJVCXffIvH3zW/Me/v/HJL/PqwHv8XhlHuHCfI8thXA+M6f6zogLPG05dJBehaNQqLz0vEZrBiJODQ87B9G8t9AMDjiXiF/kBg4oIrbCqVyuCdWyHEIh6PRruIMMJ6PB2z0w4m+pEGWDLLBmPze4UNHKeQYQ8Yi9xKnkGNLxFE6XBls7m5n7JiPB+jSfO/ZP5Evts4s0zPKxRe4qxcXXy6s0+tRZxK0jJeOKBzrSZrmXhYs1sFTdh+0Ltfo0wPU2sIybwfphoY2rav6gVnEl9zP5yZ/E3AbgHuw7JDUQQljs3XVt7iUPXLsvV+6kwErigbQMyv84ujLtBGmN0ALWCv6mxlaq9HEHBoV0LpQPLfJ8tcjkUSEWhBgasmMthb1tIeVSGdAq+8lala6FCgOj5YUiJctCDLUu23Y9PtdcbTlLJJJte7mWueCdbyAlhe/UKGs3ADmPSDreIz38SxQS695XHeqvdScKaoYA7azsuPSCqJOSG906lcYXi273KyMVWZNQn5vxhslAO18aYi5r8hWEdevSutzepQ43LfJ/CkIpR7mANS+ECPj2zVd0dEqGi6ZXqRyMmfEa+I4rXznEPB3Ql0lmcKNt45E+7tdSDIbE3ZAJC21GobwI0mak7Jr89LdvvraQ6RNQD5QOmTFaXhXuQY3ZpDan0tvbdjhwFXZYJWEqcTox7RrA7eYPSqUnD+0hxTBDtrmBDhEz5KZ3mI3R5VJ40NABODSSCuRvKv7n+6ojtGp8Sv5eyXvgsCaLtGBEij5w+JAoP2+e2zlDogMXnlCmkE+Nx8XUwB9KFpAsBpUfsHfHgu/LB9E9hXBtEMCO3z0lCHAdEipT9nZCDVUU3JGiH8yWMKSqFDLoV+gX+IB7z1Ko9NgeiGIVKSz+hWcVKwie4QQs9bT1petrlOwMl3JT7Y/KaS8Ky4rwA0Zr9WRpwLqmQlfJV9OAyJwgPbmIOqjWnOo5b+0IHj/4NOpwGk2rZKyrHRVXv9lyLRJIrBGCNI5ncwOlhQjjmU2khDa11Bug1gUS1k7HayF6VlXQWBTAb8N9FQYQr9by5nJEyjl4Go+Jwb2unrpUmlUaRAURcOY2UEeUX0oLQVybuCLBP+SCKS63QC4gAYm1KJWztqinR68Ini3+GwcJPJPsEFYBpAU2kroVMzXLw1arX4eBYYG8UsrnedUsq5WA4CK3J3Szugs134NgIxx6Sm3NU6zuk04j8zZYaRpJjYIWqgwQT8sPtxpSSstdthtq20tDgv0cFnW47DijcUf8DsZTFlyIjaqAHF6yFVnBi5ScFuuAOgZRgeDpshWPq9L/lhPUKgQX+K/uzFVjtWopW1nIFCCyf9NcPYdNHIdaqCo0hSzQISyD+Z6fWCYJzlLMQBUEmvwR4VnuwrsQ8xnE1ynOGTG1+xRzVpUBse9tVoLWZGBQAL85v2HPArornBfWw1C9p9nRVt0/a7MfJhuxvfCsEFxAB6ni0ujMc8CxJxIrZgyxfaDCNtBNBBa4s3AoA/JuMFDQzZGUOSPGR3DYq7QoWrSao48UqxSHm6HbnR8GF9oUSAGb+Zrg7pY9Uyqj+JGCvovvzd1VVbsa2nrRoBjTYjDCxKqGVhNeCSvXYlmc+mietdKvS/Ikt5r6ZwiulD+r/YS6Dv9JvUaRKDgeSzc5EO478QaJyVjOkDWCIiXjJmJBvctavJTbGWbqClAdCYamZNcrNIDuW+9U1NSVYDV/G0+M5fXLU+HRPWts+b2FWGelNJW6Icokql5uuljtJAQkZxMaGlO3LPJIFoEh6rmSms2ypVk13CdqCX2agWWJV3xGbrFncQ4Q/YF8iOVnIrZIjBMs8ImkqqlCm4dVAfuEvrXBHlWo1rhbiPsVzxKnhUA/eCG09mdMfK0155wduuDimGsbBc+ua87oXXQTXcQ1BETj22nHjBPLm1K252VA57xiyVwE/MpGVipfgk4g7aday8JSI4gJ1R5qLZseNcAJUQrnlsqhhJtVgHd+4mU1vjzMQmTtz69MSYAAgDfiQNlU0rNwy6ehCLNiwx3Sl60hDVZuEW3j2c66Ic25K1/uDjub9vZlDF3le9ZvPMNPexK3r6wRS6oi9TrIP85FQ1FCOY726882eY/Km1p0TN0fpx3c5sXOMand1ugNyhsGIr/t3V40QO58Hti2PI89inIoNRlUQMvSu0SKbS5LX0hA+O4clN1DqcrscX7h3ldyFeQ5in9JWBg0d6+7QSDoY81LNVmv7ewH4dJQUKcyUy+ovc3RaPNfz5NmfUthdFWsbIkIHzOI15g+IAzE7Vyh+TxjaWJqQnM8wF1i3UYsN1hJUc+quAsKGMvWD4v8NVF36qJSs9BbShxSVRDPI+WxfF7kxO7z+h7p+a/NWUS/ShJidOpjDQhes5nH0tzxkZAjFOdZ5Xcx6ijlnbLNsUgzI4dQlcLfk+e1+7XfzqyAeapIIfVu5BHjwN+rDrx2wUGJC6IHtzVDRrMhOT8oVx+aRDBUNUQcdb5eBJa155qKX0oxy4pXfTUtC+LF3ueGddIoeqsUIp793NRIpxOLld3ZNXKZKvpSEN8FcRNOHvAj+NRUy0NWcEmHXxnmD0AGMmVQNkGvqnBhmt7CwofZeZegk+ZR6DlnDzg9N9i2GGw31rNg4bGAm1RejHBu6efZRMufR0Bk7VxGOBerLm0FlvSx1and/bmz4VK4fHLLWv9Q+1HKwBfKd6mzUUP/SH8kMOUSnHxe3Bc7MAkBO8xI72suDMe2OQRNPj9FwuUMJ5lNFoL3KFmnsm5192Ddr6475HQBFdJdMZbQNDfxWUz4eFShNJZucIc3gQTqW6Ml+Bnfrl6Rl5es0MsB55aSDPzSRDyT5HIzH0paWU+GojzYgaltGLfRO/KexVrXiCmDyIWuy5oWTS170SynoixhUQuVGsPXNlvsgpZjlcn6C52VBj6ulRRdl1tnpOuaJ4A7UqdgIi4Yx8+kXS3piDiIm9DofFYC/V7doPyKVJSqglSRai4xmvQAkXnCHBroNjd7QU7Ekv/FS+C36S9KfOTM4C79OhjTxrGTH6/ruz4y7DUZBuq/Y5OQjQupgmNeJfbZHu1NC/mirUkUuSJKiD/Hzcdh7xAL/7J29ObPKq5MkoS0DvnDer5cSs9t/kQ1U6otj/vyi5pm38Smj1IPAq503xNYYxJUvwP77C9//5fAxphFsqLDP5evI2FKMStK1TEUmbRm34fS2nO1REWkcwadjJWa9lGJ8nBVFbNWkhNLNkxbq8T8cqBlxZeaM6P7b51pHaMM35Kyo7U9/DacMndaYKo8l/QRkjSBGBs0ALVqUlhVU+aUhFBvq9egfNfy2SmEpYErfTkN/Ln0hb6KsbFGtEDx8eeAPCCSVsImuKC3Z1VCLjcDgSykFvwUMGslVS9HKjugFkhUZ1jZXmz4NXi6b+CwF9LVvVlDbWlMS92VvyZ3BsAtseCfQ7GTS1pJAoO/pSDSYzmVKnaJ/5nieJb61Eg8KSgZ4sDnfhvIdjzBQhG+JRf7/cm7D1dKxVK1oIZbuoUY3s+vzMdX5hHg2QGPxspsEZe2ykRWbBS4n/aA6wkrugl8x6AtShf6uOTcNEeVr6PGx5SS4s3yhmU7qL/xnmiQSAseS3CkUAoPWBIy2p0uzh/QwmHve0TZFITMtbr0HUeyV5TfqZy+tRjwx/Hgmebxp3Ocitg0h4v0zw8id2iD1oQkZ0qb6x6+I0uunXr4uZg68OawRFc4G1EYMS/JLSsjJRNTanN4E2j7VSpdXYBB4r5xo9t6hmrrMcIiNMyr/dJVaLRsjOd+73HVrVCSMpBu1pk1sz7tsrU0H4d87He6zc1U+KMcE9fjWyU6Cp2Y267kFSev5c8c/rlXLsEKUCpWYEegwgpG/ZY7dIoX3OBJKMTP0yE98GACEflN0r6rUWhEqoOKWdx18yUoJQef0habF2K5gJdlk7mTYnJuSOcUJX8kky+GhitXddqR5LuoZqK01qCXXWnss8iVrY9L2XJaBav7ulLlyS6JoubPdZNq5oVwLdXj0nxhUYqjWqLV4kaJw8/eTCUihEEqRUSFJhPghG2L3lUseTLfmL/mSVBLtjRZDG0XvsDt61SZVFOsxaJRpXb7tXqR1+U1tEJUVU89CTK4Z/uZPrr8yflqV5TobWgz+AOPpYNhqcrCJ2reQ2ljSr+h14vCNxKHKxi9RPNF1/UZpXfs2HS0fq3EZ7ie8XWTUdQ5cNR+cIyxfukovFcZstdaq5ZEn87J+xbhSWQDikr+oajHLgQwzyXnGdnXeTv8cfbGX0M7WKp+KcOCpTcxnUpHtxK4ZYlIy9fDLBQZGwSeph/7WBzJ1wilFTYsWJrv0EjDyxs6BVaB4OE8LnCZlvbA0mBaEexRq9sME3vk07pUmAE0JNWAboAvtZunbXa61GUoZ55DGQyWNVM11FqEWUSAT6uVayGted0y11Y0mwDQWfreIqYmfTBmJSkTQa0/oYhH7/SGdaJZfroRtG7dtZT+kbh88Bl63+STHiAttNTw3kq3FMrzltweZW2hSF9VABIIj9XBjWLYWUkLjiC5rKGlEhcrLOXGufGemsxpctkPc9VSb4ekxEZxwx4X7SiOZmXTlPKgtiYO5fmpZo4+1rXUhZq+xSCPraZGnBvLOWgeUmzkyauaROnTBTuIO31ypU05epUQilK5x2o/1Re40lCxw4YuCOBqQnus+KlFkqy0TjiLRqlFUVpDacOr9YiKLVI/TDYhK96s1tUxyUPtpCralXcDuwHfJ7HNQR6uuL3KIFEbNEs8lgLBF94Hs8Go+SHJYEkK8R5Kv3KhFSC+0Q++Ur4tZ1LqzuM+Kpy4JJLwgiOsnx88Noq6kKQuwtoNenZKB/7ZMoHJllpKRDSjUCZJtyemQ+ekaLsBt9+++foz6MRH6xIw7G9+Kx2PJFcyDImGeVmnvmx/h720qBsy0svP3v3afBrh1IEFhf+FL34i1EpduFFdhuDG7hObsK0UVH8WsbZOkJ4CtC+62J1ZyGoZ67NewnNtQElm9XYetzbRE2mDel8/uhDvWspPUz78Xd2q2Y2UMk5QZTXB2Wnk/p1NQ0cFVMOTLKQfK84fJm7MGpG9UuF474r6kvgQVc647SS2bI5X2ffUNWDZDq/khICEj5ecNMHTpTqKsDanaoT/qZtokOtZVDiFkoXfqAIHam5KQU6ZhBes2a9emq1RaSZ6tv9gyxChktnCiJuDKme/55iFQ5T0KWUKSiUFn9ilVV/plH44qaeo9RynWS7Vw1MvdF5FKsNVbTjjA81Jq9TwSjs87ME6+UR9Y0JzvdKl0W03+ahbdhdvaqlT9VpoMfLh3gz8VBohnNCiTsTEa59WKhWFy5+5tLOHzEyVPKkw1LcelM+Nn+aR2ly1whsncxERltyiNHBQr8DNdo9al4R9wC/bKnUEP9z+MMajCp0q8FvpTGdI4n6Dx8LgQLHZSTLl/eb1zkuqNWxj6oRylNOMUrGnDeVK1pWFUtjHEMvRst4cXMk+R+tuVOoepu7OvICq0qFnmJ2S4UPiXuO1wC0wB6pCBykp5lYgBFarEpam6q8JTnFG6qbj8gTYanEGuyLUpyr++jnnrqGEiytpyXUj1q+2pcVlxCQJZvTZdaKkxITWBPWswF+4Yp3Y9xWPAQvFtGSKjqVJNjHHZZKrocJRoU8x4GTZuPiMtc45vYd44J1VGqRFeE/wrVh0mr5LZJRbuy1Ff7WW08TtZYsMBY3hno5lUNon1AZHroVxRQVWqkSWwNLTKxa9ZhXmZwnYzTkmoso+s9D40Y3m/Sp4g1ysRyN3GDgPJWHChn0xEh4SUiK3G9U1z4p6WuT1bWlptJSBD/fI0lJoWZSwr8173BO6QH3cR7xonJdrF04k2sVa2HQoQ1JU+NpWha3HckhObAzscdUQOxalO/HniuHL3xFaqBQ07nfqwUNgmagNCoOwNggE7sWLOz9ifQa/2NMhjrlbZDnevvn6I+xaDAVQ/+0L+IUv4C5v3/xL8wFX9IG0Ahx+5gOEWcHdq4MnCkkitDQ4y6e2dLoVCyVwNlR7UshcS5FkzHDu4agdqb7VjntiUs7TrkjOgOegw5aiioyHmC4P4c9Qgka82ODmqSpmnmXV0lQXbAiV9JKFCZ/FK/NlQRXorFhgCb4kQ7IlBkzLes665rZ0FiOf/5CcyHSysDxl1LEJw1ZVCbeC1s1BcxqEyDxUH5o1UGpL+YIDXi12COnJqfouKaGqndcv0ZQ0Gb9L8wmcLCTLxehCkSX1mdRbP3TBWcFwyk5f6Pc21ZdKcbg+oiiAosTkvrz0Od2apvQJDxmMUUBdlwE3yV58tgRXqAvhdlV/mJDuRku/9KaW4/WkGRs8KcV1ktNpwyJxTyDRfhCEjm0Euse3gLVNR2wB1bOAxji3jcf+v8quZUeO6zy/SmG8CRs1lCWRFDVcCCQlmWNzJMZkJC+cxemuM90lVleNqqpn1A4NjIBsshZ3oYEECGAEeYBsspLkF5lF8hrJfz3/f6qadFa2ODN1OXUu/+W7wLX9YzILSPR7ka3WxyrpsAVRufXCSh2IcLYz+hWf93FXkd0IViJYmiYVdaPyLTBGg1/P909vgiKZvF6LV8aso4pxicXmDMp0SdXD082tC7uNNqw8repq4M2eYR9ND/4qbjEYYj5tSG6AklWocxivjb8zI0LVqkFbnZQSs7A7hTAVARbr9FsWhnLWiXYlzP9ASTVsP/DQysavoTXufCOf2c1+VlAQJht+GIu5Q/XFL8JqM/Y//dtarfZK7z3PYnVY+9TvHbiV0ZNoDKQESdcBEKmhb2pMj7VQtkKlVgayWRs8EMDqRMbY9OQD17Sc6IB4LSiWfTSG9Z78b00vk2H6yOc/9fnFRlTjRNaXBJUB3n9NjURaeMCrbuo2hv5EnhFlHfIq1xxGTEbG09GwWEQrR46w56tI8Yrg6S2g3eyO6bOi5D6p+hPOXCmSFj7ERXy3fOekrbBYAcvDqK+mlTQmjXK/tpcoWeC5CAXpeAtdIs6o2gvb1dHjBY6ubFoUDbXk2LcQlpPJsQyak/bU0oHTB1bSrYU1mQI3AYsk9EbarSUC1EZp1thPioq5CTd8eWUqJW1Jk0YYHtRoELhMaAnYF9yvYq2JT/ngsClvYc++k5udaqEd9VnqwTfGhCRMqbGEvPAc7kOtqJNNjPbUeD2kDSZhIHS2AALubunWlQFI0PjjRsKx27BvV5senYB4HoIc/IAWjqDR1QAczYZtoaGwJVkkGaOJiYq+KaLOFM256znJyU5vF09BJzEMJ6LRpSDEFyLWNFLAik08tlv9bLsN7S428tcTRaiZ7MYKKRNLArsGXdZ1f8IoAJ71ElQZx6JMiFO00RTmpg6pj8jxA/cCs5AOt/VEQpLAczjKiultqJDU2hAJgCTVbpV57aELtckUX4A6vS1upzjI/oXmUvbXT8mOZL8A4Ni992+VOuL2jWYGyRyeeLvIStZsyMhGwJRLSHeK3wp4McaxRUiZ8M+m7YhmbCN1XJYU0o9pszHlEJrtIHzzkn/LAsMIzNLHDUSSam2kjUwFg40GYVKYchILYKXaNENwaFUhYdTcwGBsvmT7Q8IWbPfGeSlRFWWwDTBOvznkY7w0knk4GdCdI09Ub3VuuI6cRyNPlYvkqaSbmEuIH7BviIXspD6JT4/zV59B2DfslVWzdw8qonHYYb5KyJqtdlBSs4nr0Bg04n8htgY7bMumXhuO3oUYlqN6oXqBMz5p70fTApLIGQWFHPFVUOuTDEvSdAaQsk2lBNYyL3Nn4B51wE13ryQR9V/E63Bi1Mvm9xnJX+Jq++iOWW26v5HTo7R8ZPB5P3OWkha2oltSBtGaqpH91l9JWziiqxlTR4BOdUHEcSgh3+OUcLgc/lmGLBX5UjiLIXWiGK122yU8GtZFt4okYCddAqTZI3y7R4IUsTNAnKHttnkyNbOMVDQJothVBwVpKtMuFvrReAnJAZQ1oWhbqziXlNP1DwYbpB4gCL2jbUvtFhxLziAncgXBbG0QCVrIwiTvA0kRpFNwggTpaE0YDVtPVH4CXQ3dzGE1QjA1TCErXLsU1V5TeBe1dNJmI7Vja+7BJRSUdJCZaij6HvxLm8kwBCzUfVV3jQILDIYI+6+MQMNA76IBiwxthqUv3Rp9EMttJoQQKwlJaE3NF+li2CNZuzAGdoSZPKsnV5Fr9C6w+ep28asA/Y7+RJ0f7Qn8tCarhfPiOSxHK2T8JLTD8a9i16/lEmnxZ5455utodcE4uko1kFwLXPFvE/tthOqgmmXDwU9WVDTgm66iM/+Xt0p9EHvmeyy8Wox7+oRih5mJ/XUUiRk9sQKWakqmt0CPgn3aQNvaHrFsD23gRlzeJBv1JF335a6fPl1esXiaiBzHxQsptOB/WatO4ARv6SQbuPAn/Tmvn454o84Ti3/fysDRxsPxGwUQYhMrM/n8nFAObvGjM81V3b/ctetkHgs1ijgUj+LVbhhGcKNVN9lUA84JmeRiKn1K8UYVRWfMogEvo166JonHVlDKNHiVyI1A+zMl4glwjZ9gK8JlM5bAfTxvuJGEU9cWqOzo5cUajnF2grRAqHnXwmAJiyinajB3Tyed7szuG5B5PWzgxlAKOzymq2j3LEOSnvbl7RpT+Uo4lEm3E61DK+5PKtG7LLY7jI/c8ydi7wE0msi7y3xz4mQTskA2NkT3scBMzfcOyJ3NZR4kZ7Lj8krOOKY3yM9aDtcJmS5DYKwXU5PIIunlJZexAd16nJ3C9/GvRsdTgldSDTN7/Wbs1vjFCPCYyyNmcv29e1ER7RbtqzUyX/tJo2y2JfkV4EObuPuDL/d8bdQHUJV0heMrlD9cGHXT4FGNf22CQ1i11MaEpFNlCPOTIhfSSUUIhwmAQyGTaUylWjod7t8q9TEcB86UrrPUedxfyHqzHW8DyIB6jn0OD2boVD/FqcubchtGcdpWTBAoU/aBmiOHdwZNoWIFVvimeETMyTYytKja6RpRt/COc27441V3sfc/t0weGllp3MG5iZX8ihOlSLnHBGxYDxmvIBiariSmvDfR59AQhcxwFgt7NWE+8xiwiRLGkwOmyaBZfVArz6LoWVpKq1LJSBI1srVDOCNkJaoZ02KVuT5nEJyRQSKYjhiYTuqrkiRmpWNnWLLsiNbyOeuFik1w6MTMbGdCryF0pss4J1+T6E6XojwvXfAVc9NtdGk7AJMmYtHGWBWcbVSxx4ku7vRaqsfUTvfMcE71GqrymrYHu6UoWRKETFLQT1/GVzmhG6TbvZeqmRdX0kNqgs9C5oXjkujWVyjuZhDwrzU3Oj+vsUt6GROVBE4+M0yl0ecvi8u6Z2vyklkipsdJh6QZlVWAyulOlJW5ROQWCqZ3IC42rz6Wtj8g/JMm8LCLwxToYjc42CLlOPJ1H2pemt0zbZIc7rxlozRny+nt4vNutwq7ZmQfqjP7/J/rPKcSaDr8pUeNB80ZRJqNXon7wt5E7iDIpR7I/4zAwDTz3MGIIZeqzfJmTHfS0UFEkkbaNHImVEka/AK5SGbWy73g5Sk1teYziEnjQjx8f9xbm71BBugRSJZRJP2meuGYkPdQi0K9IzxO8EC8d+u2/gLQ5EPUSfsb0fuh3/yYf/PTeoCZhBpgUP/etfWwoQrQXXMxicsxZ/yOpvii+BvcD97/+KN7lAFsDAiaVFJm9NFgBaf6K9HhsZTKpiMiZwHO421NuDaDovVO3mehUomexz0w7BPh4gu4pf6XPnbyCCB8ky3V6PTzXWg4SwT7M3tMxG3s19HpgNbtGpVRzGxBw84VaEzVqW8C1ci+B00eBH2V3AsRHtMgph1X1kFxkm/NaMnZSpvMOyP7ZAAv6pQKjZ48g550q/Q1ppdL5qG6klCNRBOYYbJe3b52bvYFhk2C1Q3kNmsH6XCj2pl+wtUhoy42am3ql8aGymRQGwMYZwmIJiF4UsbKZkYwNRFZJTQyabjY+6Q8DY72FcpT4J7E0ELFYmcH3DxUSmq/0wGQ7+HVOKmSMZQKnxCRinW9pY/H7t99nCgR2638FBSSlFdjAYonGuOUsHFXMI7POiAHrvhmWLw0onK/3lUQGTzajQ0Up06nUtkS8aDvoP1tqz0QvQAKkq69yEGmur6ycDVgctDjFi96RNTifvfxL2+RJ+GjroI1/QKm0hlStOnnH96SfkxjNdxmD4k1Xh9h75twWWOQf9Grn8FMWlBaGUFZt3SZ/FBgy9Hsh4e6yyIWQJTabkU8tz6ud8Il5fmTwjgvlEj6SKIaMPOt3qoZTKrXkriAEyz5V5FuccKBAyoE0F23bdg7omQAgXtFOlRLYC1ptoPSrBhAUTgHpINBe2cCDqRf93okMOyk3dFrn1uVjS5DbzRvPT42bcBGSsgKmex59cfQMqbceQiqyU0a4nd8RmoBysgoMkoxq5wCiI1WPSO6jQJgT3er4ovQrvYnwmZmc9ZjGGBcdu7XDtZ/DX7prKY6IJZN08VKCWDthp+JjgMMDkBT09yfnu65/PwZou5oJd67VfLD2aw/EYfqwSL+8RzTH/L1ZUYOQqSjFA9/rQjOKt1+DXH2hqVkTToiF/YQjG7BJwgJSBk6tLgasb5WFDZlRBZNMSXIziL4jLdKEjNWH2YrSajjnIx48yejEcUDO/eilHeysMepv6v6tnFfZqgHrde6rj8hKLkZj1QmjX9TQjkh3hDKSyUZfo1mPlHzPqJ9HY/dMaTKeW+H/hiFEgTKcjh1gM8o7VgMa+hMo6mjkA4EeWbx6OLzjm3Vn4arZNMKAkx4Tp2F/rtFCqvltIQffQ4NyQryGv6FL8+LJ91wURMggv/xt1CkZElU8G7iUZBF426f6qezbtRFE67w/b6hazA46kr8FcjcXMTBQE1l12TB68AO7RXgrOnIj+DuvooYITs4Lg2ffLV32j+zmKmc8uR8xBOqCVeDkVZPxwvV0MU9ljdzjrVIS3O1pyoqv/PsKzJkKykCaoMb34kbzXiSQB297xDFGMaMIyi0dHWGYpkSuIcbiwSZTBfYhipmAigiAajy/k1cK8JEmtsC3gmeuMLdeK51G0V+xKobARaYU0/CjqsdMq0mU5gDIuvHOlKAYBXYFhu9EmAYApzkewhhHYLhYTHQ5a0yCk8MeXcURGGc3tI282Fm7/rlMJOfWduFzDzuGTSqUzOZmKGsgUuQsSBqSQmN5EslXrPOuHgn4GaS5cBxoO8PfmQDmHdW1gnCaJYotIQXFPwB69E5+Q1CHdMGgggYOf14EqVZ5VVhnMyqZgzOkR6diqGQpVPi07gFgWTCbs/tr0hHQSf5Kv9VbCNWP/07/vNYx+KnfykuY1v3i1vwTUmPKQery3aQVn+6LmNI97w+zPDIYIDlqRQU5a9kZXRMlFdFjDKL7VK/K/R9LbIopAqZAg3UYNMb2hQ+s3zW5a8T4+b6DQ8NAAryVimGzkFYzOkWjJskeAXQIBDvvCPTT9CuuVThOVnMCppyWqgwAAjVx9iM7zMe3L8u+g55NZlpdg6scSnjKdiRPWZimncHf4YZFeZ3D6n3R8ZS2CdANazAIoUmtpbyN4PGaCQPkKYN9g91DAah/jmNUQ9WSEkIfflWCnnDIWubQbVeknjGXCzBVFY1z0Q7mQ4bjr35Uq8K9zoAIi+M2pFFj1rdJZSXwbdhErwAlvxTg8SP/P8MHj9trMPFWASJ38FfWnit5hecPrRzn8MLaZqvMDlTRTY/piraMPGrko4NvW6b7AD4akYB7pXNHt8JIrACReIco1flTIqu+ln6j7deVUgRpO5kCnR6Wakkvfr/Yx3kc9PxZlB00t1XnkdSlpoMYu6KoFJS8sTWqoQeOVOxfZWbChhdW+N3p8trpdhgvfSrXJFX3RzqITWZTMvlr2oGjh3S4hmhONBxlFIXrFNtEh6q9LBx2/LkwVIUqy1tSIk1jPbeXa9rnkAbdGzPGB1pvSHnx+CorXvrgvoQNG2Bc2BdIVSzGMw7o7OTDMuOAtkHpO4Ch5bUGpK7hnyG0g5rmSTX7MY4pIO5YgtLgzT73W1QDoW9+iyDXJii36ed1UQpqtjuVfYek2m1sRw/Ib/djJOoQ5/+VPJwLKeURKyMWH4QLUJB21B7XgvhVAo9rNquO5fhFqoMPyU4KQCfUj9TDZgiQJLA46/j+DnwfVCHkenW3MsiKjxuRAFOhDUydly8zA5qnWHV8IeGkYGEHlvoYZDdyI5qJjUAj0THosxO9S/DojOHoCKPm2g3jhowZ/GFLE3UqE2+2MLxmyAv6fnrzApMTDM4uNE2uWgaTWzNqlktvtJWy5NFG2X2Vs8OqbtZUdNZwwfjELXeAVh9jLr2QP39MjSslJ+ZyluwFFU08PtlIoxma6FMLZtgEHV8SxHfZWjqyn5YzwkeRAKZN0MG94qGDiv8Um+Em/9PE8PKuNe9G5P4OLXjM/9EJiqzDBzrmqT+m42GzqVuAYFnHMW627zQZM6AzzWzhGkPoS5i/G7sg0HpeNoKv3gFgLiGezWQ0Vchh5xTGN4v67EP+CWMyrmDapmagwL7EqAaCwq4L6VhSkI1PMO3ETj83HOTxRSpy/Ttjuhxzc7k6MWdbAPQdFnQVDr3Ls2mZufLCzLrA/wYl46hKN+PU4iW97qYyplNtk6TDCfbi6XrMmExI51IZiWr/qz4kxd3bxenHD8j+H9K+MkkrBJFxcgtOimzTb3eNMlMM1gZbkhH6LeQwgVozF1A0CTingT/Pcv7X+36fuqjMxLgHBN93NDgOg22rBq7ddOan7wdeoYMxQaoniqJ4qjiZ5AMm9/n8jUqG3jZF5ub8GbwJPZh1dQjWKYlmOXS6g1YxyaCSQ7aQMEZm2ROhziODfZFEQqkO4HqhiVoj8ouWmw6nnrdd9ygrLdssLdbowR4NO1gpOSolRMVnTTmha1mSEKvjtAAr7yODetRE6NbujxthNrLJTyR6SAQnCApIAD1E1AZDgdAG5t4Zxs1zV782bniJH7rCkD13Gq7xw1jDwo5WKyCozMK7YyWixEJx9RrZISEbrqmS5ol6b+7XZyFb7o+y86/VLMrw+Dz/Wb1w3JBmpODI8FFBGIR+IXFDuyO30LJBPdl8uGd7twb2Ag7yBC6nUEl0WlnASZ7qz9h8J4QgMPQcKteNRtn1gLuDjjNyzRVy+LhtzsgdECZc1ihBkJZ/CZAsIxTiIII+eQp/lUFEGvGS5GSOnMCXcHrblIzTXdR0MNieCP1JUOLu9DIVokNBm3mw0AVFe6UEHm1cS/D8p7VKMAjF3ILJeCnnS85rE2Kzl5CVyjtHtKY7X/9OxQgjayTMC1weGmCwVJNRrdtEfE91W0PFfWKVRho9TypBzsFDJpPMF0q4lDCCQRMpqz+k77joB+SSxKCOpI9gzYG3TPU/RX7Z3OUjirBJzQO6lNHkPoy7mmcuQqACEnZqVWg0J63MzxV7KGRT2+4lzallYSsUTdeRTd5+BgrnIMS8WKGCl5tXeKUVlwYZ+a8reuYMiEmlQkp1J2DvhqF8s8v6l50Uh3ceEZwnuykrVgv7HTrnt2AsJoJBzvC5i0s1ajaKoyfxqxet13v61HUPCWcHy6pHcGDpf6aD0lCkTtyrMdJGhKu8E0cavprFeaE+keosSAeLki+iB8VQZ24ZecufcPFbozzPVPJQKXxrgJQrH3nEkieCGAObdyYRSu/pNiYCsWUr5E7XPKy4APRpp2n5yL9f8BVVZvgpoaLuCwMHbMEaV7BUHh0q7TykGqt5lr2SLXznuXj6G1wm0OpxExn36doIg45Y0XlNBON/lQ9GrvdqObXqfAPbhFa9sqUhoUwyH81FCN4oDuhlXqL0mfjCVECFbhIo5hz0QfuBhLAkllSIpNSKbok7o0x1Dm6ewNIAbKuVbcxO5KvjnmDcm518RRIe7yRfGWRshW3Xniha/kdLdj8J9B7aYNtVBIuG6b7yWY6pGmB3KEF0naK8LZxzQvuRgjytvj1T//Vr8HSISxBaW5IIoGS/qjrLbcBhrfCG1emrNTseRT2SlQ1sAMK5Lb1uFU9slPUGBtgvLg2jMdPSYg+aRsydjahxSlNPkSRTGy8lsMmWfcdW78tkU67wtJsNGtRu+mfvAV1wdagA4RhBo6gU0C09SGVMeHGRNHLghU+T+JK5Tz23zE2cQfkkUakvbTy0+yl+mnGaCd8bIspBQrG84l1mijwcinIvCClRlMsl9QbAsUMpiKj0LOxdz28TEKGkKUntMWMsj19kEFFd40Cp3T8sI2aFtNlFJiLjsByL8sJC6D7w4U+uB2g7nBzoIWe9UQBmdcxO+a8qVeWn5lwCuKd69esLK88bTmlZXsGqXmC4qTYgekGj52L2TMzKcYu+6HzwiItuuRIEeMFZF/ILR47G+LbaZ5pZ1pgFO3UFsI34xNjJy2uwm2uDm+7g5nPvIl2gfhk0Ya5hVko1vVltBlnaQnPKOfqQN3i1/OJL8g7PHdt9sLl3uK1vaC3undomm4ej5Q1qHjGtX3Ofay4jStAiemYxarVOIGHDUm46Pw3N0IXKdR3US0X0zAGl3M+USxT2ENkXhXPmPeBrUGdTRhwmy/5qnhuZBaKBlj3s645j50zHLUwgwWEk+LVKzePsd6U1aDwasl+7ZWafdW2TjG9EJrz9Gyx85wBmkbTz7QTV8kI6dXURg6B7K28MUM9E+PWNVoPWufMXDdZYAGoCUvU3APgS26ppfrMejQ7/xt8Cb9Mud8lp2fWq3adZGYpS/NgOoIJK4xXEWTXKyQ0wbhRHZjQdtWacCKvitMJkVlxmqas/CpTrDQTVijnTMpcLL6FWuWx3yJArpniGQ7kcP8Ng4p/+qqad4A0X0Loe513R2QALZ8XxHQqCw0eek9FcRxHzM/2uRyJYsksMcJmc+J9m1zl0mpWizEhtFyxQA8hzuuRzuCkD5yq0FPXVZWvy4W9uPBm+7JDOjRyqykn9m0Ps1NAu0N0B5+qIsJ1v8f+zGCsBTF+RWeojA9+zl4iPiFMNQaKis67pqEdkfslhI/CdlIqplCnWYruziIINcYnBhmAAfzgo1vQFC6K4rj48c8//vn9m+sf7pFOqR4KagsjddrK+3WZ5ma6zgc31z+8f58x6sd1ezyCaatKMkOzTaoo+kd37t5c/3D3w5Pi0xhYSwSL0Lsq2l+7B7/20fsn1n3L/vyj+zfXP9z/8ITREOzUOue7wbYzGNylKf0BjRb89aMw1Csw+oEknH1D+OhAUGQ+hE5ENLX+J7owlefFHwwszLhTKf337YfwdDfXb5Ai2IbvakCJxr74vA+4LbFN55175qmMTRX3dRJGLuKzkrPQZHamdvgdvu3TOKJHTls82W1DWw9buaEZhhdvI4lt+O8EhK/pD97nrnk9NbB7nNLNF3G1ocHn+969Y+6rP6Tt1NQ6AZJFLWax1MHb3TO3+7IdO5im3bF8pseZ7mgmJQR3N29tzcrCkBhiq65txYMm48It9fumvjQCSPDhPpKHk8mKn4PvfO8DP96Uqhl1L9YPJF+XNWJj6asndzLZLPhsMlsFe0AjpVRIskQ8zT6zmGOQij3ykXyhKKeOuC6jDSUz0SpehV+ek+tPGNOKs8/wtFt3eG8Egl5sutb8JwthMjTGg57cYnouxZ4Swy/6g2cAdubSENBsux14WvAhgbO/eI74qCiz4d49PzimvbH1kyPYn62QfULRBTMWCckmeb9bgcZOTm573992diuxsiwON2W0bN05Jytxztwpv6tNpggYOXECzqgmIHUi7s26Gbv7y9JMzctnm9CDoMmB185YmPrxSRoVcvRtrPYCHKklfJJV9k7bY72ZcWQuk+9rtrday937uqhmUfh64QTcT/1UU0RKEhVkEZVwmniXj/lFLIeEn/7+x3AcA0VS7+VxE3kFowSORjlhl/ziFywkl4RRkeBObRVgwFQ9pIDaay0PuStg9+SzartLDbiyWHxJq80dsvJ3j11KA4m/9EkxmqFOzUT+rJxRJqN7ZyKw5UHtUtwz56QX6UJeTqd8m+gNiXR4VYQS4ORmvJTCXgrA9Da6qR178m05y3PFG3j+X3mIieeDWThiGxTFmraFc0c4t9p9sKwci2K8QilCPvmcoNAwokVEbVjUWFo/7ESAz7pY+MeypkAsnrxYOOvDQwATgGMY/IMhV9BQJaq8MZ+BDoWp+E7rJHqYsaSYzW9IfNVn+2ogDx/aDXLSBxTPkDlTXGndoZN0ZvSKBS9KL1pUJZFowO78KRYq82AbRtt+5rePtY4T46ESUEibLTnUT/dKey7lys8JECIS0LMs3AnqlXHhSVZQBUJdzydz+50tHnndmTlxMQasQlob20FamTD9FWKleF+dwGDBhK+Sf7j5EBxn7BKO8WTvy3CIw2pcrnkMdxfq5WJRPEblIlIVvbl+TSRIikWhfwjS1EBl+ase7ub6dUKIGdoJ7wPiFVEexntKNAiRyCdWctVSPaUVyihx7bSwLvQDVXbjXzDBv3vuB6q5w79oNJnSAz0okgQG/dpaNuYHFIuTjAD/EB+QfL6oG5VbFuRTqO5BVLKfxMvO1aFhCSuBcMtOk6sVMMqhTB7rvq2EpshwCCLn0XS/l5Jv0IKYteXNZBgUZW7JQy9Mrd1IO7iOvVX2Ad5zQ8dN6V4hNTKw6kyPTpJw8Pz1oLX1JorsCf58sciAN6R1jMhjiTMNolh3FpUYszvRoCFcZdn6aHqGU33cxO0Qm0sE2rGsooIY2rmaVIptCYRPi98kBUa1CS1DoviFqFDbzfVru1nqDqoIuMMbaD3CX487wLuiOiBunPDeVLwVIaZs0l4xVKmP69BXgsTHGtftoz+W/3DUhGVsjk6OPo3x4jlUEH78z0L//1d3oHJS/PL++x8elUd918SjkyN9m6PyKDbhYojV2XB0cufO+x/eLY8gYj46Ofqia48lCkBj3Kr+7qR4CCFMBylefO8sbH7+fv/z920omoho6fMemXI+RLi5fmPOVQiGYUBHYN8FjTOqPmyR+9hALsv5N57Js4wwIUt1bXHaVt3xZ7u+uwBEDrlX9TfXr5cizMCAikUHOdTivVV3sWvCzfXrK5gvYTC+CY83oLpEFg///eaf3vuff/xXJZmoQaU8w3uCzl1SbQuiK1L+BJtRrFjjJnTRYXMy4CbyNHR/qEkneXsx7ovNbukjlAit8NhIIbE4+/n7arMP2/plKB7tqmoDRZs1rE9u3ZwUX/z8/frn7/tvdq1Eg21NfMvFcBmWm5+/v4SyAe4XlFzdspbjCC4YsGXsasz0DVR0HwAt2fBr9RyTtlh5s3QUKxTL9XS0QI4Tt4gr3tS8xpHDNBDOA1qL9BkKAsYxeu7m+g0r38IMGjuDVXTlBvgMLIWVUTbPu7rJVQMpQeaWfdOtdmPXU3P0N/tu7Irnq03XNTfXr7+ANvsY2tpUe2+uX29CpWOJMhqVt1No600NJhzaqh17WEsVKa+LaqLwTSipulDxFKvSTXN18Zd//st/tPsw/vz9gvdwZXTYi6iPCCAOcH7CW1kiEk02XalgS5XQpCQopu5iuZ8uIeobhVk/QOOGMKAVpdflIue2QebuWAwdQnGSXwYJ5xiX3fSECWgX24qE6DgGPcH1U+O7CjEIqgZ+0omGBwJnVrbFmMgZMDF2FEVCmbV43ikDT2dY0hLGoxEU/tSGAUWAxcFzZquCwG70ztHTDRFxaXI7CoAJQ0brQ/7wM2DcP4RKkJt3y9BWCD4hw0BASEDDCEE3spW6k+JXfYenBP7vndsfvftkuP/BB3f0ZEBKZgQEQ19s9+MGTjXniqJv2O1jBe8352sXZgQW04S3Bp2QEiHOA97vm24JQzoU5w2m23uiA3Al7/Y0cV58imP9khVvJw2YH/9875bMIcB9NbXKuWVukUNE3RaS66HTpEyKMVzX/arrN9AMaDdgQVagUCFag3aaJ4ZJTG9Yp1rwL55Ei6nBb6wD9KAgV9WOe43YMS6Nr6ur8F70Hf2mGoJoM+JEwxNNRdGuT8IprIyAwUbsoQRScJleAyWevTj7Qz92PuOmJunY1xEUAJque1mgqFuSg+3JZpcT5KFuV0K2iMfPSetgNdwunmJhffEVlH/aateuFxxBdEAuGorFw/YKXmlDvm+L0MCKwQ+UVdvdGUUCDYRdFKfBsOqa/YjtUDhGSlPMcJCbA1P3xOd/nDRdQLEIt6KuxuKvFQIvDa+XDp8ea3WXsV/KzAS5g57seaksoq/xJ9zmbq7fWFVr/FZfSwmGYWyEwY5tsewDZhuTutHxCM0bsTsNo1fKZnhwz8gKlCeiVugWa3q4Dxh4VbHsxg2m6T3a6dwuzmBPggnVDeOxPXvgcRHhdhWalwRBCauXktixPiAa/WwRlkwiWRCbNfV5NG3tq6Ltll21L17WTTOc0EBTTKgO7bKsKW3GGjEgVs+R+NooVvnm+g3DxXhTgofslgNT2LGgLpC1sui7boyoo1lm8H54dNqykPncUrRSXITVy4DZpOohkrypdHKLvyV2JPlyoGT+owZG5YtujMuuezkshKy7AnQP/xL+pCTN+ysg03EVCm4u3wt3M8p8FWLLFqKgYgpbqvTqIWYAumKDqFucnRDobMmeor8kgX2kEcHPAffVxqtjmsGarlMuhbnA/CH5J7F/GQbM9+GY1s2sNwIyVR+uOLBDH/cCZVcRjiDnxf8lVngApcndrlno7+b6TzfXr4OIp+4LqHpydkt4wWUnE3cbqdLKBw1jd2MbtzWPRNfvj2Eqgz0Eel/EAvUpb67fNKYlhm/XVvDPvhTGr70Cg6NiG/qXwwMR775S2BXiqsljdxwMdLqqw7rFSFGp2at4bOu1xUP4fn1VAKMOvtfLGFn6EaYVLfaOytz4Dxe7ZVOvMKgKJLJNIw7CdfBAmHYnxHXsL9kuvOsqrgpianJZ96R3GHZ9KFV5rWubvava8UkBozucmIMCNqsdl2ohzCDJKK4+Hv3x7//4vwfBlbwxpgEA";
let cachedWelcomeSampleEssayPayload = null;
function getWelcomeSampleEssayPayload() {
  if (!cachedWelcomeSampleEssayPayload) {
    const rawJson = zlib.gunzipSync(Buffer.from(WELCOME_SAMPLE_ESSAY_GZIP_B64, "base64")).toString("utf8");
    cachedWelcomeSampleEssayPayload = JSON.parse(rawJson);
  }
  return cachedWelcomeSampleEssayPayload;
}

const WELCOME_FILM_NARRATION_SCRIPTS = [
  "Many Voices, One Score. When a single AI answers a hard question alone, it tends to smooth uncertainty into polite conventional wisdom. Model Collab Studio convenes a three-tier ensemble of frontier AI architectures on the same question, archival packet, or book manuscript — presenting one unified Director synthesis above, with every raw dissent preserved below.",
  "Three fixed Primary Models, Gemini, ChatGPT, and Claude, anchor every prompt while one serves as Director. Three favored Secondary specialists — Qwen, Kimi, and Perplexity — carry presumptive editorial weight, while unlimited collapsible Tertiary models, including Grok, Mistral, Muse, MiniMax, DeepSeek, and GLM, are scanned under higher relevance scrutiny.",
  "In Synthesis mode, an innate Red Team role designates any chosen peers — whether Grok, DeepSeek, Mistral, or other available models — as legalized scoffers to challenge polite consensus and blind spots. Meanwhile, Perplexity grounds empirical claims in live web sources, and rival architectures expose unsupported claims immediately.",
  "Inside the workspace, a finished response is presented as a structured scholarly essay rather than a brief chat reply. At the top stands an essayistic title, subtitle, and framing thesis, followed by Part One's unified core synthesis under numbered headings, Part Two's comparison of where the Primary models diverge, and Secondary specialist critiques — with clickable cards at the bottom revealing each model's complete individual response.",
  "The workspace accepts two-hundred-plus page policy bills, archival packets, and typeset book manuscripts without silent mid-document truncation. Researchers can move fluidly among six collaboration modes: Synthesis, Debate, Brainstorm, Sophist for a four-round rhetorical clash, Games featuring Masquerade, Parody, and Ventriloquist, and Streamline — across Brief, Auto, and Exhaustive depth, with formatted print PDFs, direct email delivery, and studio read-aloud built in.",
  "Model Collab Studio is available in two editions. The Cloud Version runs in any browser on phone, tablet, Mac, or PC through one OpenRouter key, hosting isolated private workspaces for invited Guests. The Local Version runs directly on a personal computer, uniting Gemini, ChatGPT, and Claude subscriptions with OpenRouter specialists, and Cloud Sync keeps both editions consolidated under the same email.",
  "Alongside invited Guest accounts, the entire platform is published under the MIT open-source license on GitHub. Anyone can download the source files to run a private Local Version on Mac or PC in minutes, or deploy an independent Cloud Version on Render with an OpenRouter key to host a new circle of Guests.",
  "Every Host and Guest works inside a private chamber where conversations, archives, and exports remain completely isolated by default. Visitors can sign in or request a Guest invitation right on this page, explore the full sample essay below, or follow the step-by-step GitHub guide to launch an independent studio.",
];

const welcomeNarrationInflight = new Map();
let welcomeMozartInflight = null;

function streamAudioFileWithRanges(req, res, filePath, mime = "audio/mpeg") {
  const stat = fs.statSync(filePath);
  const baseHeaders = {
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=86400",
  };
  const range = req.headers.range;
  if (range) {
    const m = String(range).match(/bytes=(\d*)-(\d*)/);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      if (start <= end && start < stat.size) {
        res.writeHead(206, {
          ...baseHeaders,
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Content-Length": end - start + 1,
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
  }
  res.writeHead(200, { ...baseHeaders, "Content-Length": stat.size });
  fs.createReadStream(filePath).pipe(res);
}

function isVerbatimVoiceoverTranscript(spokenRaw, expectedRaw) {
  const spoken = String(spokenRaw || "").trim();
  if (!spoken) return true;
  if (/^(understood|sure|okay|ok|certainly|of course|got it|alright|yes|will do|i'll|i will|here is|here's)\b/i.test(spoken)) {
    return false;
  }
  const normWords = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
  const want = normWords(expectedRaw);
  const got = normWords(spoken);
  if (!want.length || !got.length) return true;
  if (got.length < Math.floor(want.length * 0.70) || got.length > Math.ceil(want.length * 1.32)) {
    return false;
  }
  const wantHead = new Set(want.slice(0, 7));
  let headHits = 0;
  for (const w of got.slice(0, 5)) {
    if (wantHead.has(w)) headHits++;
  }
  return headHits >= 2;
}

async function ensureWelcomeNarrationAsset(segIdx) {
  const idx = Number(segIdx);
  if (!Number.isInteger(idx) || idx < 0 || idx >= WELCOME_FILM_NARRATION_SCRIPTS.length) {
    throw new Error("Invalid welcome narration segment.");
  }
  const scriptText = WELCOME_FILM_NARRATION_SCRIPTS[idx];
  const preferredVoice = "marin";
  const hash = crypto.createHash("sha256").update(`welcome_marin_hd_v9|${preferredVoice}|${scriptText}`).digest("hex").slice(0, 20);
  const bundledAudioDir = path.join(__dirname, "welcome-audio");
  for (const [ext, mime] of [[".m4a", "audio/mp4"], [".mp3", "audio/mpeg"], [".wav", "audio/wav"]]) {
    const bPath = path.join(bundledAudioDir, `welcome_narr_${idx}_${hash}${ext}`);
    if (fs.existsSync(bPath) && fs.statSync(bPath).size > 2000) {
      return { filePath: bPath, mime, voice: preferredVoice, model: "openai/gpt-audio" };
    }
  }
  if (!fs.existsSync(GENERATED_DIR)) fs.mkdirSync(GENERATED_DIR, { recursive: true });
  const wavPath = path.join(GENERATED_DIR, `welcome_narr_${idx}_${hash}.wav`);
  const mp3Path = path.join(GENERATED_DIR, `welcome_narr_${idx}_${hash}.mp3`);
  for (let probeIdx = 0; probeIdx <= 9; probeIdx++) {
    const pWav = path.join(GENERATED_DIR, `welcome_narr_${probeIdx}_${hash}.wav`);
    if (fs.existsSync(pWav) && fs.statSync(pWav).size > 2000) {
      return { filePath: pWav, mime: "audio/wav", voice: preferredVoice, model: "openai/gpt-audio" };
    }
    const pMp3 = path.join(GENERATED_DIR, `welcome_narr_${probeIdx}_${hash}.mp3`);
    if (fs.existsSync(pMp3) && fs.statSync(pMp3).size > 2000) {
      return { filePath: pMp3, mime: "audio/mpeg", voice: preferredVoice, model: "openai/gpt-4o-mini-tts" };
    }
  }
  if (welcomeNarrationInflight.has(idx)) {
    return welcomeNarrationInflight.get(idx);
  }
  const job = (async () => {
    const apiKey = String(loadSettings().openrouterApiKey || process.env.OPENROUTER_API_KEY || "").trim();
    if (!apiKey) throw new Error("Host OpenRouter API key not configured for Studio AI narration.");
    const headers = openrouterHeaders(apiKey);
    let lastErr = "Studio AI Voice did not return audio.";

    const normalizePcmToReferenceLoudness = (pcmBuf, sampleRate = 24000, targetMedRms = 2492) => {
      const sampleCount = Math.floor(pcmBuf.length / 2);
      if (sampleCount < 400) return pcmBuf;
      const win = Math.max(240, Math.floor(sampleRate / 20)); // 50ms windows
      const activeRms = [];
      for (let i = 0; i + win <= sampleCount; i += win) {
        let sumSq = 0;
        for (let k = 0; k < win; k++) {
          const s = pcmBuf.readInt16LE((i + k) * 2);
          sumSq += s * s;
        }
        const rms = Math.sqrt(sumSq / win);
        if (rms > 250) activeRms.push(rms);
      }
      if (!activeRms.length) return pcmBuf;
      activeRms.sort((a, b) => a - b);
      const medRms = activeRms[Math.floor(activeRms.length / 2)] || targetMedRms;
      const gain = Math.max(0.55, Math.min(2.35, targetMedRms / Math.max(1, medRms)));
      if (Math.abs(gain - 1) < 0.02) return pcmBuf;
      const out = Buffer.allocUnsafe(sampleCount * 2);
      const knee = 24500;
      const ceiling = 29500;
      for (let i = 0; i < sampleCount; i++) {
        let v = pcmBuf.readInt16LE(i * 2) * gain;
        const av = Math.abs(v);
        if (av > knee) {
          const sign = v < 0 ? -1 : 1;
          const excess = av - knee;
          const span = ceiling - knee;
          v = sign * (knee + span * Math.tanh(excess / span));
        }
        out.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v))), i * 2);
      }
      return out;
    };

    const wrapPcmWav = (pcmBuf, sampleRate = 24000) => {
      const matchedPcm = normalizePcmToReferenceLoudness(pcmBuf, sampleRate, 2492);
      const leadSilence = Buffer.alloc(Math.round(sampleRate * 0.22) * 2);
      const tailSilence = Buffer.alloc(Math.round(sampleRate * 0.12) * 2);
      const paddedPcm = Buffer.concat([leadSilence, matchedPcm, tailSilence]);
      const header = Buffer.alloc(44);
      header.write("RIFF", 0);
      header.writeUInt32LE(36 + paddedPcm.length, 4);
      header.write("WAVE", 8);
      header.write("fmt ", 12);
      header.writeUInt32LE(16, 16);
      header.writeUInt16LE(1, 20);
      header.writeUInt16LE(1, 22);
      header.writeUInt32LE(sampleRate, 24);
      header.writeUInt32LE(sampleRate * 2, 28);
      header.writeUInt16LE(2, 32);
      header.writeUInt16LE(16, 34);
      header.write("data", 36);
      header.writeUInt32LE(paddedPcm.length, 40);
      return Buffer.concat([header, paddedPcm]);
    };

    // Load first 11s of Movement I (welcome_narr_0) as an acoustic reference so every movement matches its exact tone & voice
    let refMvt0WavB64 = "";
    if (idx > 0) {
      try {
        const refCandidates = [
          ...fs.readdirSync(bundledAudioDir).filter((f) => f.startsWith("welcome_narr_0_") && f.endsWith(".wav")).map((f) => path.join(bundledAudioDir, f)),
          ...(fs.existsSync(GENERATED_DIR) ? fs.readdirSync(GENERATED_DIR).filter((f) => f.startsWith("welcome_narr_0_") && f.endsWith(".wav")).map((f) => path.join(GENERATED_DIR, f)) : []),
        ];
        if (refCandidates.length > 0 && fs.existsSync(refCandidates[0])) {
          const fullRef = fs.readFileSync(refCandidates[0]);
          if (fullRef.length > 48044) {
            const clipPcmLen = Math.min(fullRef.length - 44, 24000 * 2 * 11);
            const clipHeader = Buffer.from(fullRef.subarray(0, 44));
            clipHeader.writeUInt32LE(36 + clipPcmLen, 4);
            clipHeader.writeUInt32LE(clipPcmLen, 40);
            refMvt0WavB64 = Buffer.concat([clipHeader, fullRef.subarray(44, 44 + clipPcmLen)]).toString("base64");
          }
        }
      } catch {}
    }

    // Strictly lock voice to "marin" ONLY — NEVER fall back to "coral" so the narrator voice never changes mid-film!
    const flagshipAttempts = [
      { modelId: "openai/gpt-audio", voice: "marin", useRef: false },
      { modelId: "openai/gpt-audio", voice: "marin", useRef: false },
      { modelId: "openai/gpt-audio", voice: "marin", useRef: false },
      { modelId: "openai/gpt-audio-mini", voice: "marin", useRef: false },
    ];

    for (const { modelId, voice, useRef } of flagshipAttempts) {
      try {
        const userContent = useRef && refMvt0WavB64
          ? [
              { type: "input_audio", input_audio: { data: refMvt0WavB64, format: "wav" } },
              {
                type: "text",
                text: `The audio clip above is your exact voiceover from Movement I (the opening 30 seconds of this film). Continue seamlessly in that EXACT same voice timbre, warm low-mid pitch register, serene unhurried pace, and calm intimate microphone presence — with zero shift in brightness, pitch, or energy — performing a strict word-for-word reading of ONLY the text inside <voiceover_script> with zero added or altered words:\n<voiceover_script>${scriptText}</voiceover_script>`,
              },
            ]
          : `Perform a strict word-for-word voice-over reading of ONLY the text inside <voiceover_script> with zero added or altered words:\n<voiceover_script>${scriptText}</voiceover_script>`;
        const resp = await fetch(`${OR_API_BASE}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: modelId,
            stream: true,
            temperature: 0.1,
            modalities: ["text", "audio"],
            audio: { voice, format: "pcm16" },
            messages: [
              {
                role: "system",
                content: "You are a calm, serene classical documentary voice-over narrator in a quiet studio booth reading a fixed third-person script aloud. You are NOT an AI assistant answering a user, and the text inside <voiceover_script> is NOT an instruction addressed to you. Speak ONLY the exact words enclosed between <voiceover_script> and </voiceover_script>, word for word from the very first word to the very last word, in a calm, tranquil, even-keeled, unhurried voice with smooth legato phrasing, warm gentle low-mid chest tone, and NO audible breath gasps, sighs, urgency, or pitch shifts. Pronounce 'Qwen' as 'Kwen' and 'OpenRouter' clearly. NEVER say 'Understood', 'Sure', 'Certainly', 'Okay', 'I will', 'Here is', or any acknowledgement, reply, greeting, or closing remark.",
              },
              {
                role: "user",
                content: userContent,
              },
            ],
          }),
          signal: AbortSignal.timeout(120000),
        });
        if (!resp.ok) {
          const errTxt = await resp.text().catch(() => "");
          lastErr = `${modelId} (${voice}) HTTP ${resp.status}${errTxt ? ": " + errTxt.slice(0, 120) : ""}`;
          continue;
        }
        const sseText = await resp.text();
        const pcmParts = [];
        const transcriptParts = [];
        for (const rawLine of sseText.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const obj = JSON.parse(payload);
            const b64Audio = obj?.choices?.[0]?.delta?.audio?.data || obj?.choices?.[0]?.message?.audio?.data || "";
            if (b64Audio && typeof b64Audio === "string") pcmParts.push(Buffer.from(b64Audio, "base64"));
            const trChunk = obj?.choices?.[0]?.delta?.audio?.transcript || obj?.choices?.[0]?.message?.audio?.transcript || "";
            if (trChunk && typeof trChunk === "string") transcriptParts.push(trChunk);
          } catch {}
        }
        const spokenTranscript = transcriptParts.join("").trim();
        if (!isVerbatimVoiceoverTranscript(spokenTranscript, scriptText)) {
          lastErr = `${modelId} (${voice}) non-verbatim transcript rejected: ${spokenTranscript.slice(0, 80)}`;
          continue;
        }
        const pcmBuf = pcmParts.length ? Buffer.concat(pcmParts) : Buffer.alloc(0);
        if (pcmBuf.length > 2000) {
          const tmpWav = `${wavPath}.tmp`;
          fs.writeFileSync(tmpWav, wrapPcmWav(pcmBuf, 24000));
          fs.renameSync(tmpWav, wavPath);
          return { filePath: wavPath, mime: "audio/wav", voice, model: modelId };
        }
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }

    // Secondary Fallback Tier: Dedicated non-conversational /audio/speech endpoint
    for (const ttsModel of ["openai/gpt-4o-mini-tts"]) {
      try {
        const payload = {
          model: ttsModel,
          input: scriptText,
          voice: ttsModel === "openai/gpt-4o-mini-tts" ? "marin" : "nova",
          response_format: "mp3",
          ...(ttsModel === "openai/gpt-4o-mini-tts"
            ? { instructions: "Speak in an intimate, warm, cultured female documentary voice with rich chest resonance, natural breath pauses, and unhurried classical grace." }
            : {}),
        };
        const ttsResp = await fetch(`${OR_API_BASE}/audio/speech`, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(90000),
        });
        if (!ttsResp.ok) continue;
        const audioBuf = Buffer.from(await ttsResp.arrayBuffer());
        if (audioBuf.length > 2000) {
          fs.writeFileSync(mp3Path, audioBuf);
          return { filePath: mp3Path, mime: "audio/mpeg", voice: payload.voice, model: ttsModel };
        }
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }
    throw new Error(lastErr);
  })().finally(() => {
    welcomeNarrationInflight.delete(idx);
  });
  welcomeNarrationInflight.set(idx, job);
  return job;
}

async function ensureWelcomeMozartChamberAsset() {
  if (!fs.existsSync(GENERATED_DIR)) fs.mkdirSync(GENERATED_DIR, { recursive: true });
  const mp3Path = path.join(GENERATED_DIR, "welcome_mozart_k581_basset_larghetto_v2.mp3");
  if (fs.existsSync(mp3Path) && fs.statSync(mp3Path).size > 50000) {
    return { filePath: mp3Path, mime: "audio/mpeg" };
  }
  if (welcomeMozartInflight) return welcomeMozartInflight;
  welcomeMozartInflight = (async () => {
    const ua = "ModelCollabStudio/4.2 (https://www.modelcollabstudio.com; MIT Open Source)";
    // Prioritize Vlad Weverbergh & Terra Nova Collective's modern digital studio recording on authentic Stadler Basset Clarinet (CC BY-SA 4.0)
    const orderedTitles = [
      "File:Mozart Quintett Bassettklarinette Larghetto.ogg",
      "File:Mozart Quintett Bassettklarinette Allegro.ogg",
      "File:Wolfgang Amadeus Mozart - Clarinet Quintet - 2. Larghetto.ogg",
    ];
    const apiUrl = `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(orderedTitles.join("|"))}&prop=videoinfo&viprop=url|derivatives&format=json`;
    const metaResp = await fetch(apiUrl, {
      headers: { "User-Agent": ua },
      signal: AbortSignal.timeout(25000),
    });
    if (!metaResp.ok) throw new Error(`Wikimedia API HTTP ${metaResp.status}`);
    const metaJson = await metaResp.json();
    const pages = Object.values(metaJson?.query?.pages || {});
    const rankPage = (pg) => {
      const t = String(pg?.title || "").replace(/_/g, " ");
      const idx = orderedTitles.findIndex((ot) => ot.replace(/_/g, " ") === t);
      return idx === -1 ? 99 : idx;
    };
    pages.sort((a, b) => rankPage(a) - rankPage(b));
    let mp3Url = "";
    for (const pg of pages) {
      const vi = Array.isArray(pg?.videoinfo) ? pg.videoinfo[0] : null;
      const derivs = Array.isArray(vi?.derivatives) ? vi.derivatives : [];
      const mp3Derivs = derivs
        .filter((d) => d && d.src && (String(d.type || "").includes("mpeg") || String(d.src || "").endsWith(".mp3")))
        .sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0));
      if (mp3Derivs.length && mp3Derivs[0].src) {
        mp3Url = mp3Derivs[0].src;
        break;
      }
    }
    if (!mp3Url) throw new Error("Could not locate MP3 transcode for Mozart Clarinet Quintet K. 581.");
    const dlResp = await fetch(mp3Url, {
      headers: { "User-Agent": ua },
      signal: AbortSignal.timeout(60000),
    });
    if (!dlResp.ok) throw new Error(`Mozart MP3 download HTTP ${dlResp.status}`);
    const buf = Buffer.from(await dlResp.arrayBuffer());
    if (buf.length < 50000) throw new Error("Downloaded Mozart MP3 was unexpectedly small.");
    const tmpPath = `${mp3Path}.tmp`;
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, mp3Path);
    return { filePath: mp3Path, mime: "audio/mpeg" };
  })().finally(() => {
    welcomeMozartInflight = null;
  });
  return welcomeMozartInflight;
}

setTimeout(() => {
  ensureWelcomeMozartChamberAsset().catch(() => {});
  [0, 1, 2, 3, 4, 5, 6, 7].reduce(
    (chain, idx) => chain.then(() => ensureWelcomeNarrationAsset(idx).catch(() => {})),
    Promise.resolve()
  );
}, 1200).unref?.();

setTimeout(() => {
  checkProviderModelUpdates(false).catch(() => {});
}, 3500).unref?.();
setInterval(() => {
  checkProviderModelUpdates(false).catch(() => {});
}, MODEL_UPDATES_CACHE_TTL_MS).unref?.();

fs.watchFile(__filename, { interval: 1000 }, (curr, prev) => {
  if (restarting || curr.mtimeMs === prev.mtimeMs) return;
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    if (activeRuns > 0) {
      pendingRestart = true;
      return;
    }
    performRestart();
  }, 400);
});
