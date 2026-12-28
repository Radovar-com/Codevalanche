//! L5g item 2: Pi runs on the person's own install. Ported from
//! `piExternalAgentProvider.ts`, `codevalanchePiRpcClient.ts` and
//! `codevalancheDedicatedAgentProfile.ts`. Pi is a Node program the person
//! installed; the desktop starts it as the stored launch says, never with a
//! runtime of its own.
pub mod admission;
pub mod bridge;
pub mod client;
pub mod program;
pub(crate) mod reactions;
