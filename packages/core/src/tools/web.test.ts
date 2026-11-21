import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolContext } from "../types";
import { webFetchTool } from "./web";

function context(): ToolContext {
  return {
    workdir: mkdtempSync(path.join(tmpdir(), "jd-web-")),
    signal: new AbortController().signal,
  };
}

describe("web_fetch", () => {
  it("refuses loopback and private addresses", async () => {
    const server = createServer((_request, response) => response.end("secret"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no test port");

    try {
      const result = await webFetchTool.execute(
        { url: `http://127.0.0.1:${address.port}/` },
        context(),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("private address");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("rejects non-http protocols", async () => {
    const result = await webFetchTool.execute({ url: "file:///etc/passwd" }, context());
    expect(result.isError).toBe(true);
    expect(result.content).toContain("only http(s)");
  });
});
