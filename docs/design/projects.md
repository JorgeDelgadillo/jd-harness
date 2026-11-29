# Project-scoped workspaces

Every chat and agent session belongs to an explicit Project. This prevents the desktop UI from silently assigning work to the directory where the core happened to start.

## Quick path

1. Add a project with a name and an existing absolute directory.
2. Select it in the left sidebar to see only its chats.
3. Create a Native or OpenCode chat in that project.
4. Switch projects to activate a chat from the newly selected project, or an empty project workspace if none exists.

## Domain model

| Entity            | Ownership and identity                                                      |
| ----------------- | --------------------------------------------------------------------------- |
| `Project`         | Stable `id`, display `name`, unique canonical `workdir`, and timestamps     |
| `Session`         | Stable `id`, required `projectId`, backend, title, and timestamps           |
| `Session.workdir` | Derived from the owning project at read time; never independently persisted |

A project owns zero or more sessions. Native/OpenCode remains a per-session choice. Messages, usage, summaries, and other session-owned records remain scoped by `sessionId` and follow the existing foreign-key cascades.

## Persistence and migration

Schema v6 introduces `projects` and rebuilds `sessions` with a required `project_id` foreign key.

For each distinct legacy `sessions.workdir`, the migration:

1. Creates one project with a generated stable id and the legacy path as its initial name.
2. Reuses that project for every session with the same workdir.
3. Recreates sessions with `project_id`, backend, OpenCode mapping, and timestamps intact.
4. Leaves messages and other session-owned records linked to the same session ids.
5. Restores SQLite foreign-key enforcement after the table rebuild, including on migration failure.

The UI displays the directory basename for migrated projects whose name is still the full path. Data deletion is not part of the migration.

## Core commands

| Command          | Behavior                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| `project.list`   | Lists projects ordered by recent activity and name                                              |
| `project.create` | Validates and canonicalizes an existing absolute directory, then creates or returns its project |
| `project.delete` | Deletes the project and cascades its sessions; unknown ids are rejected                         |
| `session.create` | Resolves an explicit `projectId`, or resolves a workdir for headless compatibility              |

`project.create` is idempotent by canonical workdir. Relative paths, missing paths, files, and unknown project ids are rejected. Creating a session for an unknown project never falls back to the launch directory.

## GUI state rules

`activeProjectId` and `activeId` are separate:

- The active project filters the sidebar chat list.
- Activating a chat also selects its owning project, including global search results.
- Switching or creating a project clears the previous chat view before activating the appropriate chat or empty state.
- Every GUI session-creation path passes `projectId`, including backend switches and branches.
- Project deletion removes its chats from state and clears the active chat only when it belonged to that project.

`JD_WORKDIR ?? process.cwd()` remains only as a headless fallback. It is not a valid substitute for project selection in the desktop UI.

## Security and permissions

- Project directories must exist and resolve through the filesystem's canonical path before persistence.
- File-tool confinement continues to use the derived session workdir; symlink escape protections are unchanged.
- Permission rules, provider credentials, MCP configuration, and OpenCode credentials keep their existing semantics.
- Project deletion is explicit in the UI and confirms that all project chats will be deleted.
- No directory-picker dependency is required by this iteration; the core validates the entered path.

## Verification

- Project creation, lookup, idempotent workdir ownership, and derived session workdir.
- Legacy v5-to-v6 migration with multiple sessions per project and message preservation.
- Project/session/message cascade deletion.
- Project commands, unknown ids, invalid directories, and headless fallback reuse.
- Project-aware reducer behavior, sidebar filtering/actions, and project creation errors.
- Existing storage, core, and desktop suites remain required.

## Non-goals for this iteration

- Per-project provider, model, MCP, or permission overrides.
- Editing a project's workdir after creation.
- Native directory-picker dependencies.
- Project-specific vector memory or automatic memory injection.
