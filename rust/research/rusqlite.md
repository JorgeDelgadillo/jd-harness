# Crate Research: `rusqlite` (SQLite Storage)

Replaces: `better-sqlite3` (`packages/storage`).

## Primary Sources

- Crate docs: `https://docs.rs/rusqlite`
- Repository: `https://github.com/rusqlite/rusqlite`

## Key Capabilities & Feature Flags

- `bundled`: Compiles and statically links SQLite into the Rust binary, eliminating system `libsqlite3` version drift on Linux/macOS.
- Synchronous API matching `better-sqlite3` semantics directly (prepared statements, transactions, WAL mode, foreign keys).

## Semantic Traps & Gaps

1. **Blocking on `tokio`**: `rusqlite::Connection` is `!Sync` and synchronous. Wrap DB operations in `tokio::task::spawn_blocking` or a dedicated DB actor thread when called from async `jd-core` handlers.
2. **Schema compatibility (ADR-004)**: Must preserve exact table/column names, `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, and migration version tracking from `packages/storage/src/db.ts`.
3. **Integer precision**: SQLite `INTEGER` is signed `i64`; JS `number` is `f64` (safe up to `2^53 - 1`). Timestamps in milliseconds fit comfortably in `i64`.
4. **JSON columns**: Content blocks and metadata stored as JSON text must serialize with identical camelCase keys (`#[serde(rename_all = "camelCase")]`).
