//! Several PCs, part 2: this PC as a CLIENT of another Codevalanche PC,
//! over the home network.
//!
//! - [`key`]: the pasted pairing key and the 4-digit match number
//! - [`pin`]: TLS that trusts only the pinned SubjectPublicKeyInfo
//! - [`transport`]: one pinned exchange, home-first endpoint pick (1.5 s each)
//! - [`store`]: `remote-pcs/pcs.json` and the secrets sealed by app custody
//! - [`liveness`]: Connected / Reconnecting / Offline / Waiting for approval
//! - [`relay`]: the phone role of the companion relay (internet fallback)
//! - [`client`]: pair, wait for Allow, read the catalog (memory only)
//! - [`commands`]: Send, Stop, approval and question answers with a command id
//! - [`live`]: a running answer from run events; the catalog with text deltas
//!
//! The protocol pieces (envelope rules, request signing, backoff) are the
//! phone bridge's own, called from `codevalanche-phone-bridge`.
pub mod client;
pub mod commands;
pub mod key;
pub mod live;
pub mod liveness;
pub mod pin;
pub mod placement;
pub mod relay;
pub mod store;
pub mod transport;

pub use client::{PcConnectFailure, PcView, PcReadFailure, RemoteCatalog, RemotePcs};
pub use commands::{new_command_id, PcApprovalVerdict, CommandKind, PendingCommand, NewPcRun, PcWriteFailure, WriteReply};
pub use live::{RunEnd, RunFollow};
pub use liveness::{PcPresence, PcRoute};
pub use placement::{PlacementChoice, Need, PlacementCause, PassedOver, PlacementTarget};
