import type { ArtifactRef, ArtifactSlice, TaskState } from "@jd/contracts";
import type { Storage } from "@jd/storage";
import type { Tool } from "./types";

const MAX_LIST_ITEMS = 20;
const MAX_ITEM_CHARS = 240;
export const DEFAULT_ARTIFACT_SLICE_CHARS = 4_000;
export const MAX_ARTIFACT_SLICE_CHARS = 12_000;

function normalizeList(items: string[] | undefined): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (cleaned.length === 0) continue;
    const clamped =
      cleaned.length <= MAX_ITEM_CHARS ? cleaned : `${cleaned.slice(0, MAX_ITEM_CHARS - 1)}…`;
    if (seen.has(clamped)) continue;
    seen.add(clamped);
    out.push(clamped);
    if (out.length >= MAX_LIST_ITEMS) break;
  }
  return out;
}

export function normalizeTaskState(
  input: Partial<Omit<TaskState, "updatedAt">>,
  now: string,
): TaskState {
  return {
    goals: normalizeList(input.goals),
    constraints: normalizeList(input.constraints),
    decisions: normalizeList(input.decisions),
    relevantFiles: normalizeList(input.relevantFiles),
    checks: normalizeList(input.checks),
    openErrors: normalizeList(input.openErrors),
    nextSteps: normalizeList(input.nextSteps),
    updatedAt: now,
  };
}

export function isTaskStateEmpty(state: TaskState | null): boolean {
  if (!state) return true;
  return (
    state.goals.length === 0 &&
    state.constraints.length === 0 &&
    state.decisions.length === 0 &&
    state.relevantFiles.length === 0 &&
    state.checks.length === 0 &&
    state.openErrors.length === 0 &&
    state.nextSteps.length === 0
  );
}

export function formatTaskStatePrompt(state: TaskState): string {
  const sections: Array<[string, string[]]> = [
    ["Goals", state.goals],
    ["Constraints", state.constraints],
    ["Decisions", state.decisions],
    ["Relevant files", state.relevantFiles],
    ["Checks", state.checks],
    ["Open errors", state.openErrors],
    ["Next steps", state.nextSteps],
  ];
  const lines = ["## Structured task state"];
  for (const [heading, items] of sections) {
    if (items.length === 0) continue;
    lines.push(`### ${heading}`, ...items.map((item) => `- ${item}`));
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

export function formatArtifactReference(ref: ArtifactRef, preview: string): string {
  return `${preview}\n[artifact id=${ref.id} tool=${ref.toolName} total_chars=${ref.totalChars} total_lines=${ref.totalLines} — inspect selectively with read_artifact]`;
}

export function sliceArtifact(
  ref: ArtifactRef,
  content: string,
  options?: { offset?: number; limit?: number; query?: string },
): ArtifactSlice {
  const offset = Math.max(0, Math.floor(options?.offset ?? 0));
  const limit = Math.max(
    1,
    Math.min(MAX_ARTIFACT_SLICE_CHARS, Math.floor(options?.limit ?? DEFAULT_ARTIFACT_SLICE_CHARS)),
  );
  const query = options?.query?.trim();

  let source = content;
  if (query && query.length > 0) {
    const lower = query.toLowerCase();
    const matched = content
      .split("\n")
      .map((line, index) => ({ line, number: index + 1 }))
      .filter(({ line }) => line.toLowerCase().includes(lower))
      .map(({ line, number }) => `L${number}: ${line}`);
    source = matched.length > 0 ? matched.join("\n") : `(no lines matching "${query}")`;
  }

  const slice = source.slice(offset, offset + limit);
  const hasMore = offset + slice.length < source.length;

  return {
    id: ref.id,
    toolName: ref.toolName,
    totalChars: ref.totalChars,
    totalLines: ref.totalLines,
    offset,
    limit,
    content: slice,
    hasMore,
  };
}

/**
 * Session-scoped read-only tool allowing the model to inspect bounded
 * slices or query matches from persisted large tool outputs without
 * reinserting the entire artifact into context.
 */
export function createReadArtifactTool(
  sessionId: string,
  storage: Storage,
  maxResultChars?: number,
): Tool {
  const effectiveMaxSlice =
    maxResultChars !== undefined
      ? Math.max(1, Math.min(MAX_ARTIFACT_SLICE_CHARS, maxResultChars - 160))
      : MAX_ARTIFACT_SLICE_CHARS;
  const effectiveDefaultSlice = Math.min(DEFAULT_ARTIFACT_SLICE_CHARS, effectiveMaxSlice);

  return {
    name: "read_artifact",
    description:
      "Inspect a bounded slice or search matching lines inside a truncated tool-output artifact from this session.",
    inputSchema: {
      type: "object",
      properties: {
        artifact_id: { type: "string", description: "Artifact id from the truncated tool output." },
        offset: {
          type: "integer",
          description: "Character offset to start reading from (default 0).",
        },
        limit: {
          type: "integer",
          description: `Maximum characters to return (default ${effectiveDefaultSlice}, max ${effectiveMaxSlice}).`,
        },
        query: {
          type: "string",
          description:
            "Optional case-insensitive substring to filter matching lines before slicing.",
        },
      },
      required: ["artifact_id"],
    },
    execute: async (input) => {
      const artifactId =
        typeof input["artifact_id"] === "string" ? input["artifact_id"].trim() : "";
      if (!artifactId) {
        return { content: "artifact_id is required", isError: true };
      }
      const found = storage.getArtifactContent(sessionId, artifactId);
      if (!found) {
        return { content: `No artifact with id "${artifactId}" in this session`, isError: true };
      }
      const requestedLimit =
        typeof input["limit"] === "number" ? input["limit"] : effectiveDefaultSlice;
      const boundedLimit = Math.max(1, Math.min(effectiveMaxSlice, Math.floor(requestedLimit)));
      const slice = sliceArtifact(found.ref, found.content, {
        ...(typeof input["offset"] === "number" ? { offset: input["offset"] } : {}),
        limit: boundedLimit,
        ...(typeof input["query"] === "string" ? { query: input["query"] } : {}),
      });
      const header = `[artifact id=${slice.id} tool=${slice.toolName} offset=${slice.offset} returned=${slice.content.length}/${slice.totalChars} chars has_more=${slice.hasMore}]`;
      return { content: `${header}\n${slice.content}`, isError: false };
    },
  };
}
