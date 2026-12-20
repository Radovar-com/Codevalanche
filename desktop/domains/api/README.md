# Native desktop domain API

This library supplies direct Rust dispatch. The shell performs its current
launch capability, origin, session, resource authorization and audit before
calling `Router::dispatch`. `Context` is admitted native input, never renderer
JSON. `required_access` describes the existing route permission, including the
launch-only Computer Use Stop exception and native-private update census.

`ROUTES` contains the 33 required route forms. Twenty-three have native domain
bindings; authentication is explicitly deferred, and accounts administration
belongs to the public service. An unbound native owner returns `Unbound`, not a
permission to replay a mutation against another backend. Routes owned by other
subsystems return `None`.

Construct one updates service and one Computer Use runtime for the profile.
Share that runtime with `bind_computer_use`, `SharedSettingsProjection`, the
agent owner, and the PiP reader. Retain the subscription returned by
`connect_updates_to_computer_use`; it applies verified live disable decisions.
Use `UpdateFeatureSignals` and `NativeCleanupSignals` with that same updates
service. Supply actual native activity counters and Studio-ready observation.

Register native collaborators through `bind_settings`, `bind_automations`,
`bind_updates`, `bind_feature_flags`, `bind_terminal_command`, `bind_accounts`,
`bind_adoption`, `bind_local_servers`, `bind_sandbox`, and `bind_diagnostics`.
`bind_terminal` takes the shell's existing native terminal handler directly;
it rewrites the alias in memory and preserves that handler's session epoch and
closed downstream allowlist. It does not open another HTTP connection.

The native project registry, provider evidence, agent execution, conversation
effects and Codex metadata adapter remain the authorities for their own data.
No default collaborator fabricates their success. Keep the same native
runtime-evidence Arc across diagnostic requests; the bounded probe mechanism
uses its producer identity. Fresh per-request diagnostic-source wrappers are
supported. Settings warm callbacks enqueue observation work and return promptly.

Write `reply.encoded_body()` to HTTP. Its serialized JSON is authoritative and
preserves escaped UTF-16 units. `reply.body` is only an inspection projection
when scalar JSON can represent the result. Settings and diagnostics raw entry
points must not be reparsed through `serde_json::Value` at the transport edge.

The shell adapter owns HTTP transport behavior, generated HEAD/OPTIONS handling,
stream lifetime and current admission. Authentication and the existing proxy
are deliberately not implemented by this crate. Activate a domain exclusively
for a host lifetime; native and retained ledger writers must not run together.

The installed ingress, native collaborator assembly, installer rehearsal and
request ownership measurement require the separate integration qualification.
