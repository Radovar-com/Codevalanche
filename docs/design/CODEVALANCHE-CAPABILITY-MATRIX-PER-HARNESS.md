# Capability matrix per harness

**Frozen record.** This was generated from the Node agent providers and their
composition root. Those went with the Node API routes, and so did the generator;
the matrix below is the last state it produced and is no longer checked.

It answers acceptance criterion A9 — *the capability matrix per harness is
published, and the interface offers only what actually executes.*

Every offer fact below is read at generation time from the module that decides
it: the harness registry, the native permission contract, the composer's own
mode list, the agent tool policy catalogue, the worker usage ledger, the CLI
qualification ids, the Setup Guide's steps, ZCode's mode enum, and each
harness's own executor module. Nothing in the tables is typed by hand, so the
document cannot drift away from the build:
`tests/agents/codevalanche-capability-matrix-per-harness.test.mts` regenerates it and
fails if the committed bytes differ.

There is no generation timestamp, on purpose. A timestamp would make this a
report about a moment; it is a projection of the tree it sits in.

## What the evidence levels mean

| Level | Meaning |
|---|---|
| `executes` | The interface offers it **and** a permanent test in `tests/` proves it. The proof file is named in the cell, and the companion test asserts the file exists. |
| `declared only` | The interface offers it and the code declares it, but no permanent test in this repository is claimed for that cell. |
| `hidden` | The code carries it and the interface deliberately does not offer it — a blocked integration, or development-only bytes. |
| `not offered` | The build declares it is not available on this surface. A truthful refusal, not a gap. |
| `OFFERED WITHOUT EXECUTION` | The interface offers it and nothing executes it. Every occurrence is itemised in §6. |
| `unverified` | The cell cannot be made truthful without changing a product file, which this document may not do. |

A cell may only read `executes` when a file **inside this repository** proves
it. The mandate's evidence directory (`Desktop\SampleApp\_build\mandat-completion-20260916`) is outside the
repository, so a receipt is quoted as corroboration in §5 and never decides a
level.

## How the per-harness gates are read

Computer Use, agent browser control, user MCP/plugins and subagent reporting
are not switched on a harness id anywhere. They are gated by **which
constructor arguments the composition root passes to which executor**
(`app/api/codevalanche-desktop/agent/_externalHarnessRuntime.ts`). An executor module that never names
the identifier can never be handed the capability, so the generator asks each
executor module whether it names it. That is a fact about the shipped source,
and it moves the moment the wiring does.


## 1. The surfaces this matrix covers, and why each is in or out

A *surface* is one route the product can execute. It is not the same as one
harness: Claude Code and Codex each drive a cloud account **and** the local
engine, and those two routes differ in the cells that matter. The split is
read from `bindings` in the harness registry. The last rows come from outside
the registry — every executable CLI the product qualifies that no harness is
bound to, and the local engine itself.

| Surface | Origin | Harness | Integration | Packaged availability | Drivers | Executor module |
| --- | --- | --- | --- | --- | --- | --- |
| `opencode` — OpenCode — cloud account or BYOK key | harness-cloud | `opencode` | `integrated` | `external_install_required` | `opencode` | `lib/desktop/opencodeExternalAgentProvider.ts` |
| `pi` — Pi — cloud account or BYOK key | harness-cloud | `pi` | `integrated` | `external_install_required` | `pi` | `lib/desktop/piExternalAgentProvider.ts` |
| `muse` — Muse Code — cloud account or BYOK key | harness-cloud | `muse` | `integrated` | `external_install_required` | `muse` | `lib/desktop/museExternalAgentProvider.ts` |
| `acp` — ACP — cloud account or BYOK key | harness-cloud | `acp` | `integrated` | `external_install_required` | `acp` | `lib/desktop/acpExternalAgentProvider.ts` |
| `zcode` — ZCode — cloud account or BYOK key | harness-cloud | `zcode` | `integrated` | `external_install_required` | `zai-plan` | `lib/desktop/zcodeCliExternalAgentProvider.ts` |
| `claude-code` — Claude Code — cloud account or BYOK key | harness-cloud | `claude-code` | `integrated` | `external_install_required` | `anthropic-cli`, `anthropic`, `deepseek`, `zai`, `moonshot` | `lib/desktop/claudeCliExternalAgentProvider.ts` |
| `claude-code-local` — Claude Code — Codevalanche local engine | harness-local | `claude-code` | `integrated` | `external_install_required` | `creator-local`, `lmstudio`, `openai-compatible-local` | `lib/desktop/claudeCliExternalAgentProvider.ts` |
| `codex` — Codex — cloud account or BYOK key | harness-cloud | `codex` | `integrated` | `bundled` | `codex`, `openai`, `grok`, `meta` | `lib/desktop/codexCliExternalAgentProvider.ts` |
| `codex-local` — Codex — Codevalanche local engine | harness-local | `codex` | `integrated` | `bundled` | `creator-local`, `lmstudio`, `openai-compatible-local` | `lib/desktop/codexCliExternalAgentProvider.ts` |
| `gemini-cli` — Gemini CLI — cloud account or BYOK key | harness-cloud | `gemini-cli` | `integrated` | `external_install_required` | `gemini` | `lib/desktop/geminiCliExternalAgentProvider.ts` |
| `grok` — Grok — no binding in this build | harness-bare | `grok` | `integration_blocked` | `development_only` | — | — |
| `deepseek-harness-local` — DeepSeek Harness — Codevalanche local engine | harness-local | `deepseek-harness` | `integrated` | `development_only` | `creator-local` | `lib/desktop/deepseekHarnessExternalAgentProvider.ts` |
| `cli:kimi` — Moonshot/Kimi CLI — qualified CLI bound to no harness | unbound-cli | — | — | — | — | — |
| `local-engine` — Codevalanche local engine (codevalanche-engine-control) | engine | — | — | — | `creator-local` | — |

## 2. The matrix

### Selectable at all — `executability`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Offered for `opencode` once the executability authority finds the binary. |
| `pi` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Offered for `pi` once the executability authority finds the binary. |
| `muse` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Offered for `muse` once the executability authority finds the binary. |
| `acp` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Offered for `acp` once the executability authority finds the binary. |
| `zcode` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Offered for `zai-plan` once the executability authority finds the binary. |
| `claude-code` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Offered for `anthropic-cli`, `anthropic`, `deepseek`, `zai`, `moonshot` once the executability authority finds the binary. |
| `claude-code-local` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Offered for `creator-local`, `lmstudio`, `openai-compatible-local` once the executability authority finds the binary. |
| `codex` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Offered for `codex`, `openai`, `grok`, `meta` once the executability authority finds the binary. |
| `codex-local` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Offered for `creator-local`, `lmstudio`, `openai-compatible-local` once the executability authority finds the binary. |
| `gemini-cli` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Offered for `gemini` once the executability authority finds the binary. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | **OFFERED WITHOUT EXECUTION** | — | Qualified, remediated, signed in and updated as a CLI, but named by no row in `CODEVALANCHE_HARNESS_IDS`, so no run can select it. |
| `local-engine` | executes | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | Selected as a model (driver `creator-local`), not as a harness. |

### Permission modes — own catalogue — `permission.catalogue`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | not offered | — | No permission modes of its own: the route answers `providerSupported: false` and the picker shows no control. |
| `pi` | not offered | — | No permission modes of its own: the route answers `providerSupported: false` and the picker shows no control. |
| `muse` | not offered | — | No permission modes of its own: the route answers `providerSupported: false` and the picker shows no control. |
| `acp` | not offered | — | No permission modes of its own: the route answers `providerSupported: false` and the picker shows no control. |
| `zcode` | executes | `tests/codevalanche-desktop-zcode-native-harness.test.mts` | Discovered live; §3 names the ids and the runtime contract. |
| `claude-code` | executes | `desktop/native/rust/codevalanche-cli-discovery/src/lib_tests.rs` | Discovered live; §3 names the ids and the runtime contract. |
| `claude-code-local` | executes | `tests/agents/codevalanche-desktop-local-permission-catalog.test.mts` | Discovered live; §3 names the ids and the runtime contract. |
| `codex` | executes | `tests/chat/codevalanche-studio-permission-mode-precedence.test.mts` | Discovered live; §3 names the ids and the runtime contract. |
| `codex-local` | executes | `tests/agents/codevalanche-desktop-local-permission-catalog.test.mts` | Discovered live; §3 names the ids and the runtime contract. |
| `gemini-cli` | executes | `tests/adapters/codevalanche-gemini-native-permission-modes.test.mts` | Discovered live; §3 names the ids and the runtime contract. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | No harness, so no catalogue is ever requested. |
| `local-engine` | not offered | — | Not a harness: the catalogue follows whichever harness executes the model. |

### Setup Guide permission preset (Ask / Plan / Full) — `permission.onboarding-preset`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `pi` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `muse` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `acp` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `zcode` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `claude-code` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `claude-code-local` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `codex` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `codex-local` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `gemini-cli` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `grok` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `deepseek-harness-local` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `cli:kimi` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |
| `local-engine` | not offered | — | Removed (#99, owner 11 Oct 2026): onboarding asks for no permission level; the composer's picker starts from the harness's own setting (#54). |

### File write / apply_patch — `file-write`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | declared only | — | The harness's own write tool. Its executor does not name `workspaceWriteSafety`, so the shared guard is not bound; the run's diff is still read back. |
| `pi` | declared only | — | The harness's own write tool. Its executor does not name `workspaceWriteSafety`, so the shared guard is not bound; the run's diff is still read back. |
| `muse` | declared only | — | The harness's own write tool. Its executor does not name `workspaceWriteSafety`, so the shared guard is not bound; the run's diff is still read back. |
| `acp` | declared only | — | The harness's own write tool. Its executor does not name `workspaceWriteSafety`, so the shared guard is not bound; the run's diff is still read back. |
| `zcode` | executes | `tests/codevalanche-desktop-zcode-native-harness.test.mts` | The harness's own write tool. Its executor does not name `workspaceWriteSafety`, so the shared guard is not bound; the run's diff is still read back. |
| `claude-code` | executes | `tests/codevalanche-desktop-claude-cli-write-safety.test.mts` | The harness's own write tool, with Codevalanche's shared workspace write-safety guard (`workspaceWriteSafety`) bound to it. |
| `claude-code-local` | executes | `tests/codevalanche-desktop-local-run-write-safety.test.mts` | The harness's own write tool, with Codevalanche's shared workspace write-safety guard (`workspaceWriteSafety`) bound to it. |
| `codex` | executes | `tests/agents/codevalanche-desktop-codex-apply-patch-shim.test.mts` | The harness's own write tool, with Codevalanche's shared workspace write-safety guard (`workspaceWriteSafety`) bound to it. |
| `codex-local` | executes | `tests/local-models/codevalanche-desktop-codex-local-engine-route.test.mts` | The harness's own write tool, with Codevalanche's shared workspace write-safety guard (`workspaceWriteSafety`) bound to it. |
| `gemini-cli` | executes | `tests/codevalanche-desktop-gemini-cli-harness.test.mts` | The harness's own write tool. Its executor does not name `workspaceWriteSafety`, so the shared guard is not bound; the run's diff is still read back. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | No harness. |
| `local-engine` | not offered | — | The engine serves tokens; writes belong to the harness driving it. |

### Terminal execution — `terminal`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | declared only | — | The harness's own tool, under its own permission mode. |
| `pi` | declared only | — | The harness's own tool, under its own permission mode. |
| `muse` | declared only | — | The harness's own tool, under its own permission mode. |
| `acp` | declared only | — | The harness's own tool, under its own permission mode. |
| `zcode` | executes | `tests/codevalanche-desktop-zcode-native-harness.test.mts` | The harness's own tool, under its own permission mode. |
| `claude-code` | executes | `tests/codevalanche-desktop-claude-cli-provider.test.mts` | The harness's own tool, under its own permission mode. |
| `claude-code-local` | executes | `tests/local-models/codevalanche-desktop-claude-local-engine-route.test.mts` | The harness's own tool, under its own permission mode. |
| `codex` | executes | `tests/agents/codevalanche-desktop-codex-cli-execution-boundary.test.mts` | The harness's own tool, under its own permission mode. |
| `codex-local` | executes | `tests/local-models/codevalanche-desktop-codex-local-engine-route.test.mts` | The harness's own tool, under its own permission mode. |
| `gemini-cli` | executes | `tests/codevalanche-desktop-gemini-cli-harness.test.mts` | The harness's own tool, under its own permission mode. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | No harness. |
| `local-engine` | not offered | — | Not a tool host. |

### User MCP servers / plugins — `mcp-plugins`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | not offered | — | Its executor never names `prepareCodevalancheDesktopPluginLaunchArgs`; the Plugins section cannot target it and no user MCP server reaches it. |
| `pi` | not offered | — | Its executor never names `prepareCodevalancheDesktopPluginLaunchArgs`; the Plugins section cannot target it and no user MCP server reaches it. |
| `muse` | not offered | — | Its executor never names `prepareCodevalancheDesktopPluginLaunchArgs`; the Plugins section cannot target it and no user MCP server reaches it. |
| `acp` | not offered | — | Its executor never names `prepareCodevalancheDesktopPluginLaunchArgs`; the Plugins section cannot target it and no user MCP server reaches it. |
| `zcode` | not offered | — | Its executor never names `prepareCodevalancheDesktopPluginLaunchArgs`; the Plugins section cannot target it and no user MCP server reaches it. |
| `claude-code` | not offered | — | Its executor never names `prepareCodevalancheDesktopPluginLaunchArgs`; the Plugins section cannot target it and no user MCP server reaches it. |
| `claude-code-local` | not offered | — | Its executor never names `prepareCodevalancheDesktopPluginLaunchArgs`; the Plugins section cannot target it and no user MCP server reaches it. |
| `codex` | not offered | — | Its executor never names `prepareCodevalancheDesktopPluginLaunchArgs`; the Plugins section cannot target it and no user MCP server reaches it. |
| `codex-local` | not offered | — | Its executor never names `prepareCodevalancheDesktopPluginLaunchArgs`; the Plugins section cannot target it and no user MCP server reaches it. |
| `gemini-cli` | not offered | — | Its executor never names `prepareCodevalancheDesktopPluginLaunchArgs`; the Plugins section cannot target it and no user MCP server reaches it. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | No harness process to write an MCP configuration for. |
| `local-engine` | not offered | — | No harness process to write an MCP configuration for. |

### Computer Use (desktop control) — `computer-use`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | not offered | — | Its executor never names `computerUseHost`, so the capability cannot be passed to it and a call has nothing to reach. |
| `pi` | not offered | — | Its executor never names `computerUseHost`, so the capability cannot be passed to it and a call has nothing to reach. |
| `muse` | not offered | — | Its executor never names `computerUseHost`, so the capability cannot be passed to it and a call has nothing to reach. |
| `acp` | not offered | — | Its executor never names `computerUseHost`, so the capability cannot be passed to it and a call has nothing to reach. |
| `zcode` | not offered | — | Its executor never names `computerUseHost`, so the capability cannot be passed to it and a call has nothing to reach. |
| `claude-code` | executes | `desktop/src-tauri/src/native_composition/agents_tools_computer_tests.rs` | Its executor names `computerUseHost`, so the composition root can hand it the verified host; the permission bridge sets `CODEVALANCHE_COMPUTER_USE_ENABLED`. |
| `claude-code-local` | executes | `desktop/src-tauri/src/native_composition/agents_tools_computer_tests.rs` | Its executor names `computerUseHost`, so the composition root can hand it the verified host; the permission bridge sets `CODEVALANCHE_COMPUTER_USE_ENABLED`. |
| `codex` | executes | `desktop/src-tauri/src/native_composition/agents_tools_computer_tests.rs` | Its executor names `computerUseHost`, so the composition root can hand it the verified host; the permission bridge sets `CODEVALANCHE_COMPUTER_USE_ENABLED`. |
| `codex-local` | executes | `desktop/src-tauri/src/native_composition/agents_tools_computer_tests.rs` | Its executor names `computerUseHost`, so the composition root can hand it the verified host; the permission bridge sets `CODEVALANCHE_COMPUTER_USE_ENABLED`. |
| `gemini-cli` | not offered | — | Its executor never names `computerUseHost`, so the capability cannot be passed to it and a call has nothing to reach. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | Not a harness surface; Computer Use is offered to a harness turn. |
| `local-engine` | not offered | — | Not a harness surface; Computer Use is offered to a harness turn. |

### Agent browser control — `browser-agent`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | not offered | — | Its executor never names `resolveBrowserHost`; no browser tool is registered for its turns. |
| `pi` | not offered | — | Its executor never names `resolveBrowserHost`; no browser tool is registered for its turns. |
| `muse` | not offered | — | Its executor never names `resolveBrowserHost`; no browser tool is registered for its turns. |
| `acp` | not offered | — | Its executor never names `resolveBrowserHost`; no browser tool is registered for its turns. |
| `zcode` | not offered | — | Its executor never names `resolveBrowserHost`; no browser tool is registered for its turns. |
| `claude-code` | executes | `tests/plugins/codevalanche-desktop-browser-mcp-tools.test.mts` | Its executor names `resolveBrowserHost`, so the embedded browser tools are registered for its turns, behind the workspace browser-agent consent policy. |
| `claude-code-local` | executes | `tests/plugins/codevalanche-desktop-browser-mcp-tools.test.mts` | Its executor names `resolveBrowserHost`, so the embedded browser tools are registered for its turns, behind the workspace browser-agent consent policy. |
| `codex` | executes | `tests/plugins/codevalanche-desktop-browser-mcp-tools.test.mts` | Its executor names `resolveBrowserHost`, so the embedded browser tools are registered for its turns, behind the workspace browser-agent consent policy. |
| `codex-local` | executes | `tests/plugins/codevalanche-desktop-browser-mcp-tools.test.mts` | Its executor names `resolveBrowserHost`, so the embedded browser tools are registered for its turns, behind the workspace browser-agent consent policy. |
| `gemini-cli` | not offered | — | Its executor never names `resolveBrowserHost`; no browser tool is registered for its turns. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | Not a harness surface. |
| `local-engine` | not offered | — | Not a harness surface. |

### Steering — a message into a live turn — `steering`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | not offered | — | `followUp.delivery` is `unsupported`: the composer's "Steer when supported" option is not selectable, and the message is queued instead. |
| `pi` | executes | `tests/chat/pi-steer-capability.test.mts` | `followUp.delivery: native_safe_input`: Pi's own RPC `steer` (10 Dec 2026); Pi's `message_end` for the steered user message is the "Read by the agent" record. Words only (no files, no stop-and-redirect). |
| `muse` | not offered | — | `followUp.delivery` is `unsupported`: the composer's "Steer when supported" option is not selectable, and the message is queued instead. |
| `acp` | not offered | — | `followUp.delivery` is `unsupported`: the composer's "Steer when supported" option is not selectable, and the message is queued instead. |
| `zcode` | not offered | — | `followUp.delivery` is `unsupported`: the composer's "Steer when supported" option is not selectable, and the message is queued instead. |
| `claude-code` | executes | `tests/chat/codevalanche-studio-claude-steer-composer.test.mts` | `followUp.delivery: native_safe_input` and a native follow-up input adapter is bound. |
| `claude-code-local` | executes | `tests/chat/codevalanche-studio-claude-steer-composer.test.mts` | `followUp.delivery: native_safe_input` and a native follow-up input adapter is bound. |
| `codex` | executes | `tests/codevalanche-desktop-queued-steer-authority.test.mts` | `followUp.delivery: native_safe_input` and a native follow-up input adapter is bound. |
| `codex-local` | executes | `tests/codevalanche-desktop-queued-steer-authority.test.mts` | `followUp.delivery: native_safe_input` and a native follow-up input adapter is bound. |
| `gemini-cli` | not offered | — | `followUp.delivery` is `unsupported`: Gemini CLI 0.68 takes a mid-run hint (`user_steering`) only in its interactive screen; headless `-p` and `--acp` have none (a second ACP `session/prompt` aborts the turn), so the message is queued instead. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | No turn of its own to steer. |
| `local-engine` | not offered | — | No turn of its own to steer. |

### Safe question resume — `question-resume`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | not offered | — | `followUp.questionResume` is `unsupported`: no countdown is offered, because Codevalanche never answers on the user's behalf. |
| `pi` | not offered | — | `followUp.questionResume` is `unsupported`: no countdown is offered, because Codevalanche never answers on the user's behalf. |
| `muse` | not offered | — | `followUp.questionResume` is `unsupported`: no countdown is offered, because Codevalanche never answers on the user's behalf. |
| `acp` | not offered | — | `followUp.questionResume` is `unsupported`: no countdown is offered, because Codevalanche never answers on the user's behalf. |
| `zcode` | not offered | — | `followUp.questionResume` is `unsupported`: no countdown is offered, because Codevalanche never answers on the user's behalf. |
| `claude-code` | not offered | — | `followUp.questionResume` is `unsupported`: no countdown is offered, because Codevalanche never answers on the user's behalf. |
| `claude-code-local` | not offered | — | `followUp.questionResume` is `unsupported`: no countdown is offered, because Codevalanche never answers on the user's behalf. |
| `codex` | not offered | — | `followUp.questionResume` is `unsupported`: no countdown is offered, because Codevalanche never answers on the user's behalf. |
| `codex-local` | not offered | — | `followUp.questionResume` is `unsupported`: no countdown is offered, because Codevalanche never answers on the user's behalf. |
| `gemini-cli` | not offered | — | `followUp.questionResume` is `unsupported`: no countdown is offered, because Codevalanche never answers on the user's behalf. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | No pending-question state of its own. |
| `local-engine` | not offered | — | No pending-question state of its own. |

### Prompt queue — `queue`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | executes | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | Codevalanche's own queue, above the harness: it claims a prompt and starts a new run. |
| `pi` | executes | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | Codevalanche's own queue, above the harness: it claims a prompt and starts a new run. |
| `muse` | executes | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | Codevalanche's own queue, above the harness: it claims a prompt and starts a new run. |
| `acp` | executes | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | Codevalanche's own queue, above the harness: it claims a prompt and starts a new run. |
| `zcode` | executes | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | Codevalanche's own queue, above the harness: it claims a prompt and starts a new run. |
| `claude-code` | executes | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | Codevalanche's own queue, above the harness: it claims a prompt and starts a new run. |
| `claude-code-local` | executes | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | Codevalanche's own queue, above the harness: it claims a prompt and starts a new run. |
| `codex` | executes | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | Codevalanche's own queue, above the harness: it claims a prompt and starts a new run. |
| `codex-local` | executes | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | Codevalanche's own queue, above the harness: it claims a prompt and starts a new run. |
| `gemini-cli` | executes | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | Codevalanche's own queue, above the harness: it claims a prompt and starts a new run. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | Not a conversation surface. |
| `local-engine` | not offered | — | Not a conversation surface. |

### Stop — `stop`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | `lifecycle.stop: abort_active_run`, `lifecycle.cancel: native`, `lifecycle.resume: native`. |
| `pi` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | `lifecycle.stop: abort_active_run`, `lifecycle.cancel: native`, `lifecycle.resume: native`. |
| `muse` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | `lifecycle.stop: abort_active_run`, `lifecycle.cancel: native`, `lifecycle.resume: native`. |
| `acp` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | `lifecycle.stop: abort_active_run`, `lifecycle.cancel: native`, `lifecycle.resume: native`. |
| `zcode` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | `lifecycle.stop: abort_active_run`, `lifecycle.cancel: abort_active_run`, `lifecycle.resume: native`. |
| `claude-code` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | `lifecycle.stop: abort_active_run`, `lifecycle.cancel: abort_active_run`, `lifecycle.resume: native`. |
| `claude-code-local` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | `lifecycle.stop: abort_active_run`, `lifecycle.cancel: abort_active_run`, `lifecycle.resume: native`. |
| `codex` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | `lifecycle.stop: abort_active_run`, `lifecycle.cancel: abort_active_run`, `lifecycle.resume: native`. |
| `codex-local` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | `lifecycle.stop: abort_active_run`, `lifecycle.cancel: abort_active_run`, `lifecycle.resume: native`. |
| `gemini-cli` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | `lifecycle.stop: abort_active_run`, `lifecycle.cancel: abort_active_run`, `lifecycle.resume: native`. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | No run to stop. |
| `local-engine` | executes | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | The engine host owns its own process termination. |

### Subagents in the transcript — `subagents`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | not offered | — | Its executor never names `subagent`; no child row is produced and none is shown. |
| `pi` | not offered | — | Its executor never names `subagent`; no child row is produced and none is shown. |
| `muse` | not offered | — | Its executor never names `subagent`; no child row is produced and none is shown. |
| `acp` | not offered | — | Its executor never names `subagent`; no child row is produced and none is shown. |
| `zcode` | not offered | — | Its executor never names `subagent`; no child row is produced and none is shown. |
| `claude-code` | executes | `tests/codevalanche-desktop-child-activity-envelope.test.mts` | Its executor names `subagent`; child activity is projected into the transcript as `codevalanche.child_activity.v1`. |
| `claude-code-local` | executes | `tests/codevalanche-desktop-child-activity-envelope.test.mts` | Its executor names `subagent`; child activity is projected into the transcript as `codevalanche.child_activity.v1`. |
| `codex` | executes | `tests/codevalanche-desktop-child-activity-envelope.test.mts` | Its executor names `subagent`; child activity is projected into the transcript as `codevalanche.child_activity.v1`. |
| `codex-local` | executes | `tests/codevalanche-desktop-child-activity-envelope.test.mts` | Its executor names `subagent`; child activity is projected into the transcript as `codevalanche.child_activity.v1`. |
| `gemini-cli` | not offered | — | Its executor never names `subagent`; no child row is produced and none is shown. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | Not a harness surface. |
| `local-engine` | not offered | — | Not a harness surface. |

### Goals — `goals`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | executes | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | Harness-agnostic: a goal is workspace and conversation state, and runs attach to it. |
| `pi` | executes | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | Harness-agnostic: a goal is workspace and conversation state, and runs attach to it. |
| `muse` | executes | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | Harness-agnostic: a goal is workspace and conversation state, and runs attach to it. |
| `acp` | executes | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | Harness-agnostic: a goal is workspace and conversation state, and runs attach to it. |
| `zcode` | executes | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | Harness-agnostic: a goal is workspace and conversation state, and runs attach to it. |
| `claude-code` | executes | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | Harness-agnostic: a goal is workspace and conversation state, and runs attach to it. |
| `claude-code-local` | executes | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | Harness-agnostic: a goal is workspace and conversation state, and runs attach to it. |
| `codex` | executes | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | Harness-agnostic: a goal is workspace and conversation state, and runs attach to it. |
| `codex-local` | executes | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | Harness-agnostic: a goal is workspace and conversation state, and runs attach to it. |
| `gemini-cli` | executes | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | Harness-agnostic: a goal is workspace and conversation state, and runs attach to it. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | Goals are conversation-scoped; this surface hosts no conversation. |
| `local-engine` | not offered | — | Goals are conversation-scoped; this surface hosts no conversation. |

### Streaming output — `streaming`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | declared only | — | `executeStreaming` on the executor, relayed through the run's event journal. |
| `pi` | declared only | — | `executeStreaming` on the executor, relayed through the run's event journal. |
| `muse` | declared only | — | `executeStreaming` on the executor, relayed through the run's event journal. |
| `acp` | declared only | — | `executeStreaming` on the executor, relayed through the run's event journal. |
| `zcode` | executes | `tests/ai-provider-zcode-protocol-client.test.mts` | `executeStreaming` on the executor, relayed through the run's event journal. |
| `claude-code` | executes | `tests/codevalanche-desktop-claude-cli-provider.test.mts` | `executeStreaming` on the executor, relayed through the run's event journal. |
| `claude-code-local` | executes | `tests/local-models/codevalanche-desktop-claude-local-engine-route.test.mts` | `executeStreaming` on the executor, relayed through the run's event journal. |
| `codex` | executes | `tests/codevalanche-desktop-codex-cli-provider.test.mts` | `executeStreaming` on the executor, relayed through the run's event journal. |
| `codex-local` | executes | `tests/local-models/codevalanche-desktop-codex-local-engine-route.test.mts` | `executeStreaming` on the executor, relayed through the run's event journal. |
| `gemini-cli` | executes | `tests/codevalanche-desktop-gemini-cli-harness.test.mts` | `executeStreaming` on the executor, relayed through the run's event journal. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | No harness. |
| `local-engine` | executes | `tests/codevalanche-desktop-local-engine-wire-dialect.test.mts` | The engine streams its own tokens over the loopback facade. |

### Usage ledger — `usage`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | declared only | — | Recorded under the billing mode the provider's kind implies (subscription or metered API). |
| `pi` | declared only | — | Recorded under the billing mode the provider's kind implies (subscription or metered API). |
| `muse` | declared only | — | Recorded under the billing mode the provider's kind implies (subscription or metered API). |
| `acp` | declared only | — | Recorded under the billing mode the provider's kind implies (subscription or metered API). |
| `zcode` | declared only | — | Recorded under the billing mode the provider's kind implies (subscription or metered API). |
| `claude-code` | executes | `tests/codevalanche-desktop-claude-usage-session.test.mts` | Recorded under the billing mode the provider's kind implies (subscription or metered API). |
| `claude-code-local` | executes | `tests/limits/codevalanche-agent-worker-usage-ledger.test.mts` | `isCodevalancheLocalEngineWorkerProviderId("claude-code-local")` is true: the run is attributed to this machine's engine, not to an account. |
| `codex` | executes | `tests/limits/codevalanche-agent-worker-usage-ledger.test.mts` | Recorded under the billing mode the provider's kind implies (subscription or metered API). |
| `codex-local` | executes | `tests/limits/codevalanche-agent-worker-usage-ledger.test.mts` | `isCodevalancheLocalEngineWorkerProviderId("codex-local")` is true: the run is attributed to this machine's engine, not to an account. |
| `gemini-cli` | executes | `tests/codevalanche-desktop-gemini-cli-harness.test.mts` | Recorded under the billing mode the provider's kind implies (subscription or metered API). |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | No harness. |
| `local-engine` | executes | `tests/local-models/codevalanche-desktop-local-ai-store-usage.test.mts` | Recorded as local: no account and no metered API. |

### Mobile companion — `mobile-companion`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | executes | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | Harness-agnostic and fail-closed: `buildCompanionModelChoice` refuses rather than guessing a model. |
| `pi` | executes | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | Harness-agnostic and fail-closed: `buildCompanionModelChoice` refuses rather than guessing a model. |
| `muse` | executes | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | Harness-agnostic and fail-closed: `buildCompanionModelChoice` refuses rather than guessing a model. |
| `acp` | executes | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | Harness-agnostic and fail-closed: `buildCompanionModelChoice` refuses rather than guessing a model. |
| `zcode` | executes | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | Harness-agnostic and fail-closed: `buildCompanionModelChoice` refuses rather than guessing a model. |
| `claude-code` | executes | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | Harness-agnostic and fail-closed: `buildCompanionModelChoice` refuses rather than guessing a model. |
| `claude-code-local` | executes | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | Harness-agnostic and fail-closed: `buildCompanionModelChoice` refuses rather than guessing a model. |
| `codex` | executes | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | Harness-agnostic and fail-closed: `buildCompanionModelChoice` refuses rather than guessing a model. |
| `codex-local` | executes | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | Harness-agnostic and fail-closed: `buildCompanionModelChoice` refuses rather than guessing a model. |
| `gemini-cli` | executes | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | Harness-agnostic and fail-closed: `buildCompanionModelChoice` refuses rather than guessing a model. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | The companion drives conversations, not runtimes. |
| `local-engine` | not offered | — | The companion drives conversations, not runtimes. |

### Runs with no network — `offline`

| Surface | Evidence | Proof in this repository | Why |
| --- | --- | --- | --- |
| `opencode` | not offered | — | A cloud route: the vendor's endpoint is required, so an offline run is refused rather than silently degraded. |
| `pi` | not offered | — | A cloud route: the vendor's endpoint is required, so an offline run is refused rather than silently degraded. |
| `muse` | not offered | — | A cloud route: the vendor's endpoint is required, so an offline run is refused rather than silently degraded. |
| `acp` | not offered | — | A cloud route: the vendor's endpoint is required, so an offline run is refused rather than silently degraded. |
| `zcode` | not offered | — | A cloud route: the vendor's endpoint is required, so an offline run is refused rather than silently degraded. |
| `claude-code` | not offered | — | A cloud route: the vendor's endpoint is required, so an offline run is refused rather than silently degraded. |
| `claude-code-local` | executes | `tests/local-models/codevalanche-desktop-local-ai-offline-installed-state.test.mts` | The harness drives the loopback facade the local engine serves; nothing leaves the machine. |
| `codex` | not offered | — | A cloud route: the vendor's endpoint is required, so an offline run is refused rather than silently degraded. |
| `codex-local` | executes | `tests/local-models/codevalanche-desktop-local-ai-offline-installed-state.test.mts` | The harness drives the loopback facade the local engine serves; nothing leaves the machine. |
| `gemini-cli` | not offered | — | A cloud route: the vendor's endpoint is required, so an offline run is refused rather than silently degraded. |
| `grok` | hidden | — | The harness is `integration_blocked`, so nothing under it is offered. |
| `deepseek-harness-local` | hidden | — | The harness is `development_only`, so nothing under it is offered in an installed build. |
| `cli:kimi` | not offered | — | No harness. |
| `local-engine` | executes | `tests/local-models/codevalanche-desktop-local-ai-offline-installed-state.test.mts` | Model files and the engine are local; no request leaves the machine. |

## 3. Permission modes, and the runtime id each one becomes

`listCodevalancheStudioPermissionModeIds` is the composer's own list
function. It is called here with a catalogue that advertises **everything**
this build carries copy for, so the middle column is the widest list the
interface could ever show for that harness.
`createCodevalancheNativePermissionFromCatalog` then names the exact runtime
field the selection travels in.

| Harness | Listed by the composer | Hidden — parseable, never listed | Runtime contract | Where the ids come from |
| --- | --- | --- | --- | --- |
| `opencode` | — (no catalogue; no permission control is shown) | — | — | No catalogue: the permissions route answers `providerSupported: false`. |
| `pi` | — (no catalogue; no permission control is shown) | — | — | No catalogue: the permissions route answers `providerSupported: false`. |
| `muse` | — (no catalogue; no permission control is shown) | — | — | No catalogue: the permissions route answers `providerSupported: false`. |
| `acp` | — (no catalogue; no permission control is shown) | — | — | No catalogue: the permissions route answers `providerSupported: false`. |
| `zcode` | `plan`, `build`, `edit`, `yolo`, `auto` | — | `zcode` → `native.mode` | `CODEVALANCHE_ZCODE_NATIVE_MODES`, carried unchanged by `session/create` and `setMode`. |
| `claude-code` | `auto`, `manual`, `acceptEdits`, `plan`, `bypassPermissions` | `dontAsk` | `claude-code` → `native.permissionMode` | Parsed from `claude --help` by `codevalanche-cli-discovery`; the order is `CODEVALANCHE_CLAUDE_PERMISSION_MODE_ORDER`. |
| `codex` | `:read-only`, `on-request:read-only`, `:workspace`, `never:workspace-write`, `:danger-full-access`, `never:danger-full-access`, `never:read-only` | — | `codex` → `native.permissions` | Discovered live from the Codex app-server's `permissionProfile/list`. The ids shown are the ones this build carries copy for; the CLI decides the real list. |
| `gemini-cli` | `default`, `auto_edit`, `yolo`, `plan` | — | `gemini-cli` → `native.approvalMode` | Parsed from `gemini --help` (`--approval-mode` choices) by `codevalanche-cli-discovery`; `plan` only when Gemini's own settings enable it. No pick is required: with none, no `--approval-mode` is sent. |
| `grok` | — (no catalogue; no permission control is shown) | — | — | No catalogue: the permissions route answers `providerSupported: false`. |

The picker lists exactly the harness's own modes (owner, 11 Oct 2026). With
nothing picked, a harness with a catalogue runs on its own setting (the
internal `codevalanche:harness-default`, never listed and never sent), and the
picker checks the row of the mode the harness reports it starts in. A harness
with no catalogue of its own gets no permission control at all:
`resolveCodevalancheStudioNativePermissionPickerView` returns `hidden`. A
ZCode mode has no authored copy, so the picker shows the harness's own id as
the row name rather than inventing prose for it.

A local route inherits its harness's catalogue exactly — the catalogue
follows the process that will run the turn, not the model's driver — so
`claude-code-local` and `codex-local` have no separate row above.

## 4. Tool policy categories

**This table is a record of the old TypeScript agent runtime, which has been
removed.** The Rust engine does not read it. In that runtime
`CODEVALANCHE_TOOL_POLICY_DESCRIPTORS` was build-wide, not per harness: it
branched on the permission mode and the environment, never on a harness id.
`availableByDefault` decided whether a category was offered at all
(`environment.available ?? descriptor.availableByDefault`).

**These rows governed Codevalanche's OWN in-house agent tool runtime, not a
native harness.** The `computer-use` row below reads "not implemented in
this build" and that is true of the in-house runtime; the harness-side
Computer Use path in §2 is a different, live subsystem with its own host,
authority and Settings section. No test asserts the two stay consistent —
see §6.

| Category | Boundary | Offered by default | ask / edit / plan / full | Reason when it is not offered |
| --- | --- | --- | --- | --- |
| `fs.write` — Workspace file write | `workspace` | yes | requiresApproval / allowed / blockedByPolicy / allowed | — |
| `terminal.exec` — Terminal command | `run` | yes | requiresApproval / requiresApproval / blockedByPolicy / allowed | — |
| `remote.execute` — Remote or external agent execution | `provider` | yes | requiresApproval / requiresApproval / requiresApproval / allowed | — |
| `browser-preview` — Browser preview start | `workspace` | yes | requiresApproval / requiresApproval / blockedByPolicy / allowed | — |
| `screenshot` — Local screenshot capture | `run` | yes | requiresApproval / allowed / blockedByPolicy / allowed | — |
| `external-diff` — External diff apply | `run` | yes | requiresApproval / requiresApproval / blockedByPolicy / requiresApproval | — |
| `local-model.invoke` — Local model invocation | `provider` | yes | allowed / allowed / allowed / allowed | — |
| `local-ai.manage` — Local AI management | `provider` | yes | requiresApproval / requiresApproval / blockedByPolicy / requiresApproval | — |
| `mcp.search` — MCP tool discovery | `run` | **no** | allowed / allowed / allowed / allowed | No MCP server is enabled. Add and enable a Streamable HTTP server in Codevalanche settings. |
| `mcp.call` — MCP tool call | `run` | **no** | requiresApproval / requiresApproval / blockedByPolicy / requiresApproval | No MCP server is enabled. Add and enable a Streamable HTTP server in Codevalanche settings. |
| `ssh.exec` — SSH execution | `provider` | **no** | requiresApproval / requiresApproval / blockedByPolicy / requiresApproval | SSH execution is not implemented in this build. |
| `computer-use` — Computer use | `global` | **no** | requiresApproval / requiresApproval / blockedByPolicy / requiresApproval | Computer-use control is not implemented in this build. |

## 5. Proof index

Every file named by an `executes` cell, with the mandate receipt that
corroborates it where one exists. The companion test asserts each **proof**
exists. The **receipt** column is quoted from
`Desktop\SampleApp\_build\mandat-completion-20260916` and is never stat'ed, because that directory is
outside this repository.

**Scope matters.** `this surface` means the proof is bound to that exact
route. `harness-agnostic authority` means the capability lives ABOVE the
harness — the prompt queue, Stop, goals, the mobile companion — and the
proof exercises that one authority rather than each harness through it. A
reader must not take the second as evidence that the named harness was
driven.

| Capability | Surface | Proof | Proof scope | Receipt |
| --- | --- | --- | --- | --- |
| `executability` | `opencode` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `executability` | `pi` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `executability` | `muse` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `executability` | `acp` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `executability` | `zcode` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `executability` | `claude-code` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `executability` | `claude-code-local` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `executability` | `codex` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `executability` | `codex-local` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `executability` | `gemini-cli` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `executability` | `local-engine` | `tests/agents/codevalanche-desktop-harness-executability-authority.test.mts` | harness-agnostic authority | — |
| `permission.catalogue` | `zcode` | `tests/codevalanche-desktop-zcode-native-harness.test.mts` | this surface | — |
| `permission.catalogue` | `claude-code` | `desktop/native/rust/codevalanche-cli-discovery/src/lib_tests.rs` | this surface | `startup-permission-send-path-proof.json` |
| `permission.catalogue` | `claude-code-local` | `tests/agents/codevalanche-desktop-local-permission-catalog.test.mts` | this surface | `startup-permission-cache-review.md` |
| `permission.catalogue` | `codex` | `tests/chat/codevalanche-studio-permission-mode-precedence.test.mts` | this surface | `permission-renderer-final-tests.log` |
| `permission.catalogue` | `codex-local` | `tests/agents/codevalanche-desktop-local-permission-catalog.test.mts` | this surface | — |
| `permission.catalogue` | `gemini-cli` | `tests/adapters/codevalanche-gemini-native-permission-modes.test.mts` | this surface | — |
| `file-write` | `zcode` | `tests/codevalanche-desktop-zcode-native-harness.test.mts` | this surface | — |
| `file-write` | `claude-code` | `tests/codevalanche-desktop-claude-cli-write-safety.test.mts` | this surface | — |
| `file-write` | `claude-code-local` | `tests/codevalanche-desktop-local-run-write-safety.test.mts` | this surface | — |
| `file-write` | `codex` | `tests/agents/codevalanche-desktop-codex-apply-patch-shim.test.mts` | this surface | `apply-patch-local-route-probe` |
| `file-write` | `codex-local` | `tests/local-models/codevalanche-desktop-codex-local-engine-route.test.mts` | this surface | `apply-patch-local-route-probe` |
| `file-write` | `gemini-cli` | `tests/codevalanche-desktop-gemini-cli-harness.test.mts` | this surface | `u05-main-gemini-controls.log` |
| `terminal` | `zcode` | `tests/codevalanche-desktop-zcode-native-harness.test.mts` | this surface | — |
| `terminal` | `claude-code` | `tests/codevalanche-desktop-claude-cli-provider.test.mts` | this surface | — |
| `terminal` | `claude-code-local` | `tests/local-models/codevalanche-desktop-claude-local-engine-route.test.mts` | this surface | — |
| `terminal` | `codex` | `tests/agents/codevalanche-desktop-codex-cli-execution-boundary.test.mts` | this surface | — |
| `terminal` | `codex-local` | `tests/local-models/codevalanche-desktop-codex-local-engine-route.test.mts` | this surface | — |
| `terminal` | `gemini-cli` | `tests/codevalanche-desktop-gemini-cli-harness.test.mts` | this surface | — |
| `computer-use` | `claude-code` | `desktop/src-tauri/src/native_composition/agents_tools_computer_tests.rs` | this surface | `computer-use-session-reuse-review.md` |
| `computer-use` | `claude-code-local` | `desktop/src-tauri/src/native_composition/agents_tools_computer_tests.rs` | this surface | — |
| `computer-use` | `codex` | `desktop/src-tauri/src/native_composition/agents_tools_computer_tests.rs` | this surface | — |
| `computer-use` | `codex-local` | `desktop/src-tauri/src/native_composition/agents_tools_computer_tests.rs` | this surface | — |
| `browser-agent` | `claude-code` | `tests/plugins/codevalanche-desktop-browser-mcp-tools.test.mts` | this surface | — |
| `browser-agent` | `claude-code-local` | `tests/plugins/codevalanche-desktop-browser-mcp-tools.test.mts` | this surface | — |
| `browser-agent` | `codex` | `tests/plugins/codevalanche-desktop-browser-mcp-tools.test.mts` | this surface | — |
| `browser-agent` | `codex-local` | `tests/plugins/codevalanche-desktop-browser-mcp-tools.test.mts` | this surface | — |
| `steering` | `claude-code` | `tests/chat/codevalanche-studio-claude-steer-composer.test.mts` | this surface | — |
| `steering` | `claude-code-local` | `tests/chat/codevalanche-studio-claude-steer-composer.test.mts` | this surface | — |
| `steering` | `codex` | `tests/codevalanche-desktop-queued-steer-authority.test.mts` | this surface | `queue-native-beat-tests.log` |
| `steering` | `codex-local` | `tests/codevalanche-desktop-queued-steer-authority.test.mts` | this surface | — |
| `queue` | `opencode` | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | harness-agnostic authority | `canonical-queue-binding.md` |
| `queue` | `pi` | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | harness-agnostic authority | `canonical-queue-binding.md` |
| `queue` | `muse` | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | harness-agnostic authority | `canonical-queue-binding.md` |
| `queue` | `acp` | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | harness-agnostic authority | `canonical-queue-binding.md` |
| `queue` | `zcode` | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | harness-agnostic authority | `canonical-queue-binding.md` |
| `queue` | `claude-code` | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | harness-agnostic authority | `canonical-queue-binding.md` |
| `queue` | `claude-code-local` | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | harness-agnostic authority | `canonical-queue-binding.md` |
| `queue` | `codex` | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | harness-agnostic authority | `canonical-queue-binding.md` |
| `queue` | `codex-local` | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | harness-agnostic authority | `canonical-queue-binding.md` |
| `queue` | `gemini-cli` | `tests/agents/codevalanche-desktop-prompt-queue-execution.test.mts` | harness-agnostic authority | `canonical-queue-binding.md` |
| `stop` | `opencode` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `stop` | `pi` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `stop` | `muse` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `stop` | `acp` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `stop` | `zcode` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `stop` | `claude-code` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `stop` | `claude-code-local` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `stop` | `codex` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `stop` | `codex-local` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `stop` | `gemini-cli` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `stop` | `local-engine` | `tests/agents/codevalanche-desktop-cancel-queue-pause-order.test.mts` | harness-agnostic authority | `u05-stop-entry-regression.log` |
| `subagents` | `claude-code` | `tests/codevalanche-desktop-child-activity-envelope.test.mts` | this surface | — |
| `subagents` | `claude-code-local` | `tests/codevalanche-desktop-child-activity-envelope.test.mts` | this surface | — |
| `subagents` | `codex` | `tests/codevalanche-desktop-child-activity-envelope.test.mts` | this surface | — |
| `subagents` | `codex-local` | `tests/codevalanche-desktop-child-activity-envelope.test.mts` | this surface | — |
| `goals` | `opencode` | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | harness-agnostic authority | `goal-service-final-tests.log` |
| `goals` | `pi` | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | harness-agnostic authority | `goal-service-final-tests.log` |
| `goals` | `muse` | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | harness-agnostic authority | `goal-service-final-tests.log` |
| `goals` | `acp` | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | harness-agnostic authority | `goal-service-final-tests.log` |
| `goals` | `zcode` | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | harness-agnostic authority | `goal-service-final-tests.log` |
| `goals` | `claude-code` | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | harness-agnostic authority | `goal-service-final-tests.log` |
| `goals` | `claude-code-local` | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | harness-agnostic authority | `goal-service-final-tests.log` |
| `goals` | `codex` | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | harness-agnostic authority | `goal-service-final-tests.log` |
| `goals` | `codex-local` | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | harness-agnostic authority | `goal-service-final-tests.log` |
| `goals` | `gemini-cli` | `tests/chat/codevalanche-workspace-conversation-goals.test.mts` | harness-agnostic authority | `goal-service-final-tests.log` |
| `streaming` | `zcode` | `tests/ai-provider-zcode-protocol-client.test.mts` | this surface | — |
| `streaming` | `claude-code` | `tests/codevalanche-desktop-claude-cli-provider.test.mts` | this surface | — |
| `streaming` | `claude-code-local` | `tests/local-models/codevalanche-desktop-claude-local-engine-route.test.mts` | this surface | — |
| `streaming` | `codex` | `tests/codevalanche-desktop-codex-cli-provider.test.mts` | this surface | — |
| `streaming` | `codex-local` | `tests/local-models/codevalanche-desktop-codex-local-engine-route.test.mts` | this surface | — |
| `streaming` | `gemini-cli` | `tests/codevalanche-desktop-gemini-cli-harness.test.mts` | this surface | — |
| `streaming` | `local-engine` | `tests/codevalanche-desktop-local-engine-wire-dialect.test.mts` | this surface | — |
| `usage` | `claude-code` | `tests/codevalanche-desktop-claude-usage-session.test.mts` | this surface | `usage-store.md` |
| `usage` | `claude-code-local` | `tests/limits/codevalanche-agent-worker-usage-ledger.test.mts` | this surface | `usage-store-green.log` |
| `usage` | `codex` | `tests/limits/codevalanche-agent-worker-usage-ledger.test.mts` | this surface | — |
| `usage` | `codex-local` | `tests/limits/codevalanche-agent-worker-usage-ledger.test.mts` | this surface | — |
| `usage` | `gemini-cli` | `tests/codevalanche-desktop-gemini-cli-harness.test.mts` | this surface | — |
| `usage` | `local-engine` | `tests/local-models/codevalanche-desktop-local-ai-store-usage.test.mts` | this surface | — |
| `mobile-companion` | `opencode` | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | harness-agnostic authority | `mobile-bridge-tests.log` |
| `mobile-companion` | `pi` | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | harness-agnostic authority | `mobile-bridge-tests.log` |
| `mobile-companion` | `muse` | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | harness-agnostic authority | `mobile-bridge-tests.log` |
| `mobile-companion` | `acp` | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | harness-agnostic authority | `mobile-bridge-tests.log` |
| `mobile-companion` | `zcode` | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | harness-agnostic authority | `mobile-bridge-tests.log` |
| `mobile-companion` | `claude-code` | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | harness-agnostic authority | `mobile-bridge-tests.log` |
| `mobile-companion` | `claude-code-local` | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | harness-agnostic authority | `mobile-bridge-tests.log` |
| `mobile-companion` | `codex` | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | harness-agnostic authority | `mobile-bridge-tests.log` |
| `mobile-companion` | `codex-local` | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | harness-agnostic authority | `mobile-bridge-tests.log` |
| `mobile-companion` | `gemini-cli` | `tests/adapters/codevalanche-companion-bridge-model-choice-fail-closed.test.mts` | harness-agnostic authority | `mobile-bridge-tests.log` |
| `offline` | `claude-code-local` | `tests/local-models/codevalanche-desktop-local-ai-offline-installed-state.test.mts` | this surface | — |
| `offline` | `codex-local` | `tests/local-models/codevalanche-desktop-local-ai-offline-installed-state.test.mts` | this surface | — |
| `offline` | `local-engine` | `tests/local-models/codevalanche-desktop-local-ai-offline-installed-state.test.mts` | this surface | — |

## 6. Offered without execution

| Capability | Surface | What the interface offers, and what executes it |
| --- | --- | --- |
| `executability` | `cli:kimi` | Qualified, remediated, signed in and updated as a CLI, but named by no row in `CODEVALANCHE_HARNESS_IDS`, so no run can select it. |

One more split is recorded here rather than as a cell, because it is not an
offer a user can take: `computer-use` appears in TWO catalogues with
opposite answers — `availableByDefault: false` in the in-house tool policy
catalogue (§4) and a live, Settings-visible harness path for Claude Code and
Codex (§2). Both statements are true of their own subsystem, and no test
asserts they stay consistent with each other.

## 7. Counts per surface

| Surface | executes | declared only | hidden | not offered | OFFERED WITHOUT EXECUTION | unverified |
| --- | --- | --- | --- | --- | --- | --- |
| `opencode` | 5 | 4 | 0 | 9 | 0 | 0 |
| `pi` | 5 | 4 | 0 | 9 | 0 | 0 |
| `muse` | 5 | 4 | 0 | 9 | 0 | 0 |
| `acp` | 5 | 4 | 0 | 9 | 0 | 0 |
| `zcode` | 9 | 1 | 0 | 8 | 0 | 0 |
| `claude-code` | 14 | 0 | 0 | 4 | 0 | 0 |
| `claude-code-local` | 15 | 0 | 0 | 3 | 0 | 0 |
| `codex` | 14 | 0 | 0 | 4 | 0 | 0 |
| `codex-local` | 15 | 0 | 0 | 3 | 0 | 0 |
| `gemini-cli` | 10 | 0 | 0 | 8 | 0 | 0 |
| `grok` | 0 | 0 | 17 | 1 | 0 | 0 |
| `deepseek-harness-local` | 0 | 0 | 17 | 1 | 0 | 0 |
| `cli:kimi` | 0 | 0 | 0 | 17 | 1 | 0 |
| `local-engine` | 5 | 0 | 0 | 13 | 0 | 0 |
