# Settings import discovery

Only the Import panel requests `GET /api/codevalanche-desktop/import/sources?apps=settings`. The unqualified route retains the original four entries. Discovery checks fixed paths and distinguishes an executable from a profile. No launch, recursive search, registry or credential access is needed. QA profiles opt out.

| App | Profile marker relative to the user home | Scope |
| --- | --- | --- |
| [ZCode](https://github.com/zai-org/ZCode/tree/HEAD/apps/zcode-cli/packages/adapters/src/storage/session-store) | `.zcode/cli/db/db.sqlite` | Manual preview and import of compatible interactive sessions |
| [T3 Code](https://github.com/pingdotgg/t3code) | `.t3/userdata/statev2.sqlite` or legacy `.t3/userdata/state.sqlite` | One profile. Only v2 can offer manual preview. See versioned state (`796103f4`) |
| [Synara](https://github.com/Emanuele-web04/synara/issues/979) | `.synara/userdata/state.sqlite` | Detection only. Provider history may already have been imported. See thread-scoped messages (`afbca770`) |
| [Orca](https://orca.dev/docs) | Executable only | Runs multiple agents. No distinct, deduplicated transcript source established. See session index (`7ceeb8fb`) |

Windows checks standard per-user Programs and Program Files locations, including T3Code nightly and synara-desktop. macOS checks system and user Applications bundles. Linux checks fixed binary names under /usr/bin, /usr/local/bin, ~/.local/bin and /opt. Redirected homes, portable builds, symlinks, alternative paths and custom profiles can be missed. Windows executable names and synthetic fixtures were checked. Other operating systems require native qualification.

## Shared history

The Settings scan only checks these markers. It never opens the shared databases. A profile and an executable can both be present. Only original sources with eligible history are suggested. A matching title, timestamp or message body cannot prove that two different apps refer to the same conversation.

- **Versioned state** (`796103f4`). Under `apps/server/src/`, see `config.ts`, `persistence/initializeV2Database.ts` and `orchestration-v2/{Orchestrator,ProjectionStore}.ts`. A thread may attach an imported native thread after creation. Its message projection is keyed by app message ID, can include hidden items and has no mandatory upstream message ID.
- **Thread-scoped messages** (`afbca770`). Under `apps/server/src/`, see `orchestration/projectImportSources.ts` and `persistence/Migrations/057_ThreadScopedProjectionMessageIdentity.ts`. Codex and Claude project imports coexist with native messages. The key is local to a thread and the source defaults to native. Neither field proves unique provider history.
- **Session index** (`7ceeb8fb`). Under `src/main/`, see `native-chat/transcript-reader.ts`, `native-chat/agent-session-journal/history-import` and `ai-vault-search/storage/session-search-schema.ts`. The journal can adopt provider transcripts and the search index caches their content. Bot-group records and inter-agent mail are outside the user chat import scope.

The import engine keys each conversation by source and external ID. A second reader of shared transcripts would mint unrelated identities. Manual requests with only a source ID remain rejected for these three apps. No cross-source deduplication by text.

## Independent v2 history

The public reference above defines the SQLite projections in `persistence/Migrations/055_OrchestrationV2.ts` and `OrchestrationV2/Foundation.ts`. See also `packages/contracts/src/orchestrationV2.ts` for creation, lineage and provider fields. The provider instance or model label alone does not identify a driver.

The optional `manualT3` marker enables an explicit `?apps=t3-code` check. The same read-only copy and WAL checks apply as below. The reader requires the six real tables and their primary keys in `t3.rs`. The query in `t3.sql` accepts only user-created root threads with a single supported driver, completed runs and consistent provider links. It excludes mixed histories, migrated or inherited threads, transfers, archived or deleted threads, and provider or system content outside the completed user and assistant timeline. The allowlist is intentionally narrow. An empty eligible set is possible on a valid database.

Preview returns a count and a fingerprint of eligible fields. No text, titles, paths or source IDs of individual messages leave the reader. A manual POST must include the same `t3Preview` fingerprint, with `sourceId: "t3-code"` or as part of Import all. The server rechecks the entire selection before any import. Changed data requires another preview. Background scans never request this source.

The shared engine takes the last 100 text messages per thread, in timeline order. The source thread and message keys identify repeats regardless of title. Snapshot and WAL are limited to 512 MiB combined. Up to 100,000 selected rows and 32 MiB of projected fields are accepted. Incompatible snapshots, repeated message identities and oversized selections are refused.

## ZCode

The check action requests `?apps=zcode`. The reader uses a temporary private copy of the database and WAL. It counts eligible sessions and sends no text or paths to the panel. Manual import rechecks the source. Import all requests ZCode only after a positive preview. ZCode is outside the watcher, startup and single-conversation sync lists.

The adapter requires the session-store deletion, archive, task and sequence columns. It imports plain user and assistant text, excluding child tasks, tool calls, reasoning and synthetic or ignored parts. The shared engine selects the last 100 messages per session. A source session ID and message ID identify repeats within ZCode. It cannot recognize transcripts manually converted between products. Limits are 512 MiB of database and WAL, 100,000 visible parts and 32 MiB of text plus session IDs and titles. Incompatible snapshots are refused. Tests use synthetic SQLite files only.

## Local marks

The four files in `public/brand/import` come from [ZCode](https://github.com/zai-org/ZCode/blob/HEAD/packages/desktop/build/icon.png), [T3 Code](https://github.com/pingdotgg/t3code/blob/HEAD/assets/prod/logo.svg), [Orca](https://github.com/stablyai/orca/blob/HEAD/resources/icon.png) and [Synara](https://github.com/Emanuele-web04/synara/blob/HEAD/apps/desktop/resources/icon.png). Claude and ChatGPT reuse the local provider marks. Codex and Cursor use LobeHub paths with the notice in ImportSourceLogo.tsx.
