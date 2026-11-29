import { readFileSync } from "node:fs";

export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const WORKSPACE_PACKAGES = [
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

function read(relPath) {
  return readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

function parseTagArg(argv) {
  const index = argv.indexOf("--tag");
  if (index === -1) return null;
  const raw = argv[index + 1];
  if (!raw) {
    console.error("Missing value for --tag (expected vX.Y.Z)");
    process.exit(1);
  }
  return raw.startsWith("v") ? raw.slice(1) : raw;
}

const versions = {};
for (const pkgPath of WORKSPACE_PACKAGES) {
  versions[pkgPath] = JSON.parse(read(pkgPath)).version;
}

const tauri = JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json"));
const cargo = /^version\s*=\s*"([^"]+)"/m.exec(read("apps/desktop/src-tauri/Cargo.toml"));
const contracts = /CORE_VERSION\s*=\s*"([^"]+)"/.exec(read("packages/contracts/src/index.ts"));

versions["apps/desktop/src-tauri/tauri.conf.json"] = tauri.version;
versions["apps/desktop/src-tauri/Cargo.toml"] = cargo?.[1];
versions["packages/contracts/src/index.ts (CORE_VERSION)"] = contracts?.[1];

const unique = new Set(Object.values(versions));
if (unique.size !== 1) {
  console.error("Version mismatch:");
  for (const [file, version] of Object.entries(versions)) {
    console.error(`  ${file}: ${version ?? "(missing)"}`);
  }
  process.exit(1);
}

const [current] = [...unique];
if (!current || !SEMVER_RE.test(current)) {
  console.error(`Invalid SemVer version: ${current ?? "(missing)"}`);
  process.exit(1);
}

const expectedTag = parseTagArg(process.argv.slice(2));
if (expectedTag !== null && expectedTag !== current) {
  console.error(`Tag version mismatch: tag is ${expectedTag}, repository version is ${current}`);
  process.exit(1);
}

console.log(`Versions are in sync: ${current}`);
