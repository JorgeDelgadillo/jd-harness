import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAIProvider } from "./openai";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAIProvider", () => {
  it("exposes known prices and leaves unknown models unpriced", () => {
    const provider = new OpenAIProvider();
    expect(provider.priceFor("gpt-5")).toEqual({ inputPerMTok: 1.25, outputPerMTok: 10 });
    expect(provider.priceFor("gpt-5-mini")).not.toBeNull();
    expect(provider.priceFor("unknown-model")).toBeNull();
  });

  it("filters non-chat models returned by the models endpoint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            data: [{ id: "gpt-5" }, { id: "text-embedding-3-small" }, { id: "whisper-1" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const models = await new OpenAIProvider().listModels("test-key");
    expect(models.map((model) => model.id)).toEqual(["gpt-5"]);
    expect(models[0]?.inputPricePerMTok).toBe(1.25);
  });

  it("falls back to the built-in catalog when the endpoint fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 500 })),
    );

    const models = await new OpenAIProvider().listModels("test-key");
    expect(models.some((model) => model.id === "gpt-5")).toBe(true);
    expect(models.every((model) => model.inputPricePerMTok !== null)).toBe(true);
  });
});
