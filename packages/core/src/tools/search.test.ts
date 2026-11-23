import { describe, expect, it } from "vitest";
import { globToRegExp } from "./search";

describe("globToRegExp", () => {
  it("**/*.ts matches root files and nested files, but not other extensions", () => {
    const matcher = globToRegExp("**/*.ts");
    expect(matcher.test("root.ts")).toBe(true);
    expect(matcher.test("src/nested/file.ts")).toBe(true);
    expect(matcher.test("a.js")).toBe(false);
  });

  it("src/*.ts stays within one directory level", () => {
    const matcher = globToRegExp("src/*.ts");
    expect(matcher.test("src/a.ts")).toBe(true);
    expect(matcher.test("src/nested/a.ts")).toBe(false);
  });

  it("?.ts matches exactly one character", () => {
    const matcher = globToRegExp("?.ts");
    expect(matcher.test("a.ts")).toBe(true);
    expect(matcher.test("ab.ts")).toBe(false);
  });

  it("treats regex-special characters in the pattern literally", () => {
    const plus = globToRegExp("a+b.ts");
    expect(plus.test("a+b.ts")).toBe(true);
    // Unescaped, "a+" would match one-or-more "a" and hit "ab.ts".
    expect(plus.test("ab.ts")).toBe(false);

    const group = globToRegExp("file(1).ts");
    expect(group.test("file(1).ts")).toBe(true);
    // Unescaped, "(1)" would be a group and hit "file1.ts".
    expect(group.test("file1.ts")).toBe(false);

    const dot = globToRegExp("a.b.ts");
    expect(dot.test("a.b.ts")).toBe(true);
    // Unescaped, "." would match any character.
    expect(dot.test("axb.ts")).toBe(false);

    const brackets = globToRegExp("[a].md");
    expect(brackets.test("[a].md")).toBe(true);
    // Unescaped, "[a]" would be a character class and hit "a.md".
    expect(brackets.test("a.md")).toBe(false);

    const alternation = globToRegExp("x|y.md");
    expect(alternation.test("x|y.md")).toBe(true);
    // Unescaped, "|" would split the pattern and hit "y.md".
    expect(alternation.test("y.md")).toBe(false);
  });
});
