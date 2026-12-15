# Crate Research: Tauri 2 + Leptos (WASM) + `pulldown-cmark` + `syntect`

Replaces: `react`, `react-dom`, `@tauri-apps/api`, `react-markdown`, `remark-gfm`, `highlight.js`, `rehype-highlight` (`apps/desktop/src`).

## Primary Sources

- Tauri v2 + Leptos guide: `https://v2.tauri.app/start/frontend/leptos/`
- Leptos CSR docs: `https://docs.rs/leptos`
- Trunk bundler: `https://trunkrs.dev/`
- `pulldown-cmark`: `https://docs.rs/pulldown-cmark`
- `syntect`: `https://docs.rs/syntect`

## Key Capabilities & Configuration

- **Leptos (`features = ["csr"]`)** compiled to `wasm32-unknown-unknown` via **Trunk** (`beforeDevCommand: "trunk serve"`, `beforeBuildCommand: "trunk build"`, `frontendDist: "../dist"` in `tauri.conf.json`).
- **Tauri IPC from WASM**: Call `window.__TAURI__.core.invoke` and `window.__TAURI__.event.listen` via `wasm-bindgen` (or `tauri-sys`), keeping `withGlobalTauri: true` in `tauri.conf.json`.
- **Markdown + GFM**: `pulldown-cmark` with `Options::ENABLE_TABLES | ENABLE_STRIKETHROUGH | ENABLE_TASKLISTS` replaces `react-markdown` + `remark-gfm`.
- **Syntax highlighting in WASM**: `syntect` with `default-features = false, features = ["default-fancy"]` (pure-Rust `fancy-regex` engine instead of Oniguruma C bindings, which do not compile cleanly to `wasm32`).

## Semantic Traps & Gaps

1. **WASM bundle size & init cost**: `syntect::parsing::SyntaxSet::load_defaults_newlines()` is expensive; cache it once in `std::sync::LazyLock` (never inside a reactive signal or per-render).
2. **HTML sanitization**: Rendering `pulldown-cmark` HTML via `inner_html` must escape raw HTML from LLM output (or sanitize with `ammonia`) to match `react-markdown`'s default XSS safety.
3. **Prerequisites to install before UI wave**: `rustup target add wasm32-unknown-unknown`, `cargo install trunk`, `cargo install wasm-bindgen-cli`.
4. **CSS preservation**: Existing CSS files in `apps/desktop/src/` can be loaded directly via `<link data-trunk rel="css" href="..." />` in `index.html`, preserving visual parity with zero CSS rewrite.
