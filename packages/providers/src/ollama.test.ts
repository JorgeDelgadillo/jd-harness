import { afterEach, describe, expect, it, vi } from "vitest";
import { OllamaProvider } from "./ollama";

describe("OllamaProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("needs no API key and prices local inference at zero", () => {
    const provider = new OllamaProvider();
    expect(provider.requiresApiKey).toBe(false);
    expect(provider.priceFor("qwen3:8b")).toEqual({ inputPerMTok: 0, outputPerMTok: 0 });
  });

  it("lists local models from /api/tags", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              models: [{ name: "qwen3:8b" }, { name: "llama3.3:latest" }],
            }),
            { status: 200 },
          ),
      ),
    );
    const models = await new OllamaProvider().listModels();
    expect(models.map((model) => model.id)).toEqual(["llama3.3:latest", "qwen3:8b"]);
    expect(models[0]?.inputPricePerMTok).toBe(0);
  });

  it("returns an empty list when Ollama is not running", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      }),
    );
    expect(await new OllamaProvider().listModels()).toEqual([]);
  });
});
