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
import {
  CORE_VERSION,
  isHttpServerConfig,
  isStdioServerConfig,
  type AgentBackend,
  type McpServerConfig,
  type PermissionMode,
} from "@jd/contracts";
import {
  AnthropicProvider,
  GoogleProvider,
  OllamaProvider,
  OpenAIProvider,
  OpenRouterProvider,
  type LlmProvider,
} from "@jd/providers";
import { OpenCodeHost } from "@jd/opencode";
import { McpHost } from "@jd/mcp";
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

type ProviderId = "anthropic" | "openrouter" | "openai" | "google" | "ollama";

const PROVIDER_IDS: ProviderId[] = ["anthropic", "openrouter", "openai", "google", "ollama"];

interface ConfigFile {
  provider?: string;
  model?: string;
  permissionMode?: string;
  agentBackend?: string;
  opencodeModel?: string;
  mcpServers?: Record<string, McpServerConfig>;
}

const DEFAULT_MODELS: Record<ProviderId, string> = {
  anthropic: "claude-sonnet-5-5",
  openrouter: "anthropic/claude-sonnet-5.5",
  openai: "gpt-5",
  google: "gemini-2.5-pro",
  ollama: "llama3.3",
};

const SECRET_KEYS: Record<ProviderId, string> = {
  anthropic: "anthropic_api_key",
  openrouter: "openrouter_api_key",
  openai: "openai_api_key",
  google: "google_api_key",
  ollama: "",
};

function parseProviderId(value: string | undefined): ProviderId {
  return PROVIDER_IDS.includes(value as ProviderId) ? (value as ProviderId) : "anthropic";
}

function loadConfig(file: string): {
  provider: ProviderId;
  model: string;
  secretKey: string;
  permissionMode: PermissionMode;
  agentBackend: AgentBackend;
  opencodeModel: string;
  mcpServers: Record<string, McpServerConfig>;
} {
  let parsed: ConfigFile = {};
  if (existsSync(file)) {
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as ConfigFile;
    } catch {
      console.error(`[core] ignoring malformed config file: ${file}`);
    }
  }
  const provider = parseProviderId(parsed.provider);
  const mcpServers: Record<string, McpServerConfig> = {};
  for (const [name, config] of Object.entries(parsed.mcpServers ?? {})) {
    if (!config) continue;
    if (isStdioServerConfig(config) && config.command.length > 0) {
      mcpServers[name] = config;
      continue;
    }
    if (isHttpServerConfig(config)) {
      try {
        const url = new URL(config.url);
        if (url.protocol === "https:" || url.protocol === "http:") mcpServers[name] = config;
      } catch {
        console.error(`[core] ignoring MCP server "${name}": invalid url`);
      }
    }
  }
  return {
    provider,
    model: parsed.model ?? DEFAULT_MODELS[provider],
    secretKey: SECRET_KEYS[provider],
    permissionMode: parsed.permissionMode === "auto" ? "auto" : "ask",
    agentBackend: parsed.agentBackend === "opencode" ? "opencode" : "native",
    opencodeModel: parsed.opencodeModel ?? "",
    mcpServers,
  };
}

function createProvider(id: ProviderId): LlmProvider {
  switch (id) {
    case "openrouter":
      return new OpenRouterProvider();
    case "openai":
      return new OpenAIProvider();
    case "google":
      return new GoogleProvider();
    case "ollama":
      return new OllamaProvider();
    default:
      return new AnthropicProvider();
  }
}

/** Merge the chosen model into the config file, preserving other keys. */
function saveModel(file: string, model: string): void {
  mergeConfig(file, { model });
}

/** Merge the permission posture into the config file. */
function savePermissionMode(file: string, permissionMode: PermissionMode): void {
  mergeConfig(file, { permissionMode });
}

function saveBackend(file: string, agentBackend: AgentBackend): void {
  mergeConfig(file, { agentBackend });
}

function saveOpenCodeModel(file: string, opencodeModel: string): void {
  mergeConfig(file, { opencodeModel });
}

/** Merge the MCP server set into the config file, preserving other keys. */
function saveServers(file: string, mcpServers: Record<string, McpServerConfig>): void {
  mergeConfig(file, { mcpServers });
}

function mergeConfig(file: string, patch: ConfigFile): void {
  let parsed: ConfigFile = {};
  if (existsSync(file)) {
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as ConfigFile;
    } catch {
      parsed = {};
    }
  }
  writeFileSync(file, `${JSON.stringify({ ...parsed, ...patch }, null, 2)}\n`);
}

function main(): void {
  const dataDir = resolveDataDir();
  mkdirSync(dataDir, { recursive: true });

  const storage = new Storage(path.join(dataDir, "db.sqlite"));
  const configFile = path.join(dataDir, "config.json");
  const config = loadConfig(configFile);

  const wire = new Wire((line) => process.stdout.write(`${line}\n`));
  const secrets = new WireSecrets(wire);
  const defaultWorkdir = process.env["JD_WORKDIR"] ?? process.cwd();
  const opencode = new OpenCodeHost({ defaultDirectory: defaultWorkdir });
  const mcp = new McpHost({
    servers: config.mcpServers,
    secrets,
    onServersChange: (servers) => {
      try {
        saveServers(configFile, servers);
      } catch (err) {
        console.error(`[core] failed to persist MCP servers: ${String(err)}`);
      }
    },
  });
  const engine = new Engine({
    storage,
    provider: createProvider(config.provider),
    tools: createNativeTools(),
    secrets,
    config: {
      ...defaultEngineConfig(config.model),
      secretKey: config.secretKey,
      permissionMode: config.permissionMode,
      agentBackend: config.agentBackend,
      opencodeModel: config.opencodeModel,
    },
    defaultWorkdir,
    mcp,
    opencode,
    setProvider: (requested) => {
      const provider = parseProviderId(requested);
      const model = DEFAULT_MODELS[provider];
      const secretKey = SECRET_KEYS[provider];
      mergeConfig(configFile, { provider, model });
      console.error(`[core] provider set to ${provider} (model: ${model}, persisted)`);
      return { provider: createProvider(provider), model, secretKey };
    },
    onPermissionModeChange: (mode) => {
      try {
        savePermissionMode(configFile, mode);
        console.error(`[core] permission mode set to ${mode} (persisted)`);
      } catch (err) {
        console.error(`[core] failed to persist permission mode: ${String(err)}`);
      }
    },
    onBackendChange: (backend) => {
      try {
        saveBackend(configFile, backend);
        console.error(`[core] agent backend set to ${backend} (persisted)`);
      } catch (err) {
        console.error(`[core] failed to persist agent backend: ${String(err)}`);
      }
    },
    onOpenCodeModelChange: (model) => {
      try {
        saveOpenCodeModel(configFile, model);
        console.error(`[core] OpenCode model set to ${model} (persisted)`);
      } catch (err) {
        console.error(`[core] failed to persist OpenCode model: ${String(err)}`);
      }
    },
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
  void mcp.start();
  if (config.agentBackend === "opencode") {
    void opencode.refresh(defaultWorkdir);
  }
  process.on("exit", () => opencode.stopNow());
  const shutdown = () => {
    opencode.stopNow();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  console.error(
    `[core] ready (provider: ${config.provider}, model: ${config.model}, backend: ${config.agentBackend}, mcp servers: ${Object.keys(config.mcpServers).length}, default workdir: ${defaultWorkdir}, data dir: ${dataDir})`,
  );
}

main();
