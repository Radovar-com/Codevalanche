# Native workspace web owner

The combined table exports the ten GitHub, preview, visual-proof, Pages and
Vercel paths with their incumbent actions. `WebServices::dispatch` is the
in-process entry point: known paths always return a native response (including
admission failures); `None` belongs to another domain and never requests a replay
of an attempted write in Node.

Ingress supplies a trusted `Context` and required `NativeWebHost`. Admission is
live and precedes domain filesystem/process work. Request JSON cannot replace
tenant, actor, root grants or operator environment. The host also supplies
native model invocation (FN2/3), browser lease/human-control ownership (FN5),
approved executable/runtime providers, and compatible secret custody (FN2).
There is no permissive app-auth implementation or Node bridge here.

## Integration

1. Register `routes()` in the ingress table and route admitted requests through
   `WebServices::dispatch`. Keep the same service instances for in-memory
   preview, busy-state, publish-plan and watch ownership.
2. Route Projects requests through `dispatch_projects`, wrapping the retained
   FN1 adapter. Its shared per-profile/tenant/workspace mutation window also
   covers FN6 PR creation and Pages writes. Do not place read/status, preview
   control or watch Stop inside that transaction window.
3. Bind FN1 preview-session and lifecycle hooks to `session_manifest` and the
   trusted preview disposal methods. Bind FN6's commit suggestion and current PR
   helpers where the FN1 native host delegates those operations. Generic
   fetch/pull/push/commit-and-push remain the FN1 transport owner.
4. Start `runtime::NativeWebRuntime` only after live background admission and
   owner ports are ready. Hold it for the native owner's lifetime, call
   `refresh_authority` on account/GitHub authority changes and `shutdown` before
   returning to Node or removing the profile. Kept watches survive suspension.
5. Only the ready runtime's `sidecar_environment()` advertises
   `CODEVALANCHE_DESKTOP_NATIVE_WORKSPACE_WEB_READY=1`. Instrumentation then skips
   the duplicate Node watch timer. Without this exact readiness marker the
   retained Node bootstrap is unchanged; `CODEVALANCHE_DESKTOP_API_BACKEND=node`
   always wins as the temporary rollback selection.

Do not set that readiness environment in an application that has not bound the
native owner. No changes to the Tauri proxy or session verifier are part of this
crate. The installed application's direct ingress hook and zero-Node census
await the separate ingress implementation.

`HumanNodeProvider` probes only supplied candidates/PATH, returning an absolute
path/version or a translated reason. The verified managed runtime is a typed
`ManagedNodeProvider` port for FN8. Source JavaScript is executed by the supplied
Node only for approved third-party dev/build/CLI programs; no native backend
operation calls a Node backend.

Vercel's one-field encryptedBase64 envelope treats cipher bytes as opaque. Old
credentials require the existing native compatible protector. The optional
scoped DPAPI helper is an explicit clean-profile choice and is never selected
automatically; it is not evidence of legacy OSCrypt compatibility.

## Verification

New harnesses, native fixtures and Rust integration targets are in `tests/git`.
Set `CARGO_TARGET_DIR` to an external approved directory and keep TEMP/TMP/TMPDIR
and FN6_TEST_ROOT under the worktree's ignored `.fn6-tools/tmp`. The native
process fixture must be built before the core process tests; actual preview
proofs also require FN6_PREVIEW_NODE and FN6_PREVIEW_VITE_FIXTURE. No harness
copies an authentication profile. The opt-in live PR proof is test=false and
requires explicit isolated human login; ordinary CI uses recordings only.
