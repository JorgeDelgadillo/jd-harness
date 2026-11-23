import { describe, expect, it } from "vitest";
import { parseFileReference } from "./filePath";

describe("parseFileReference", () => {
  it("recognizes relative and absolute file paths", () => {
    expect(parseFileReference("src/App.tsx")).toEqual({ path: "src/App.tsx", line: null });
    expect(parseFileReference("./README.md")).toEqual({ path: "README.md", line: null });
    expect(parseFileReference("/home/me/project/a.ts")).toEqual({
      path: "/home/me/project/a.ts",
      line: null,
    });
    expect(parseFileReference("Cargo.lock")).toEqual({ path: "Cargo.lock", line: null });
    expect(parseFileReference(".gitignore")).toEqual({ path: ".gitignore", line: null });
  });

  it("extracts line suffixes", () => {
    expect(parseFileReference("src/App.tsx:42")).toEqual({ path: "src/App.tsx", line: 42 });
    expect(parseFileReference("src/App.tsx#L7")).toEqual({ path: "src/App.tsx", line: 7 });
  });

  it("rejects commands, URLs, globs, and unknown extensions", () => {
    expect(parseFileReference("pnpm test")).toBeNull();
    expect(parseFileReference("https://example.com/a.ts")).toBeNull();
    expect(parseFileReference("src/**/*.ts")).toBeNull();
    expect(parseFileReference("src/")).toBeNull();
    expect(parseFileReference("example.com")).toBeNull();
    expect(parseFileReference("foo.unknownext")).toBeNull();
    expect(parseFileReference("$ npm test")).toBeNull();
  });
});
