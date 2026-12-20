# ACP protocol client

This crate owns byte framing, JSON-RPC request correlation, and ACP shape
validation. It owns no process launch, filesystem access, model policy, or UI.
`session/update` parameters and full received frames remain JSON values, including
unknown provider extensions. The consumer decides which updates produce text or
tool activity.

```rust
use codevalanche_acp_client::{AcpClient, AcpConfig};
use serde_json::json;

let mut client = AcpClient::with_legacy_ingress(AcpConfig::default());
let frame = client.request("initialize", json!({"protocolVersion": 1}))?;
// Write serde_json::to_vec(&frame), followed by LF, to the owned transport.
let events = client.feed(b"{\"id\":1,\"result\":{\"protocolVersion\":1}}\n")?;
# Ok::<(), codevalanche_acp_client::AcpError>(())
```

`new` / `with_config` require JSON-RPC 2.0 envelopes. The explicit
`with_legacy_ingress` constructor retains the existing DeepSeek client's
property-based reading: diagnostic lines and non-object JSON are ignored,
numeric responses need no `jsonrpc` member, and updates need no `sessionId` or
`sessionUpdate`. Shape validators are public and separate from that legacy
consumption path. Legacy mode does not gate received results on validators.
Inbound lines use the same whitespace code points as JavaScript `.trim()`,
including U+FEFF; U+0085 remains part of the input and is not trimmed.

Each request returns a wire object with a unique safe integer ID. A response
with numeric ID `1.0` correlates with request `1`; a string ID `"1"` cannot.
Permission IDs and offered option IDs remain opaque. Permission requests are
events, so draining the stream continues while the host awaits the person.
`build_permission_response` selects an offered one-time allow or refusal.
`AllowSession` degrades to `AllowOnce`; an `allow_always` option never becomes a
one-time grant even if its ID says `allow_once`. No option is invented.

The host drives deadlines by polling `expire_timeouts(Instant::now())`.
`fail_all` returns one failure per remaining pending request and permanently
closes the client. After any fatal ingress error, the host calls `fail_all` to
settle those requests. `finish` closes EOF and returns pending failures; it
rejects an unterminated non-whitespace line.

Frames are bounded to 16 MiB of UTF-8 bytes by default, before growth of the
incremental line buffer. The standalone validators match the TS validator's
16 MiB UTF-16 string-unit and node budgets. These are distinct bounds. UTF-8
characters split over chunks are preserved; invalid UTF-8 is fatal. The wire
parser keeps serde_json's default bounded nesting depth; wire input beyond that
depth is terminal in both modes with `acp_json_depth_exceeded`. The host calls
`fail_all` to settle pending requests after that error. Ordinary malformed JSON
diagnostics remain ignored in legacy mode. A depth-140 response regression
guards against silently losing a completion and leaving its request waiting;
a separate regression confirms keepalive traffic cannot restart a deadline.
Rust JSON strings cannot represent isolated UTF-16 surrogates. The TS-only
checks for cycles, prototypes, symbols, and accessors have no JSON-wire
equivalent and are not cross-language claims.

`examples/acp_replay.rs` accepts a JSON array of `validate`, `request`, `feed`,
`permission`, and `finish` commands on stdin and prints a JSON array. `feed`
uses an array of byte values so tests can split inside a UTF-8 character.
The differential test invokes the actual TS validators against the retained
17-case corpus and additional synthetic boundaries. That corpus has no captured
provider versions. The generic ACP transport/runtime tests were retired; the
current Gemini provider uses stream-json. This crate's tests do not establish
live Gemini, DeepSeek, or any other provider compatibility.
