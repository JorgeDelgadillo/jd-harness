# Releasing jd-harness

This document describes how versions, changelogs, desktop installers, and GitHub Releases are produced for jd-harness.

## Versioning policy

jd-harness follows [Semantic Versioning](https://semver.org/):

- **0.x minor releases** correspond to planned roadmap milestones up to `v1.0.0`.
- **Patch releases** (`0.x.1`, `0.x.2`, ...) carry bug fixes, security fixes, and packaging fixes between milestones.
- **Pre-releases** (`0.9.0-rc.1`, `1.0.0-rc.1`) are marked as prereleases on GitHub automatically when the tag contains `-`.
- **Breaking changes** to the config format or SQLite schema require explicit migrations and, post-1.0, a major bump.

### Version synchronization

Every workspace `package.json`, `apps/desktop/src-tauri/tauri.conf.json`, `apps/desktop/src-tauri/Cargo.toml`, `rust/workspace/Cargo.toml`, `rust/desktop-ui/Cargo.toml`, and `CORE_VERSION` in both `packages/contracts/src/index.ts` and `rust/workspace/crates/jd-contracts/src/lib.rs` share a single version.

- Verify lockstep: `pnpm version:check`
- Verify against a git tag: `pnpm version:check --tag v0.2.0`
- Bump all files atomically: `pnpm version:bump <X.Y.Z | patch | minor | major>`

## Milestone map (path to v1.0.0)

| Version  | Milestone                                                                        |
| -------- | -------------------------------------------------------------------------------- |
| `v0.1.0` | Initial walking skeleton and pre-Phase 1 foundation                              |
| `v0.2.0` | Thread workspace UI, Project-scoped workspaces, and Phase 1 (Observable context) |
| `v0.3.0` | Phase 2 — Selective MCP exposure                                                 |
| `v0.4.0` | Phase 3 — Lazy skills                                                            |
| `v0.5.0` | Phase 4 — Continuity and artifacts                                               |
| `v0.6.0` | Phase 5 — BTW side conversations                                                 |
| `v0.9.0` | Phase 6 — Daily-driver hardening (pre-1.0 release candidate gate)                |
| `v1.0.0` | Phase 7 — Embedded user terminal and 1.0 release                                 |

## Installer build matrix

`.github/workflows/release.yml` builds desktop installers automatically on every `v*.*.*` tag push (and supports manual dry-run builds via `workflow_dispatch`):

| Platform                      | Runner           | Installer artifacts             |
| ----------------------------- | ---------------- | ------------------------------- |
| Linux x86_64                  | `ubuntu-22.04`   | `.deb`, `.AppImage`             |
| macOS Apple Silicon (`arm64`) | `macos-15`       | `.dmg` (`aarch64-apple-darwin`) |
| macOS Intel (`x86_64`)        | `macos-15-intel` | `.dmg` (`x86_64-apple-darwin`)  |

Every tagged release also attaches `SHA256SUMS.txt` covering all installer artifacts.

### Optional macOS signing & notarization

When repository secrets are configured, Tauri automatically signs and notarizes macOS `.dmg` builds:

- `APPLE_CERTIFICATE` (base64-encoded `.p12`)
- `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY`
- `APPLE_ID`
- `APPLE_PASSWORD` (app-specific password)
- `APPLE_TEAM_ID`

Without these secrets, macOS `.dmg` installers are still built for personal/local testing (ad-hoc signed). Never store signing keys or passwords in the repository.

## Release procedure

1. Ensure `main` is clean and up to date with `origin/main`.
2. Prepare the version bump and `CHANGELOG.md` entry:
   ```sh
   pnpm release:prepare 0.2.0
   ```
3. Review `CHANGELOG.md` and `git diff`, then run the full verification suite:
   ```sh
   pnpm version:check
   pnpm typecheck
   pnpm test
   pnpm build
   pnpm smoke:core
   cargo clippy --manifest-path rust/workspace/Cargo.toml --workspace --all-targets -- -D warnings
   cargo test --manifest-path rust/workspace/Cargo.toml --workspace
   cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
   cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
   ```
4. Commit the release preparation and create an annotated tag:
   ```sh
   git add -A
   git commit -m "chore(release): v0.2.0"
   git tag -a v0.2.0 -m "Release v0.2.0"
   git push origin main --follow-tags
   ```
5. Wait for the **Release** workflow in GitHub Actions to finish. It verifies versions/tests, builds all Linux and macOS installers, computes `SHA256SUMS.txt`, and creates a **Draft** GitHub Release.
6. Smoke-test the downloaded installer(s), review the draft release notes, and click **Publish release** on GitHub.
