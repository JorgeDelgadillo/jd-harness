import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { OpenCodeHost } from "./host";

const hasOpenCode = (() => {
  try {
    execFileSync("opencode", ["--version"], { timeout: 5_000, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasOpenCode)("OpenCodeHost detection", () => {
  it("detects an installed OpenCode 2.x binary", async () => {
    const host = new OpenCodeHost();
    const status = await host.detect();
    expect(status.available).toBe(true);
    expect(status.version).toMatch(/^2\./);
    expect(status.binary).toBe("opencode");
  });
});

describe.skipIf(hasOpenCode)("OpenCodeHost without a binary", () => {
  it("reports a missing binary without throwing", async () => {
    const host = new OpenCodeHost({
      binary: "definitely-not-opencode",
      probeCommonPaths: false,
    });
    const status = await host.detect();
    expect(status.available).toBe(false);
    expect(status.error).toMatch(/not found/i);
  });
});
