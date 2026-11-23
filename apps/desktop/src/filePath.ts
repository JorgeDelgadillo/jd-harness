export interface FileReference {
  path: string;
  line: number | null;
}

const KNOWN_FILENAMES = new Set([
  "Dockerfile",
  "Gemfile",
  "Justfile",
  "LICENSE",
  "Makefile",
  "Procfile",
  "Rakefile",
]);

const KNOWN_EXTENSIONS = new Set([
  "astro",
  "bash",
  "c",
  "cc",
  "cfg",
  "cjs",
  "conf",
  "cpp",
  "css",
  "csv",
  "env",
  "fish",
  "gif",
  "go",
  "gql",
  "graphql",
  "h",
  "hpp",
  "htm",
  "html",
  "ini",
  "java",
  "jpeg",
  "jpg",
  "js",
  "json",
  "jsx",
  "kt",
  "lock",
  "log",
  "md",
  "mdx",
  "mjs",
  "pdf",
  "png",
  "proto",
  "ps1",
  "py",
  "rs",
  "scss",
  "sh",
  "sql",
  "svelte",
  "svg",
  "swift",
  "toml",
  "ts",
  "tsx",
  "txt",
  "vue",
  "wasm",
  "webp",
  "xml",
  "yaml",
  "yml",
  "zsh",
]);

/**
 * Recognizes likely file references in inline code or relative Markdown
 * links. Commands, URLs, globs, and prose are rejected so only paths that
 * can be opened in the Files panel become clickable.
 */
export function parseFileReference(raw: string): FileReference | null {
  let value = raw.trim();
  if (value.length === 0 || value.length > 300) return null;

  if (value.startsWith("file://")) {
    try {
      value = decodeURIComponent(new URL(value).pathname);
    } catch {
      return null;
    }
  }
  if (value.includes("://") || value.startsWith("//")) return null;
  if (/[\s<>|*?{}"']/.test(value)) return null;
  if (value.startsWith("$") || value.startsWith("-") || value.startsWith("~")) return null;

  let line: number | null = null;
  const lineMatch = /^(.*?)(?::(\d+)|#L?(\d+))$/.exec(value);
  if (lineMatch) {
    value = lineMatch[1] ?? value;
    line = Number(lineMatch[2] ?? lineMatch[3]);
  }

  value = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (value.length === 0 || value === "." || value === ".." || value.endsWith("/")) return null;

  const name = value.split("/").at(-1) ?? "";
  if (name.length === 0) return null;
  if (KNOWN_FILENAMES.has(name)) return { path: value, line };
  if (/^\.[\w.-]+$/.test(name)) return { path: value, line };

  const extension = /\.([A-Za-z][A-Za-z0-9]{0,9})$/.exec(name)?.[1]?.toLowerCase();
  if (!extension || !KNOWN_EXTENSIONS.has(extension)) return null;
  return { path: value, line };
}
