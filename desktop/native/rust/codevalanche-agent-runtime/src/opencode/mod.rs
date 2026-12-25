//! L5i item 2: OpenCode runs on the person's own install. Ported from
//! `opencodeExternalAgentProvider.ts`, `codevalancheOpenCodeHttpClient.ts` and
//! `lib/ai/providers/sseStream.ts`. OpenCode is a loopback HTTP server the
//! desktop starts on the person's own install; the client talks to it over
//! HTTP/1.1 and one server-sent-event feed.
pub mod admission;
pub mod client;
pub mod endpoint;
pub mod http;
pub mod program;
pub mod sse;
pub mod usage;
