import type { LlmProvider, ModelPrice, ProviderEvent, ProviderRequest } from "./types";

export type ScriptedEvents = Array<
  ProviderEvent | { type: "sleep"; ms: number } | { type: "error"; error: unknown }
>;

export function sleepEvent(ms: number): { type: "sleep"; ms: number } {
  return { type: "sleep", ms };
}

export function errorEvent(error: unknown): { type: "error"; error: unknown } {
  return { type: "error", error };
}

export function textDelta(text: string): ProviderEvent {
  return { type: "text_delta", text };
}

export function toolCall(callId: string, name: string, input: unknown): ProviderEvent {
  return { type: "tool_call", callId, name, input };
}

export function messageDone(inputTokens: number, outputTokens: number): ProviderEvent {
  return {
    type: "message_done",
    stopReason: "end_turn",
    usage: { inputTokens, outputTokens },
  };
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Deterministic provider for golden/trace tests: each `stream` call
 * consumes the next scripted response. Records every request for
 * assertions.
 */
export class ScriptedProvider implements LlmProvider {
  readonly name = "scripted";
  readonly requests: ProviderRequest[] = [];
  private index = 0;

  constructor(
    private readonly script: ScriptedEvents[],
    private readonly price: ModelPrice | null = null,
  ) {}

  priceFor(_model: string): ModelPrice | null {
    return this.price;
  }

  async *stream(
    req: ProviderRequest,
    _apiKey: string,
    signal?: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    this.requests.push(req);
    const events = this.script[this.index];
    this.index += 1;
    if (!events) throw new Error("script exhausted: add more scripted responses");

    for (const event of events) {
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      if (event.type === "sleep") {
        await abortableSleep(event.ms, signal);
        continue;
      }
      if (event.type === "error") throw event.error;
      yield event;
    }
  }
}
