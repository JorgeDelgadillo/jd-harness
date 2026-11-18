/**
 * jd-harness core — Node sidecar entry point.
 *
 * Speaks JSON Lines on stdio (see @jd/contracts WireMessage): stdout is
 * reserved for the protocol, all logging goes to stderr.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { CORE_VERSION } from "@jd/contracts";
import { AnthropicProvider, OpenRouterProvider, type LlmProvider } from "@jd/providers";
import { Storage } from "@jd/storage";
import { defaultEngineConfig, Engine } from "./engine";
import { runStdio, Wire, WireSecrets } from "./protocol/stdio";
import { createNativeTools } from "./tools";

// stdout is protocol-only: reroute console.log to stderr.
console.log = (...args: unknown[]) => console.error(...args);

function resolveDataDir(): string {
  const override = process.env["JD_HOME"];
  if (override) return override;
  return process.platform === "darwin"
    ? path.join(homedir(), "Library", "Application Support", "jd-harness")
    : path.join(homedir(), ".local", "share", "jd-harness");
}

type ProviderId = "anthropic" | "openrouter";

interface ConfigFile {
  provider?: string;
  model?: string;
}

const DEFAULT_MODELS: Record<ProviderId, string> = {
  anthropic: "claude-sonnet-5-5",
  openrouter: "anthropic/claude-sonnet-5.5",
};

const SECRET_KEYS: Record<ProviderId, string> = {
  anthropic: "anthropic_api_key",
  openrouter: "openrouter_api_key",
};

function loadConfig(file: string): {
  provider: ProviderId;
  model: string;
  secretKey: string;
} {
  let parsed: ConfigFile = {};
  if (existsSync(file)) {
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as ConfigFile;
    } catch {
      console.error(`[core] ignoring malformed config file: ${file}`);
    }
  }
  const provider: ProviderId = parsed.provider === "openrouter" ? "openrouter" : "anthropic";
  return {
    provider,
    model: parsed.model ?? DEFAULT_MODELS[provider],
    secretKey: SECRET_KEYS[provider],
  };
}

function createProvider(id: ProviderId): LlmProvider {
  return id === "openrouter" ? new OpenRouterProvider() : new AnthropicProvider();
}

/** Merge the chosen model into the config file, preserving other keys. */
function saveModel(file: string, model: string): void {
  let parsed: ConfigFile = {};
  if (existsSync(file)) {
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as ConfigFile;
    } catch {
      parsed = {};
    }
  }
  writeFileSync(file, `${JSON.stringify({ ...parsed, model }, null, 2)}\n`);
}

function main(): void {
  const dataDir = resolveDataDir();
  mkdirSync(dataDir, { recursive: true });

  const storage = new Storage(path.join(dataDir, "db.sqlite"));
  const configFile = path.join(dataDir, "config.json");
  const config = loadConfig(configFile);

  const wire = new Wire((line) => process.stdout.write(`${line}\n`));
  const engine = new Engine({
    storage,
    provider: createProvider(config.provider),
    tools: createNativeTools(),
    secrets: new WireSecrets(wire),
    config: { ...defaultEngineConfig(config.model), secretKey: config.secretKey },
    onModelChange: (model) => {
      try {
        saveModel(configFile, model);
        console.error(`[core] model set to ${model} (persisted)`);
      } catch (err) {
        console.error(`[core] failed to persist model: ${String(err)}`);
      }
    },
  });

  runStdio(engine, wire, process.stdin);
  wire.write({ kind: "event", event: "core.ready", params: { version: CORE_VERSION } });
  console.error(
    `[core] ready (provider: ${config.provider}, model: ${config.model}, data dir: ${dataDir})`,
  );
}

main();
