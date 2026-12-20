# Codevalanche kernel invariants

This is the short pre-change reading for code that touches the agent kernel,
external harnesses, durable state, workspace mutation, the mobile bridge or the
release/update path. It describes boundaries that current product decisions and
tests already enforce. It is not a second architecture plan.

## 1. The harness remains the behavioral authority

Codevalanche hosts a harness; it does not emulate one. The harness owns its prompt
semantics, tools, native session, authentication and permission modes. Codevalanche
may display the selected native mode and transmit it unchanged. It must not add
a second approval policy, silently upgrade/downgrade a mode, replace tools,
rewrite prompts, remove or reorder semantic events, or substitute another
harness/account when an exact binding is unavailable.

The single harness registry declares lifecycle, installation, version/update,
compatibility, discovery and dispatch bindings. Secrets stay in the custody
that already owns them. A registry row may name where authentication lives; it
must never contain the credential.

Unknown, absent, incompatible or expired harness states are explicit refusals.
Failing closed by name is preferable to a plausible run on the wrong provider.

## 2. Durable truth is append-only and fail-closed

The signed agent event log is the authority for a durable run. A response or UI
projection is never stronger evidence than the events from which it was built.
If the configured durable log cannot be authenticated, appended or replayed,
the mutation path refuses; it does not continue on an in-memory shadow truth.

The agent journal and orchestration journal remain separate because they answer
different questions. A shared correlation ID joins run, conversation, subagent
tree and provider session for diagnosis; it never merges the journals or
replaces the harness-native session/thread ID.

Replay is deterministic. A projector may improve presentation, but may not
invent an event, infer a successful side effect from silence, or reorder native
events. UI redraw coalescing is allowed only when the complete original event
stream remains available and its semantic order is unchanged.

## 3. Recovery never guesses about side effects

After an unexpected process/app stop, an unfinished run is `interrupted`. If
the harness supports native resume, Codevalanche resumes the exact native session;
it does not reconstruct the transcript into a replacement session.

Confirmed actions remain confirmed and are not executed again. An action whose
result cannot be proven is `needs_verification`, not failed and not queued for
automatic retry. The UI shows the last confirmed action and the uncertain one.
It may offer verify, continue, explicit repeat or stop. Only an explicit repeat
creates another execution request.

Commit, push, pull-request creation and other external effects require the same
rule: uncertainty is visible. Codevalanche checks the provider/workspace result when
possible before offering repeat. Idempotency keys may prevent duplicate
delivery, but they cannot turn an unknown external outcome into success.

## 4. Workspace mutation is bound to evidence

Diff-based mutation remains bound to the exact reviewed artifact hash and path
policy. A changed artifact needs a new decision. Direct-workspace native modes
are permitted only because the selected harness mode grants them; Codevalanche then
records the applicable post-hoc mutation audit without inserting a hidden
pre-execution approval.

Native Full and ordinary direct-workspace writes retain distinct audit
identities. An audit observer must not become a gate if its contract is
fail-open, and a failed final audit must never be reported as a verified clean
mutation. Revert applies only to the exact captured run/workspace identity and
must refuse replay once already applied.

Filesystem containment resolves real paths before writes. A workspace or
sandbox identifier never grants access by string prefix alone. Cleanup targets
are exact, validated and owned by the run that created them.

## 5. Secrets and remote access have one narrow door

Long-lived desktop credentials stay in Electron/native profile custody. Child
processes receive only the bounded environment required for that invocation.
Logs, events, diagnostics, command lines, generated manifests and packaged
artifacts must not contain provider secrets or publishing credentials.

The mobile companion is a client, not another executor. Enrollment starts
mirror-only; run/approve scopes are explicit per device, writes are off by
default, and signed requests are single-use and audited. TLS pairings verify the
per-install SPKI pin. HMAC identity, timestamp/replay checks and scope checks
remain enforced on every write route. A failed pin or signature never
downgrades to an unpinned/unsigned transport.

Codevalanche does not collect external telemetry in the background. Any future
diagnostic upload requires a separate owner decision, a local redacted preview
and explicit user consent.

## 6. Local inference and updates are verified boundaries

The managed local engine is loopback-only and authenticated. Model discovery
comes from the runtime when the runtime can publish it; a checked fallback must
be labeled as fallback and may not masquerade as live availability. A missing
engine/model is a typed refusal, never a silent cloud substitution.

Harness and application updates use the official source declared by the
registry/release policy. Downloaded bytes are bounded and verified before they
can replace executable content. Installed private builds remain manual-update
only unless a separately approved, authenticated distribution design replaces
that policy. Publishing credentials exist only in the publisher process and
never enter the installed application.

## 7. Client runtimes preserve the wire

Studio and Mobile consume the common client runtime. Their transport adapters
own endpoint and authentication differences; the common layer validates run
identity and exposes named operations. It returns run/event arrays in server
order and never filters, sorts, retries or semantically interprets harness
events. Cancel and recovery are one explicit call. Unsupported operations fail
by name.

Presentation can diverge by platform. Product truth cannot: the same run ID,
conversation ID, correlation ID, harness session and native permission must
remain attached as the run crosses Desktop, Mobile and recovery.

## Change checklist

Before changing one of these boundaries, identify the authoritative store or
harness, the exact adapter being replaced, the refusal behavior, and an E2E
proof. After changing it, replay/restart the affected path, verify secret and
workspace containment, and exercise the packaged artifact when packaging is in
scope. If a proposed convenience requires a second truth, silent fallback or
automatic repetition of an uncertain side effect, the design conflicts with
the kernel and needs an explicit owner decision.

