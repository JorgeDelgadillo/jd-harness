import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = process.argv[2];

if (!target) {
  console.error("Usage: pnpm release:prepare <X.Y.Z | patch | minor | major>");
  process.exit(1);
}

execFileSync(process.execPath, [path.join(root, "scripts/bump-version.mjs"), target], {
  stdio: "inherit",
});

const pkgVersion = execFileSync(
  process.execPath,
  ["-e", 'console.log(JSON.parse(require("fs").readFileSync("package.json","utf8")).version)'],
  { cwd: root, encoding: "utf8" },
).trim();

execFileSync(
  process.execPath,
  [path.join(root, "scripts/generate-changelog.mjs"), pkgVersion, "--write"],
  { stdio: "inherit" },
);

console.log("");
console.log(`Release v${pkgVersion} prepared locally. Next steps:`);
console.log("  1. Review CHANGELOG.md and git diff");
console.log(
  "  2. Run: pnpm version:check && pnpm typecheck && pnpm test && pnpm build && pnpm smoke:core",
);
console.log(
  "  3. Stage:  git add CHANGELOG.md package.json apps/desktop/package.json packages/*/package.json servers/demo/package.json packages/contracts/src/index.ts apps/desktop/src-tauri/tauri.conf.json apps/desktop/src-tauri/Cargo.toml apps/desktop/src-tauri/Cargo.lock",
);
console.log(`  4. Commit: git commit -m "chore(release): v${pkgVersion}"`);
console.log(`  5. Tag:    git tag -a v${pkgVersion} -m "Release v${pkgVersion}"`);
console.log("  6. Push:   git push origin main --follow-tags");
