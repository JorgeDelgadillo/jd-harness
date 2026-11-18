/**
 * jd-harness core — Node sidecar entry point.
 *
 * Speaks JSON Lines on stdio (see @jd/contracts WireMessage): stdout is
 * reserved for the protocol, all logging goes to stderr.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { CORE_VERSION } from "@jd/contracts";
import { AnthropicProvider } from "@jd/providers";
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

interface ConfigFile {
  model?: string;
}

function loadConfig(file: string): { model: string } {
  let parsed: ConfigFile = {};
  if (existsSync(file)) {
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as ConfigFile;
    } catch {
      console.error(`[core] ignoring malformed config file: ${file}`);
    }
  }
  return { model: parsed.model ?? "claude-sonnet-5-5" };
}

function main(): void {
  const dataDir = resolveDataDir();
  mkdirSync(dataDir, { recursive: true });

  const storage = new Storage(path.join(dataDir, "db.sqlite"));
  const config = loadConfig(path.join(dataDir, "config.json"));

  const wire = new Wire((line) => process.stdout.write(`${line}\n`));
  const engine = new Engine({
    storage,
    provider: new AnthropicProvider(),
    tools: createNativeTools(),
    secrets: new WireSecrets(wire),
    config: defaultEngineConfig(config.model),
  });

  runStdio(engine, wire, process.stdin);
  wire.write({ kind: "event", event: "core.ready", params: { version: CORE_VERSION } });
  console.error(`[core] ready (model: ${config.model}, data dir: ${dataDir})`);
}

main();
