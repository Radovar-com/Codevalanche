# n10: file ceilings raised for 1.1.70 (ledger)

On 15 Nov 2026 the architecture ratchet (`tests/codevalanche-architecture-ratchets.test.mts`, "product file sizes cannot pass their frozen ceilings") was red on the n10 tip 1e50d6fe, with 36 files over their ceiling. The integrator decided that no large file is split before the 1.1.70 freeze, because it is too risky. Each ceiling in `FILE_CEILINGS` was set to the file's size at 1e50d6fe, and each entry carries a comment that points here.

**These files must shrink after 1.1.70.** A ceiling is a limit, not a target: shrinking and deleting stay free, and each split brings its ceiling back down.

Columns: the ceiling before this change, the size at the synthetic base 3c19c9ee (before n10), the size at 1e50d6fe, and the commits base..tip that touched the file (`git log --no-merges 3c19c9ee..1e50d6fe -- <file>`, the first 12).

The 800-line extracted-owner ceiling and the ChatPanel main-component limit were green at 1e50d6fe (ChatPanel main: 782 lines) and were not touched.

## A. Grown by n10 (20 files)

| File | Old ceiling | Base 3c19c9ee | Tip 1e50d6fe | Commits |
|---|---|---|---|---|
| `app/studio/_components/containers/AgentChatContainer.tsx` | 2626 | 2626 | 2634 | 2: 60c69f4c3 b3b40d6e4 |
| `desktop/native/rust/codevalanche-account-credential-authority/src/lib.rs` | 1548 | 1548 | 1574 | 1: faebfcfbe |
| `desktop/native/rust/codevalanche-agent-durable-writer/src/lib.rs` | 1108 | 1108 | 1138 | 3: 1fefba544 82c79d702 a9fae76d9 |
| `desktop/native/rust/codevalanche-agent-runtime/src/actors/claude.rs` | 1071 | 1071 | 1265 | 16: 0665aa7a5 5caaa5f48 b67009e8d 4b01b65f6 c27f6ba1d 60c7e143f 341892b75 596045d38 be173fce3 dc0db65a1 60f19a7ff 0097c8190 … |
| `desktop/native/rust/codevalanche-agent-runtime/src/actors/codex.rs` | 1374 | 1374 | 1490 | 12: 944e94e44 0665aa7a5 b67009e8d b4dd9ef8f 6515ef715 596045d38 be173fce3 bb193255c 007b424e8 8289157c8 8cc6b544f 932e8f592 |
| `desktop/native/rust/codevalanche-agent-runtime/src/actors/zcode.rs` | 1086 | 1086 | 1189 | 3: a08f3d915 7add4e06f 6515ef715 |
| `desktop/native/rust/codevalanche-agent-runtime/src/runtime/native_plans.rs` | 1261 | 1261 | 1269 | 7: 99ddf9cdf f3baf267b 944e94e44 0665aa7a5 b4dd9ef8f f1bb4e3d6 3adec8934 |
| `desktop/native/rust/codevalanche-automation-delivery/src/authority.rs` | 1035 | 1035 | 1105 | 1: 75aa537b8 |
| `desktop/native/rust/codevalanche-missions/src/merge.rs` | 1000 | 643 | 2555 | 40: 0aa6cca2c 92185d351 113ca71d6 359be1ed7 4a84ddf3a 73c27a64e 3cefd0dca 240ad007e 0a8c297be e98835c82 0171b7424 bc03d03fc … |
| `desktop/native/rust/codevalanche-missions/src/text.rs` | 1000 | 515 | 1303 | 25: 4d8bb446a 0aabf08e1 8229ccf54 9f2104844 c55b52c4a 24d054fa1 f7b06987e 66ce7bfea 3380feb4a 633d0f1b4 68473f690 800b4d85b … |
| `desktop/native/rust/codevalanche-missions/src/verify.rs` | 1000 | 102 | 1074 | 17: 7ae4958e6 dfa27c56f df3120485 c6099a29e e8f59f587 68473f690 43dada914 aaa44731d 73c27a64e d8833b5d9 240ad007e 1a1f993ee … |
| `desktop/native/rust/codevalanche-missions/src/wake_batches.rs` | 1000 | — (new) | 1008 | 6: 6c45b8933 a4979c16e 9e01063e1 1093156e0 124ee0b3d 42c57cebd |
| `desktop/native/rust/codevalanche-projects/src/git.rs` | 2631 | 2606 | 2895 | 8: f96de8507 357517f4d 1afe032e5 0aa6cca2c 4884d8096 8b2f2959e ba70cbc2c f0b7bbc96 |
| `desktop/native/rust/kernel/codevalanche-fs-journal/src/blobs.rs` | 1486 | 1486 | 1507 | 1: 4baf25533 |
| `desktop/native/rust/kernel/codevalanche-fs-journal/src/turn.rs` | 1143 | 1028 | 1190 | 4: 4baf25533 2cce1bded 0660a4317 6c45b8933 |
| `desktop/src-tauri/src/native_composition/agents_automations.rs` | 1059 | 1059 | 1098 | 1: 75aa537b8 |
| `desktop/src-tauri/src/native_composition/agents_tools.rs` | 1013 | 1012 | 1019 | 1: d2ed6d72b |
| `desktop/src-tauri/src/native_composition/agents_tools_preview.rs` | 1000 | 1000 | 1030 | 4: 498ed79be 52f127495 6c616784e 40cbba9b0 |
| `desktop/src-tauri/src/native_route_extensions/missions.rs` | 1000 | 751 | 1054 | 22: 6c42f1cd0 75aa537b8 2812afc71 31e4cf075 859dc44dc 0b881520e 0aa6cca2c 0390b5573 1fa5e0448 0171b7424 0659182d0 9f428cfb0 … |
| `lib/localization/codevalancheStudioLocaleKeys.ts` | 2760 | 2749 | 2770 | 10: 69259ea7e c2f9551e2 75aa537b8 13b732d04 bcb9f749f 73626f52d b631e0744 0eadb5b8f a70d63d20 d7df548d2 |

## B. Already over the ceiling at the base, before n10 (16 files)

The suite was already red on these at 3c19c9ee. They are listed separately so the n10 raise does not hide them. Where n10 also grew a file, its Tip column is larger than its Base column.

| File | Old ceiling | Base 3c19c9ee | Tip 1e50d6fe | Commits |
|---|---|---|---|---|
| `app/globals.css` | 2117 | 2217 | 2217 | 0:  |
| `app/studio/_components/CodevalancheStudioShell.tsx` | 1493 | 1495 | 1495 | 0:  |
| `app/studio/_components/CodevalancheStudioSidebarListsView.tsx` | 917 | 921 | 921 | 1: 11cb3fc17 |
| `app/studio/_components/codevalancheResponseTimelineModel.ts` | 1019 | 1029 | 1027 | 3: 69259ea7e 2812afc71 690465ca0 |
| `app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts` | 1046 | 1062 | 1073 | 3: 60c69f4c3 690465ca0 9c5e45f5d |
| `app/studio/_components/onboarding/CodevalancheOnboardingCards.tsx` | 1000 | 1188 | 1188 | 0:  |
| `desktop/native/rust/codevalanche-agent-runtime/src/runtime/execution.rs` | 1813 | 1820 | 1947 | 22: 2812afc71 915adf27c 355005355 1cb5e417e a1c85a3d6 0aa6cca2c 944e94e44 cc4b4ca1b 9f428cfb0 5341a895b 6515ef715 4b01b65f6 … |
| `desktop/native/rust/codevalanche-conversations/src/conversation_http.rs` | 1650 | 1659 | 1659 | 0:  |
| `desktop/native/rust/codevalanche-conversations/src/conversations/mod.rs` | 1043 | 1073 | 1073 | 0:  |
| `desktop/native/rust/codevalanche-missions/src/engine.rs` | 1537 | 1560 | 2844 | 59: dc8d99c79 75aa537b8 859dc44dc 0aa6cca2c 44a409d4b 8229ccf54 4baf25533 c55b52c4a 92185d351 61a282fce f7b06987e 857858324 … |
| `desktop/native/rust/computer-use/codevalanche-computer-use-host/src/lib.rs` | 1000 | 1021 | 1021 | 0:  |
| `desktop/native/rust/computer-use/codevalanche-computer-use-protocol/src/lib.rs` | 1000 | 1014 | 1014 | 0:  |
| `desktop/src-tauri/src/commands/authorities/mod.rs` | 1765 | 1789 | 1796 | 2: 45e4c2210 25f6860ec |
| `desktop/src-tauri/src/native_composition/missions.rs` | 1494 | 1608 | 2316 | 54: 75aa537b8 2812afc71 31e4cf075 859dc44dc 0b881520e 1afe032e5 0aa6cca2c 44a409d4b d06f2dd11 92185d351 61a282fce a0a6a3a63 … |
| `lib/localization/codevalancheStudioHardcodedCopyLocaleKeys.ts` | 1035 | 1036 | 1038 | 1: 690465ca0 |
| `lib/ui/theme-derivation.ts` | 1195 | 1204 | 1204 | 0:  |

## C. Refresh at d2d62406 (15 Nov 2026, 8 files)

The ratchet was red again on the tip d2d62406 (n10-tip-2030): changes integrated after 1e50d6fe grew 8 files past their ceiling. The integrator again decided: no splits before the freeze. Each ceiling below is the size at d2d62406. A file that was not in `FILE_CEILINGS` was under the 1000-line new-file cap; it now has its own entry. Commits: `git log --no-merges 1e50d6fe..d2d62406 -- <file>`.

| File | Old ceiling | At 1e50d6fe | At d2d62406 | Commits | What grew it |
|---|---|---|---|---|---|
| `app/studio/_components/CodevalancheStudioSidebarListsView.tsx` | 921 | 921 | 941 | b4205e540 | Z9 p21, the sidebar + menu closes on New conversation |
| `app/studio/_components/containers/AgentChatContainer.tsx` | 2634 | 2634 | 2635 | 686582d4c | U-2 V5, a Codex MCP form or link on its own card |
| `desktop/bridge/policy.mjs` | 1000 | 1000 | 1030 | 4e4c72a9f 081a5b943 | V5, the phone and the browser answer an MCP form or link |
| `desktop/native/rust/codevalanche-agent-runtime/src/runtime/execution.rs` | 1947 | 1947 | 1958 | 06b1b5ca3 e54a32d18 | Pi V3 confirm reaches the owner; V5 Codex MCP forms and links |
| `desktop/native/rust/codevalanche-agent-runtime/src/store.rs` | 1481 | 1481 | 1498 | 0624a4f87 | H2.4, the old index is let go before the new one is built |
| `desktop/native/rust/codevalanche-workspace-publishing/src/vercel.rs` | 1295 | 1282 | 1336 | db88d7ee3 09eb7908e | W76, the publish log hides the folder in every Windows form |
| `desktop/src-tauri/src/contained_process.rs` | 1000 | 976 | 1020 | 29c1cf5f2 ccb316e1a | W84, a contained child's exit counts once its process has ended |
| `lib/localization/codevalancheStudioLocaleKeys.ts` | 2770 | 2770 | 2788 | 686582d4c | U-2 V5, the Codex MCP form and link card words |
