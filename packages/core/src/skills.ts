import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import type { SkillInfo } from "@jd/contracts";

const SKILLS_REL_DIR = path.join(".agents", "skills");
const MAX_NAME_CHARS = 80;
const MAX_DESCRIPTION_CHARS = 200;
const MAX_FRONTMATTER_BYTES = 4096;
const SKILL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export interface LoadedSkill extends SkillInfo {
  body: string;
  /** Relative paths under references/ and scripts/ (listed lazily, never preloaded). */
  supportingFiles: string[];
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { meta: {}, body: normalized.trim() };
  }
  const end = normalized.indexOf("\n---\n", 4);
  if (end === -1) {
    return { meta: {}, body: normalized.trim() };
  }
  const header = normalized.slice(4, end);
  const body = normalized.slice(end + 5).trim();
  const meta: Record<string, string> = {};
  for (const line of header.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    let value = line.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim();
    }
    if (key.length > 0 && value.length > 0) {
      meta[key] = value;
    }
  }
  return { meta, body };
}

function clampSingleLine(value: string, maxChars: number): string {
  const single = value.replace(/\s+/g, " ").trim();
  return single.length <= maxChars ? single : `${single.slice(0, maxChars - 1)}…`;
}

function resolveSkillPaths(
  rootReal: string,
  skillId: string,
): { skillDirReal: string; skillFileReal: string } | null {
  if (!SKILL_ID_RE.test(skillId)) return null;
  const skillDir = path.join(rootReal, SKILLS_REL_DIR, skillId);
  const skillFile = path.join(skillDir, "SKILL.md");
  if (!existsSync(skillFile)) return null;
  try {
    const skillDirReal = realpathSync(skillDir);
    const skillFileReal = realpathSync(skillFile);
    if (
      !isInsideRoot(rootReal, skillDirReal) ||
      !isInsideRoot(rootReal, skillFileReal) ||
      !statSync(skillFileReal).isFile()
    ) {
      return null;
    }
    return { skillDirReal, skillFileReal };
  } catch {
    return null;
  }
}

/** Read only the bounded prefix needed to extract YAML frontmatter metadata. */
function readBoundedPrefix(filePath: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function collectSupportingFiles(rootReal: string, skillDirReal: string, skillId: string): string[] {
  const results: string[] = [];
  for (const subdir of ["references", "scripts"]) {
    const dirPath = path.join(skillDirReal, subdir);
    if (!existsSync(dirPath)) continue;
    let dirReal: string;
    let entries: string[];
    try {
      dirReal = realpathSync(dirPath);
      if (!isInsideRoot(rootReal, dirReal) || !statSync(dirReal).isDirectory()) continue;
      entries = readdirSync(dirReal).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(dirReal, entry);
      try {
        const entryReal = realpathSync(fullPath);
        if (!isInsideRoot(rootReal, entryReal) || !statSync(entryReal).isFile()) continue;
        results.push(`.agents/skills/${skillId}/${subdir}/${entry}`);
      } catch {
        continue;
      }
    }
  }
  return results;
}

/**
 * Discover available workspace skills under `<workdir>/.agents/skills/<id>/SKILL.md`.
 * Reads only bounded frontmatter metadata; skill bodies and supporting files
 * are never read or enumerated during discovery.
 */
export function discoverSkills(workdir: string): SkillInfo[] {
  let rootReal: string;
  try {
    rootReal = realpathSync(workdir);
  } catch {
    return [];
  }
  const skillsDir = path.join(rootReal, SKILLS_REL_DIR);
  if (!existsSync(skillsDir)) return [];

  let entries: string[];
  try {
    const skillsDirReal = realpathSync(skillsDir);
    if (!isInsideRoot(rootReal, skillsDirReal) || !statSync(skillsDirReal).isDirectory()) {
      return [];
    }
    entries = readdirSync(skillsDirReal).sort();
  } catch {
    return [];
  }

  const found: SkillInfo[] = [];
  for (const id of entries) {
    const resolved = resolveSkillPaths(rootReal, id);
    if (!resolved) continue;
    const prefix = readBoundedPrefix(resolved.skillFileReal, MAX_FRONTMATTER_BYTES);
    if (prefix === null) continue;
    const { meta } = parseFrontmatter(prefix);
    found.push({
      id,
      name: clampSingleLine(meta["name"] ?? id, MAX_NAME_CHARS),
      description: clampSingleLine(meta["description"] ?? "", MAX_DESCRIPTION_CHARS),
      path: `.agents/skills/${id}/SKILL.md`,
    });
  }
  return found;
}

/**
 * Load a single skill's body and lazy supporting-file paths on demand.
 * Returns null if missing, malformed, or escaping `workdir` via symlinks.
 */
export function loadSkillDocument(workdir: string, skillId: string): LoadedSkill | null {
  let rootReal: string;
  try {
    rootReal = realpathSync(workdir);
  } catch {
    return null;
  }

  const resolved = resolveSkillPaths(rootReal, skillId);
  if (!resolved) return null;

  let raw: string;
  try {
    raw = readFileSync(resolved.skillFileReal, "utf8");
  } catch {
    return null;
  }

  const { meta, body } = parseFrontmatter(raw);
  const name = clampSingleLine(meta["name"] ?? skillId, MAX_NAME_CHARS);
  const description = clampSingleLine(meta["description"] ?? "", MAX_DESCRIPTION_CHARS);

  return {
    id: skillId,
    name,
    description,
    path: `.agents/skills/${skillId}/SKILL.md`,
    body,
    supportingFiles: collectSupportingFiles(rootReal, resolved.skillDirReal, skillId),
  };
}

/** Short metadata block for available workspace skills (no bodies). */
export function formatSkillCatalogPrompt(skills: SkillInfo[]): string {
  if (skills.length === 0) return "";
  const lines = [
    "Available workspace skills (metadata only; bodies are excluded until explicitly activated):",
    ...skills.map((skill) =>
      skill.description.length > 0
        ? `- ${skill.id} (${skill.name}): ${skill.description}`
        : `- ${skill.id} (${skill.name})`,
    ),
  ];
  return lines.join("\n");
}

/** Format a single active skill payload for inclusion in the provider request. */
export function formatActiveSkillBlock(skill: LoadedSkill): string {
  const parts = [`## Active skill: ${skill.name} (${skill.id})`, skill.body];
  if (skill.supportingFiles.length > 0) {
    parts.push(
      [
        "Supporting files (not preloaded; inspect with read_file only when needed):",
        ...skill.supportingFiles.map((file) => `- ${file}`),
      ].join("\n"),
    );
  }
  return parts.filter((part) => part.length > 0).join("\n\n");
}
