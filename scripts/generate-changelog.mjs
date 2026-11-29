import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const CONVENTIONAL_RE = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/;
const BREAKING_FOOTER_RE = /^BREAKING[ -]CHANGE:\s*(.+)$/m;
const SECTION_ORDER = [
  { key: "feat", title: "Features" },
  { key: "fix", title: "Fixes" },
  { key: "perf", title: "Performance" },
  { key: "refactor", title: "Refactoring" },
  { key: "docs", title: "Documentation" },
  { key: "other", title: "Other Changes" },
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function findPreviousTag(currentTag) {
  const raw = git(["tag", "--merged", "HEAD", "--list", "v*", "--sort=-v:refname"]);
  if (!raw) return null;
  const tags = raw.split("\n").filter(Boolean);
  return tags.find((tag) => tag !== currentTag) ?? null;
}

function collectCommits(fromTag) {
  const range = fromTag ? `${fromTag}..HEAD` : "HEAD";
  const raw = git(["log", range, "--no-merges", "--format=%h%x1f%s%x1f%b%x1e"]);
  if (!raw) return [];
  return raw
    .split("\x1e")
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [hash, subject, body] = record.split("\x1f");
      return { hash: hash ?? "", subject: subject ?? "", body: (body ?? "").trim() };
    })
    .filter((entry) => !entry.subject.startsWith("chore(release):"));
}

function buildSection(version, date, commits) {
  const groups = new Map(SECTION_ORDER.map((section) => [section.key, []]));
  const breaking = [];

  for (const commit of commits) {
    const match = CONVENTIONAL_RE.exec(commit.subject);
    const footerMatch = BREAKING_FOOTER_RE.exec(commit.body);

    if (!match) {
      const line = `- ${commit.subject} (\`${commit.hash}\`)`;
      groups.get("other").push(line);
      if (footerMatch) {
        breaking.push(`- ${footerMatch[1].trim()} (\`${commit.hash}\`)`);
      }
      continue;
    }

    const [, type, scope, bang, description] = match;
    const prefix = scope ? `**${scope}:** ` : "";
    const line = `- ${prefix}${description} (\`${commit.hash}\`)`;
    if (footerMatch) {
      breaking.push(`- ${prefix}${footerMatch[1].trim()} (\`${commit.hash}\`)`);
    } else if (bang) {
      breaking.push(line);
    }
    const bucket = groups.has(type) ? type : "other";
    groups.get(bucket).push(line);
  }

  const lines = [`## v${version} (${date})`, ""];
  if (breaking.length > 0) {
    lines.push("### Breaking Changes", "", ...breaking, "");
  }
  for (const section of SECTION_ORDER) {
    const items = groups.get(section.key);
    if (!items || items.length === 0) continue;
    lines.push(`### ${section.title}`, "", ...items, "");
  }
  if (commits.length === 0) {
    lines.push("- Maintenance release.", "");
  }
  return lines.join("\n");
}

function writeChangelog(version, section) {
  const changelogPath = path.join(root, "CHANGELOG.md");
  const header =
    "# Changelog\n\nAll notable changes to jd-harness are documented here.\nGenerated from Conventional Commits.\n\n";
  const existing = existsSync(changelogPath) ? readFileSync(changelogPath, "utf8") : header;

  if (existing.includes(`## v${version} (`)) {
    console.error(`CHANGELOG.md already contains an entry for v${version}; refusing to overwrite.`);
    process.exit(1);
  }

  const firstReleaseIdx = existing.indexOf("\n## v");
  const next =
    firstReleaseIdx === -1
      ? `${existing.trimEnd()}\n\n${section}`
      : `${existing.slice(0, firstReleaseIdx)}\n\n${section}\n${existing.slice(firstReleaseIdx + 1)}`;

  writeFileSync(changelogPath, `${next.trimEnd()}\n`, "utf8");
  console.log(`Updated CHANGELOG.md with v${version}`);
}

function main() {
  const args = process.argv.slice(2);
  const writeMode = args.includes("--write");
  const rawVersion = args.find((arg) => !arg.startsWith("--"));
  if (!rawVersion) {
    console.error("Usage: node scripts/generate-changelog.mjs <X.Y.Z> [--write | --stdout]");
    process.exit(1);
  }
  const version = rawVersion.startsWith("v") ? rawVersion.slice(1) : rawVersion;
  if (!SEMVER_RE.test(version)) {
    console.error(`Invalid SemVer version: ${rawVersion}`);
    process.exit(1);
  }

  const previousTag = findPreviousTag(`v${version}`);
  const commits = collectCommits(previousTag);
  const date = new Date().toISOString().slice(0, 10);
  const section = buildSection(version, date, commits);

  if (writeMode) {
    writeChangelog(version, section);
  } else {
    process.stdout.write(`${section}\n`);
  }
}

main();
