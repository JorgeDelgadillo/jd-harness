import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const WORKSPACE_PACKAGES = [
  "package.json",
  "apps/desktop/package.json",
  "packages/contracts/package.json",
  "packages/core/package.json",
  "packages/mcp/package.json",
  "packages/opencode/package.json",
  "packages/providers/package.json",
  "packages/storage/package.json",
  "servers/demo/package.json",
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function resolveTargetVersion(input, current) {
  if (!input) {
    console.error("Usage: node scripts/bump-version.mjs <X.Y.Z | patch | minor | major>");
    process.exit(1);
  }
  const normalized = input.startsWith("v") ? input.slice(1) : input;
  const match = SEMVER_RE.exec(current);
  if (!match) {
    console.error(`Current version is not valid SemVer: ${current}`);
    process.exit(1);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (normalized === "patch") return `${major}.${minor}.${patch + 1}`;
  if (normalized === "minor") return `${major}.${minor + 1}.0`;
  if (normalized === "major") return `${major + 1}.0.0`;

  if (!SEMVER_RE.test(normalized)) {
    console.error(`Invalid SemVer target: ${input}`);
    process.exit(1);
  }
  return normalized;
}

function replaceVersionField(relPath, pattern, replacement) {
  const fullPath = path.join(root, relPath);
  const raw = readFileSync(fullPath, "utf8");
  if (!pattern.test(raw)) {
    throw new Error(`Could not find version field in ${relPath}`);
  }
  const updated = raw.replace(pattern, replacement);
  if (updated !== raw) {
    writeFileSync(fullPath, updated, "utf8");
    return true;
  }
  return false;
}

function main() {
  const rootPkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const nextVersion = resolveTargetVersion(process.argv[2], rootPkg.version);

  let changed = false;
  for (const pkgPath of WORKSPACE_PACKAGES) {
    if (replaceVersionField(pkgPath, /"version":\s*"[^"]+"/, `"version": "${nextVersion}"`)) {
      changed = true;
    }
  }
  if (
    replaceVersionField(
      "apps/desktop/src-tauri/tauri.conf.json",
      /"version":\s*"[^"]+"/,
      `"version": "${nextVersion}"`,
    )
  ) {
    changed = true;
  }
  if (
    replaceVersionField(
      "apps/desktop/src-tauri/Cargo.toml",
      /^version\s*=\s*"[^"]+"/m,
      `version = "${nextVersion}"`,
    )
  ) {
    changed = true;
  }
  if (
    replaceVersionField(
      "packages/contracts/src/index.ts",
      /CORE_VERSION\s*=\s*"[^"]+"/,
      `CORE_VERSION = "${nextVersion}"`,
    )
  ) {
    changed = true;
  }
  if (
    replaceVersionField(
      "rust/workspace/Cargo.toml",
      /^version\s*=\s*"[^"]+"/m,
      `version = "${nextVersion}"`,
    )
  ) {
    changed = true;
  }
  if (
    replaceVersionField(
      "rust/workspace/crates/jd-contracts/src/lib.rs",
      /CORE_VERSION:\s*&str\s*=\s*"[^"]+"/,
      `CORE_VERSION: &str = "${nextVersion}"`,
    )
  ) {
    changed = true;
  }
  if (
    replaceVersionField(
      "rust/desktop-ui/Cargo.toml",
      /^version\s*=\s*"[^"]+"/m,
      `version = "${nextVersion}"`,
    )
  ) {
    changed = true;
  }

  // Keep Cargo.lock files in sync with Cargo.toml when cargo is available.
  if (changed) {
    for (const manifest of [
      "apps/desktop/src-tauri/Cargo.toml",
      "rust/workspace/Cargo.toml",
      "rust/desktop-ui/Cargo.toml",
    ]) {
      try {
        execFileSync(
          "cargo",
          ["metadata", "--manifest-path", path.join(root, manifest), "--format-version", "1"],
          { stdio: "ignore" },
        );
      } catch {
        console.warn(`[bump-version] cargo not available; update lockfile for ${manifest}`);
      }
    }
  }

  execFileSync(process.execPath, [path.join(root, "scripts/check-versions.mjs")], {
    stdio: "inherit",
  });
}

main();
