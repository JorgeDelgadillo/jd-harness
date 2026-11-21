import { realpathSync } from "node:fs";
import path from "node:path";
import { EngineError } from "./types";

/** Canonical session root, or a typed error when the workdir is missing. */
export function sessionRoot(workdir: string): string {
  try {
    return realpathSync(workdir);
  } catch (err) {
    throw new EngineError(
      "unknown_workdir",
      `Session workdir is not accessible: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Resolve a path inside the session workdir. Absolute paths are accepted
 * only when they resolve inside the root. The deepest existing ancestor is
 * canonicalized, so a symlink cannot be used to escape even when the final
 * file does not exist yet.
 */
export function resolveWithin(root: string, input: string): string {
  const base = sessionRoot(root);
  const target = path.resolve(base, input.length > 0 ? input : ".");
  let probe = target;
  const tail: string[] = [];
  let resolved: string | null = null;

  for (;;) {
    try {
      resolved = realpathSync(probe);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
  }

  const canonical = resolved === null ? target : path.join(resolved, ...tail);
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  if (canonical !== base && !canonical.startsWith(prefix)) {
    throw new EngineError("path_outside", "Path escapes the session workdir");
  }
  return canonical;
}
