# fn4-import golden answers

These are the answers that the Claude Code, Codex and Cursor import adapters give for the fixed inputs in `tests/chat/fn4-import.rs`. They are used by `claude_and_codex_adapters_match_frozen_ts_answers_including_utf16_and_anchors` and `cursor_wal_copy_and_lookup_match_frozen_ts_answers_and_leave_source_bytes_unchanged`.

Why they are frozen: these two tests used to compare the native adapters with the TypeScript ones (`lib/desktop/conversation-import/{claudeCode,codex,cursor}ImportSource.ts`, run through `tests/chat/fn4-import-oracle.mjs`). Those TypeScript files were deleted before n10, and nothing replaced them. The native adapters (`codevalanche-conversations/src/imports/{claude,codex,cursor}.rs`) are unchanged from the synthetic base to n10-tip-1715.

- Captured from: the synthetic base **3c19c9ee** (the native adapters as they were before n10), with this commit's `tests/chat/fn4-import.rs` applied.
- Capture command, run in `desktop/native/rust/codevalanche-conversations`:
  `FN4_GOLDEN_WRITE=1 FN4_TEST_ROOT=<scratch> FN4_NODE_EXECUTABLE=<node> cargo test --test fn4-import frozen_ts`
- Format:
  - `serde_json::to_string_pretty` of the answer;
  - the test's temporary folder is replaced by `{ROOT}`;
  - path separators are `/`, so the same files hold on Windows;
  - the Codex file's time is fixed in the test at 2026-01-01T00:02:00Z.

The assertions on UTF-16 (lone surrogates), on anchors and on the Cursor database and WAL bytes stay in the tests as they were.

`state.json` is the saved import state for the fixed state in `state_save_matches_ts_bytes_preserves_surrogates_and_bounds_only_clone`: the exact bytes the TypeScript writer (`saveConversationImportState`) gave for it, captured right before that file was deleted. The native writer must give the same bytes.
