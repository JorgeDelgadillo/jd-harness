# Crate Research: `reqwest` + `eventsource-stream` (LLM & OpenCode HTTP/SSE)

Replaces: `@anthropic-ai/sdk`, `@opencode/client`, and native `fetch` SSE parsing (`packages/providers`, `packages/opencode`).

## Primary Sources

- `reqwest`: `https://docs.rs/reqwest`
- `eventsource-stream`: `https://docs.rs/eventsource-stream`
- Anthropic Messages API streaming spec: `https://docs.anthropic.com/en/api/messages-streaming`

## Key Capabilities & Feature Flags

- `reqwest` (`features = ["json", "stream", "rustls-tls"]`): Pure-Rust TLS (no OpenSSL system dependency on Linux AppImage), streaming response bodies (`bytes_stream()`), custom headers, timeouts, and cancellation via `tokio_util::sync::CancellationToken`.
- `eventsource-stream`: Converts any `Stream<Item = Result<Bytes, E>>` into typed SSE `Event` frames (`event`, `data`, `id`).

## Semantic Traps & Gaps

1. **Cancellation / AbortSignal**: TypeScript passes `AbortSignal` to `fetch` and `@anthropic-ai/sdk`. In Rust, use `tokio::select!` with `CancellationToken` to abort in-flight HTTP streams immediately and emit the exact same abort error/event.
2. **Anthropic SSE event types**: `message_start`, `content_block_start`, `content_block_delta` (`text_delta`, `input_json_delta`), `content_block_stop`, `message_delta`, `message_stop`, `ping`, `error`.
3. **OpenCode dynamic import blocker**: `packages/opencode/src/host.ts:626` only used `new Function("specifier", "return import(specifier)")` to bridge CJS/ESM for `@opencode/client`. In Rust, talking to the OpenCode local HTTP/SSE server directly with `reqwest` + `eventsource-stream` removes the blocker entirely.
4. **JSON number / null handling**: OpenAI-compatible and Gemini SSE payloads vary in optional fields; use `#[serde(default)]` and `Option<T>` defensively.
