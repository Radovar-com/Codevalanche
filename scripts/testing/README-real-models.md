# Real-model Projects verification

`observe_real_models.py` is a read-only evidence observer, not a model launcher. The driver is the installed app, operated through Computer Use. Parser tests use synthetic data and are not end-to-end evidence.

1. Before submitting a prompt, run `begin` with the intended profile, workspace, a unique marker and an external report directory.
2. In the app, ask that project's coordinator to execute a read-only terminal command and start exactly two new agents with distinct titles. Each agent must execute a real terminal command, include the marker in its instructions and answer, and finish. Do not change project files for the test.
3. Run `verify` against the bookmark with the two exact titles and expected model/permission. It exits zero only when native journal, effective provider CLI evidence and SQLite provenance agree. A delivered message, UI card, queued agent, approval waiter, missing output or timed-out test cannot pass.

```powershell
python scripts/testing/observe_real_models.py begin --profile "C:\path\to\creator-desktop" --workspace WORKSPACE_ID --marker UNIQUE_MARKER --output "C:\path\to\reports"
python scripts/testing/observe_real_models.py verify --profile "C:\path\to\creator-desktop" --bookmark "C:\path\to\reports\bookmark.json" --output "C:\path\to\reports" --titles "E2E A Manifest" "E2E B Accounts" --model codex:gpt-6-luna --permission :danger-full-access --timeout 300
```

Use a new marker, bookmark and two new agents for each independent test. The observer does not approve requests, mutate the profile, operate processes or make network calls. The report directory must be outside the live profile.

For mixed teams, `--coordinator-model` and `--coordinator-permission` override the shared defaults for the coordinator. `--worker-models MODEL_A MODEL_B` and `--worker-permissions MODE_A MODE_B` correspond to the order of the two `--titles`; usage receipts must match each run's own model, workspace and conversation.

```powershell
python scripts/testing/observe_real_models.py verify --bookmark "C:\path\to\reports\bookmark.json" --output "C:\path\to\reports" --titles "Worker A" "Worker B" --coordinator-model codex:gpt-6.1-terra --coordinator-permission :danger-full-access --worker-models claude:claude-haiku-5-5 codex:gpt-6-luna --worker-permissions bypassPermissions :read-only
```

Codex requires its exact native thread/turn rollout context for effective model and sandbox/approval policy, plus a successful command with output and an answer from the same completed native turn. Claude subscription (`claude:`) requires a preceding root session init for the effective permission, a resolved provider model (an init alias such as `haiku` alone is insufficient), matching root-session Bash tool-use/tool-result output, and a subsequent root success result. Claude's tool result does not expose a numeric process exit code; this observer records tool-success evidence and never invents exit zero. Nested or foreign-session results do not certify the root worker. Local and other providers have `UNSUPPORTED_EVIDENCE` and cannot pass this observer's current evidence gate.

This scenario requires a terminal command in the coordinator and each of two **new** workers. Reusing old agents, or a coordinator that delegates without executing its own command, does not satisfy it. Such a receipt reports the missing check; it does not by itself prove a product failure. Later coordinator synthesis, mounted UI rendering, and provider account internals require separate observations and are not certified by this receipt. Synthetic parser/evaluate tests validate these gates only and are never evidence that real models ran.
