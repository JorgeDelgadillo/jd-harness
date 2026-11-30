/**
 * Package the Node core into the Tauri resource directory.
 *
 * `pnpm deploy` produces a self-contained production tree (workspace
 * packages + external deps, including better-sqlite3 prebuilds). The
 * shell spawns `node <resource_dir>/core/main.js` from that tree.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.join(root, "apps", "desktop", "src-tauri", "resources", "core");

if (!existsSync(path.join(root, "packages", "core", "dist", "main.js"))) {
  console.error("[package-core] packages/core/dist/main.js is missing; run pnpm build:packages");
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });

console.log(`[package-core] deploying @jd/core to ${target}`);
execFileSync(
  "pnpm",
  ["--filter", "@jd/core", "deploy", "--prod", "--node-linker=hoisted", target],
  { cwd: root, stdio: "inherit" },
);

// The deploy tree keeps sources and build configs; the runtime only
// needs the compiled entry, package metadata, and node_modules.
for (const name of ["src", "tsconfig.json"]) {
  rmSync(path.join(target, name), { recursive: true, force: true });
}
for (const name of ["pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
  rmSync(path.join(target, name), { force: true });
}

// Tauri copies resources into target/<profile>/core and reuses stale
// trees between builds; drop them so platform pruning takes effect.
for (const stale of [
  path.join(root, "apps", "desktop", "src-tauri", "target", "release", "core"),
  path.join(root, "apps", "desktop", "src-tauri", "target", "debug", "core"),
  path.join(root, "apps", "desktop", "src-tauri", "target", "release", "bundle", "appimage"),
]) {
  rmSync(stale, { recursive: true, force: true });
}

/** Drop compiled tests from the runtime tree. */
function pruneTests(directory) {
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) {
      pruneTests(full);
    } else if (entry.includes(".test.")) {
      unlinkSync(full);
    }
  }
}
for (const dist of [path.join(target, "dist"), path.join(target, "node_modules", "@jd")]) {
  if (!existsSync(dist)) continue;
  if (path.basename(dist) === "@jd") {
    for (const scope of readdirSync(dist)) {
      const nested = path.join(dist, scope, "dist");
      if (existsSync(nested)) pruneTests(nested);
    }
  } else {
    pruneTests(dist);
  }
}

/**
 * better-sqlite3 ships prebuilds for every platform. linuxdeploy tries to
 * resolve the musl/foreign ones and fails, so keep only the host binary.
 */
const prebuilds = path.join(target, "node_modules", "better-sqlite3", "prebuilds");
if (existsSync(prebuilds)) {
  const platform =
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
  const keep = `${platform}-${process.arch}.node`;
  for (const entry of readdirSync(prebuilds)) {
    if (entry !== keep) rmSync(path.join(prebuilds, entry), { force: true });
  }
}

// Bundle the exact Node binary used to install/build native addons
// (better-sqlite3) so packaged installers are self-contained and never fail
// with ABI/NODE_MODULE_VERSION or host-library mismatches.
const bundledBinDir = path.join(target, "bin");
mkdirSync(bundledBinDir, { recursive: true });
const nodeBinaryName = process.platform === "win32" ? "node.exe" : "node";
const bundledNodePath = path.join(bundledBinDir, nodeBinaryName);
const hostNodePath = realpathSync(process.execPath);
verifyPortableNodeBinary(hostNodePath);
console.log(`[package-core] bundling Node runtime from ${hostNodePath}`);
copyFileSync(hostNodePath, bundledNodePath);
if (process.platform !== "win32") {
  chmodSync(bundledNodePath, 0o755);
}

/**
 * Guard against bundling a dynamically-linked distro/Homebrew Node that
 * depends on build-machine-only shared libraries (e.g. /opt/homebrew or /nix/store).
 */
function verifyPortableNodeBinary(nodePath) {
  if (process.platform === "win32") return;
  try {
    const output =
      process.platform === "darwin"
        ? execFileSync("otool", ["-L", nodePath], { encoding: "utf8" })
        : execFileSync("ldd", [nodePath], { encoding: "utf8" });
    const nonPortable = output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) =>
        /(\/opt\/homebrew\/|\/usr\/local\/(?:opt|Cellar)\/|\/nix\/store\/|\/home\/linuxbrew\/)/.test(
          line,
        ),
      );
    if (nonPortable.length > 0) {
      const detail = nonPortable.join("\n  ");
      const msg =
        `[package-core] Node binary ${nodePath} links against build-machine-only libraries:\n  ${detail}\n` +
        "Use an official standalone Node.js binary (e.g. nvm, nodejs.org, or actions/setup-node) for portable releases.";
      if (process.env.CI === "true" || process.env.JD_STRICT_PACKAGE === "1") {
        console.error(msg);
        process.exit(1);
      }
      console.warn(msg);
    }
  } catch {
    // otool/ldd unavailable; skip portability inspection.
  }
}

// Keep the resource directory tracked even after a clean package run;
// tauri-build validates its existence at compile time.
writeFileSync(path.join(target, ".gitkeep"), "");

console.log("[package-core] done");
