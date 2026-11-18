---
name: Release Packaging
description: Version, build, sign, and distribute jd-harness releases for macOS and Linux
---

# Release Packaging

## Versioning

- SemVer. Breaking changes to the config format or session schema bump
  the major.
- Version source of truth: one field (package metadata), read by the
  Tauri bundle. One place, no drift.
- Changelog generated from Conventional Commits (`feat`, `fix`, `docs`
  sections). Never hand-edit released entries.

## Build matrix

| Target                        | Artifact          | Notes                                              |
| ----------------------------- | ----------------- | -------------------------------------------------- |
| macOS (aarch64 + x86_64)      | universal `.dmg`  | Developer ID signature + notarization required    |
| Linux x86_64                  | `.AppImage`       | primary internal distribution format               |
| Linux                         | `.deb`            | for an internal apt repo, if adopted              |

## Distribution (personal → internal)

1. **Personal**: artifacts attached to local releases; updates checked
   against a private endpoint or skipped.
2. **Internal company**: private Homebrew tap (macOS) and/or an internal
   apt repo (Linux); the Tauri updater pointed at an endpoint inside the
   VPN. Updater artifacts must be signed — signing keys never live in
   the repo.

## Release checklist

1. All tests green on both platforms; manual smoke of a session with a
   tool call plus one MCP server.
2. Update the changelog; bump the version; tag `vX.Y.Z`.
3. Build all artifacts from a clean checkout; verify signatures and
   notarization logs.
4. Smoke-test the artifacts themselves (not the dev build): install,
   run, update check.
5. Record the release in the internal notes if distributing at work.
