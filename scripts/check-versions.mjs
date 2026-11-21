import { readFileSync } from "node:fs";

function read(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const pkg = JSON.parse(read("package.json"));
const tauri = JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json"));
const cargo = /^version\s*=\s*"([^"]+)"/m.exec(read("apps/desktop/src-tauri/Cargo.toml"));
const contracts = /CORE_VERSION\s*=\s*"([^"]+)"/.exec(read("packages/contracts/src/index.ts"));

const versions = {
  "package.json": pkg.version,
  "tauri.conf.json": tauri.version,
  "Cargo.toml": cargo?.[1],
  "contracts CORE_VERSION": contracts?.[1],
};

const unique = new Set(Object.values(versions));
if (unique.size !== 1) {
  console.error("Version mismatch:");
  for (const [file, version] of Object.entries(versions)) {
    console.error(`  ${file}: ${version ?? "(missing)"}`);
  }
  process.exit(1);
}

console.log(`Versions are in sync: ${[...unique][0]}`);
