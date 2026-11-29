import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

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

function updateJsonVersion(relPath, nextVersion) {
  const fullPath = path.join(root, relPath);
  const raw = readFileSync(fullPath, "utf8");
  const updated = raw.replace(/"version":\s*"[^"]+"/, `"version": "${nextVersion}"`);
  if (updated === raw) {
    throw new Error(`Could not find version field in ${relPath}`);
  }
  writeFileSync(fullPath, updated, "utf8");
}

function main() {
  const rootPkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const nextVersion = resolveTargetVersion(process.argv[2], rootPkg.version);

  if (nextVersion === rootPkg.version) {
    console.log(`Repository is already at version ${nextVersion}`);
    return;
  }

  for (const pkgPath of WORKSPACE_PACKAGES) {
    updateJsonVersion(pkgPath, nextVersion);
  }
  updateJsonVersion("apps/desktop/src-tauri/tauri.conf.json", nextVersion);

  const cargoPath = path.join(root, "apps/desktop/src-tauri/Cargo.toml");
  const cargoRaw = readFileSync(cargoPath, "utf8");
  const cargoUpdated = cargoRaw.replace(/^version\s*=\s*"[^"]+"/m, `version = "${nextVersion}"`);
  if (cargoUpdated === cargoRaw) {
    throw new Error("Could not find version field in apps/desktop/src-tauri/Cargo.toml");
  }
  writeFileSync(cargoPath, cargoUpdated, "utf8");

  const contractsPath = path.join(root, "packages/contracts/src/index.ts");
  const contractsRaw = readFileSync(contractsPath, "utf8");
  const contractsUpdated = contractsRaw.replace(
    /CORE_VERSION\s*=\s*"[^"]+"/,
    `CORE_VERSION = "${nextVersion}"`,
  );
  if (contractsUpdated === contractsRaw) {
    throw new Error("Could not find CORE_VERSION in packages/contracts/src/index.ts");
  }
  writeFileSync(contractsPath, contractsUpdated, "utf8");

  // Keep Cargo.lock in sync with Cargo.toml when cargo is available.
  try {
    execFileSync(
      "cargo",
      [
        "metadata",
        "--manifest-path",
        path.join(root, "apps/desktop/src-tauri/Cargo.toml"),
        "--format-version",
        "1",
      ],
      { stdio: "ignore" },
    );
  } catch {
    console.warn("[bump-version] cargo not available; update Cargo.lock before committing");
  }

  execFileSync(process.execPath, [path.join(root, "scripts/check-versions.mjs")], {
    stdio: "inherit",
  });
}

main();
