# Port map: jd-harness

12 of 49 units have a Rust port; no original changed since it was recorded.

## Ports

| Unit                               | Crate                 | In Rust                                                                                                                                                                             | Kept in the original                       | Cases | Last diff | Original  | Last change |
| ---------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ----: | --------: | --------- | ----------- |
| `apps/desktop/src/btwCommand.ts`   | `rust/btwcommand-rs`  | `parseBtwCommand`                                                                                                                                                                   | -                                          |   223 |   223/223 | unchanged | none        |
| `apps/desktop/src/filePath.ts`     | `rust/filepath-rs`    | `parseFileReference`                                                                                                                                                                | -                                          |   237 |   237/237 | unchanged | none        |
| `apps/desktop/src/providers.ts`    | `rust/providers-rs`   | `providerOption`                                                                                                                                                                    | -                                          |   211 |   211/211 | unchanged | none        |
| `packages/core/src/btw.ts`         | `rust/btw-rs`         | `parseBtwCommand`, `buildMainSessionSnapshot`, `buildBtwSystemPrompt`, `formatBtwTranscript`, `formatBtwInjectHandoff`, `formatBtwSummaryHandoff`                                   | `selectBtwTools`                           |  1272 | 1272/1272 | unchanged | none        |
| `packages/core/src/context.ts`     | `rust/context-rs`     | `estimateTokens`, `estimateToolSchemaMetrics`, `historyTokenCount`, `splitForCompaction`, `buildProviderMessages`, `buildSystemPrompt`, `buildContextReport`, `formatContextReport` | `toToolSchemas`                            |  1863 | 1863/1863 | unchanged | none        |
| `packages/core/src/continuity.ts`  | `rust/continuity-rs`  | `normalizeTaskState`, `isTaskStateEmpty`, `formatTaskStatePrompt`, `formatArtifactReference`, `sliceArtifact`                                                                       | `createReadArtifactTool`                   |  1091 | 1091/1091 | unchanged | none        |
| `packages/core/src/git.ts`         | `rust/git-rs`         | `parseGitStatus`                                                                                                                                                                    | `runGit`                                   |   223 |   223/223 | unchanged | none        |
| `packages/core/src/paths.ts`       | `rust/paths-rs`       | `resolveWithin`                                                                                                                                                                     | `sessionRoot`                              |   232 |   228/232 | unchanged | none        |
| `packages/core/src/permissions.ts` | `rust/permissions-rs` | `buildRememberRule`, `PermissionEngine`                                                                                                                                             | -                                          |   491 |   491/491 | unchanged | none        |
| `packages/core/src/skills.ts`      | `rust/skills-rs`      | `discoverSkills`, `loadSkillDocument`, `formatSkillCatalogPrompt`, `formatActiveSkillBlock`                                                                                         | -                                          |   892 |   892/892 | unchanged | none        |
| `packages/core/src/util.ts`        | `rust/util-rs`        | `truncate`, `firstLine`, `positiveInt`, `asString`                                                                                                                                  | `newId`, `openExternalUrl`, `errorMessage` |   631 |   631/631 | unchanged | none        |
| `packages/opencode/src/events.ts`  | `rust/events-rs`      | `mapOpenCodeEvent`                                                                                                                                                                  | -                                          |   220 |   220/220 | unchanged | none        |

## Not ported yet

In the order `analyze` suggests.

| Unit                                          | Status  | Lines | Exports | Readiness |
| --------------------------------------------- | ------- | ----: | ------: | --------: |
| `packages/providers/src/anthropic.ts`         | ready   |   115 |       3 |        93 |
| `packages/providers/src/google.ts`            | ready   |   223 |       2 |        74 |
| `packages/providers/src/openrouter.ts`        | ready   |    69 |       3 |        87 |
| `packages/core/src/types.ts`                  | caution |    25 |       2 |        86 |
| `packages/providers/src/ollama.ts`            | caution |    41 |       1 |        96 |
| `packages/contracts/src/index.ts`             | ready   |   572 |       3 |        85 |
| `packages/providers/src/openai.ts`            | caution |    63 |       1 |        89 |
| `packages/providers/src/types.ts`             | ready   |    32 |       0 |        95 |
| `apps/desktop/src/api.ts`                     | ready   |    19 |       2 |        95 |
| `packages/core/src/dispatch.ts`               | caution |   150 |       1 |        96 |
| `packages/opencode/src/types.ts`              | ready   |   210 |       2 |        81 |
| `packages/providers/src/fake.ts`              | ready   |    67 |       7 |        92 |
| `apps/desktop/src/state.ts`                   | ready   |   655 |       2 |        86 |
| `packages/core/src/provider-registry.ts`      | caution |    55 |       1 |        99 |
| `packages/mcp/src/oauth.ts`                   | ready   |   260 |       6 |        74 |
| `packages/storage/src/db.ts`                  | caution |   182 |       1 |        91 |
| `packages/core/src/workspace.ts`              | ready   |   253 |       7 |        68 |
| `packages/core/src/main.ts`                   | ready   |   202 |       0 |        86 |
| `packages/core/src/protocol/`                 | caution |   105 |       3 |        83 |
| `packages/providers/src/index.ts`             | ready   |     8 |       0 |       100 |
| `packages/storage/src/index.ts`               | ready   |   825 |       1 |        78 |
| `packages/mcp/src/index.ts`                   | ready   |     2 |       0 |       100 |
| `packages/opencode/src/index.ts`              | ready   |     3 |       0 |       100 |
| `apps/desktop/src/main.tsx`                   | keep    |    23 |       0 |        93 |
| `packages/core/src/runner.ts`                 | ready   |    18 |       0 |        94 |
| `apps/desktop/src/components/settings/`       | keep    |   579 |       3 |        69 |
| `packages/providers/src/openai-compatible.ts` | ready   |   242 |       6 |        58 |
| `packages/mcp/src/host.ts`                    | ready   |   639 |       4 |        52 |
| `servers/demo/src/index.ts`                   | ready   |   131 |       0 |        78 |
| `packages/opencode/src/host.ts`               | blocked |   570 |       1 |        38 |
| `apps/desktop/src/App.tsx`                    | keep    |  1291 |       1 |        51 |
| `packages/core/src/engine.ts`                 | caution |   990 |       2 |        37 |
| `packages/core/src/tools/`                    | caution |   638 |       2 |        36 |
| `packages/core/src/opencode-runner.ts`        | caution |   608 |       1 |        50 |
| `packages/core/src/native-runner.ts`          | caution |  1072 |       1 |        44 |
| `scripts/`                                    | caution |   532 |       0 |        29 |
| `apps/desktop/src/components/`                | keep    |  3241 |      21 |         0 |

5 of these units have no port on purpose (1 blocked, 4 kept in the original), so 32 units are left to port:

- `apps/desktop/src/main.tsx`: keep, UI code: keep in the original language
- `apps/desktop/src/components/settings/`: keep, UI code: keep in the original language
- `packages/opencode/src/host.ts`: blocked, Uses dynamic code (eval, code built at runtime or computed imports)
- `apps/desktop/src/App.tsx`: keep, UI code: keep in the original language
- `apps/desktop/src/components/`: keep, UI code: keep in the original language

Regenerate with `rust-anything map --write`. Commit this file: when the original changes upstream, the next map marks every port whose recording it outdated.
