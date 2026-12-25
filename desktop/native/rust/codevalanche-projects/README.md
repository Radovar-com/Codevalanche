# Native Projects

`codevalanche-projects` is an in-process library. It owns Projects persistence and
the HTTP-shaped adapters in `http::ROUTES`; it does not introduce a transport or
call Node. The retained Node implementation is the temporary rollback owner until
the authenticated native ingress registers these adapters.

## Native integration

Create a fresh `ProjectsContext` from trusted host state: storage/profile/home
directories, active tenant and owner, and the request's timestamp. Request JSON
cannot override this context. Implement `http::NativeProjectsHost` using the live
native session, root authorization, Settings, Automations, Agent and preview
owners. Call `http::dispatch` only after the common ingress security gate.

Admission must preserve the existing permission and rate-limit policies. The
request includes Fetch-normalized headers and decoded JSON so the host can
enforce Content-Type-dependent conversation erasure checks. The ingress adapter
admits once before mutation or a pending body-validation response; dispatch
reuses its trusted facts. The route definition exposes each method's action;
the host must resolve that action from the full matched route, since POST has
different actions across this route group. Project creation retains the existing
upload-heavy lane. Collection responses apply root grants
per returned project. Deletion authorizes the retained registry resource even if
its code directory or live manifest has disappeared, then uses the required
native lifecycle reservation before staging app-owned metadata.

The response's `encoded_body` is the JSON encoder boundary. It preserves Node
numeric/key spelling and returns no payload for HEAD, OPTIONS and other empty
responses. Keep the returned status and headers. Unknown routes return `None`;
they do not acquire a Projects owner. Implicit HEAD/OPTIONS behavior matches the
retained Next route contract.

## Domain services

Registry, filesystem, Studio, local Git, snapshots/checkpoints, compare and
search/replace are public modules. `registry::handle_with_runtime_services` uses
typed Settings, Automation and project-lifecycle services. A lifecycle reservation
must atomically prove no canonical run occupancy, block new admission, quiesce
retained preview/CLI/watch resources, and remain current until its guard drops.
Compatibility helpers refuse populated runtime state without its owning service.

Recovery keeps its two-generation snapshot/checksum and resume ledger; the native
run owner supplies replay, liveness, cancellation and inventory receipts. A
worker-only stop cannot report descendant coverage. Notification sources supply
canonical read projections in-process. Checkpoint runtime evidence and external
GitHub/AI operations retain their respective native owners.

## Verification

With Rust 1.100.1 and an explicitly set `CARGO_TARGET_DIR`, run
`cargo +1.100.1 test --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-projects`.
Native tests exercise Windows paths, junctions, process identities, Credential
Manager, durable writes and frozen fixtures. The acceptance matrix and integration prerequisites are recorded
in [the audit](../../../../audit/FN-1.md).

## Live authority

The host must supply `WorkspaceAuthorization`. The actor in `owner_id` is kept
separate from the resource's persisted `ownerId`; an authorized administrator must
not impersonate that owner. Contexts without a live authority are compatibility
contexts for an unbound owner's own workspace, not a production role provider.

Native Agents call `files::mutate_with_authority` with their real canonical
authority provider and a scoped RAII reservation. Admission, exact materialized
preimages/risk checks, current authority and the serialized state transition stay
with that owner. The reservation is held through the durable receipt; a failed
transition retains evidence of landed writes. A request body cannot deserialize
the authority object or turn a bare mutation into an authorized one.
