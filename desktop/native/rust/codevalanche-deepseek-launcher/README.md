# DeepSeek hosted ACP launcher

Hosts the unchanged caller-qualified JavaScript harness with an explicit Node
executable. It does not install Node, acquire models or read application profiles.
`LaunchInput` requires explicit workspace, sessions, helper and harness paths.
Qualification and executable-closure verification remain caller responsibilities.

`LaunchPlan::build` validates supplied paths, local model tag and additional
directories, then composes the TS-compatible environment. Private credential
custody is an input; no credential file is read. `HostedHarness` uses the unchanged
FN-3a Git dependency for contained stdio, redaction and confirmed tree closure.

Call `request` and keep calling `poll`. Permission events contain unchanged IDs
and params plus projected questions. Leave them pending while draining stdout,
then call `decide`. Unknown decisions are refused. Duplicate pending IDs or fatal
ingress revoke approvals and close ownership. `cancel` ends pending work; `close`
confirms closure and drains diagnostics. A failed closure cannot become success.
Use shared `AnsweredAtStop` to preserve a completed answer through cleanup.

`DeepseekProtocol` permits process-free replay. Its legacy permission builder
preserves TS option matching; generic ACP uses its separate strict typed builder.
Non-JSON diagnostic lines are ignored; parser depth overflow and invalid UTF-8
are fatal. Lone UTF-16 surrogates are not representable as Rust strings.

Examples are disposable probes. See `tests/adapters/fn3b-README.md`.
