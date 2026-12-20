//! The Rust phone bridge behind host.mjs's pipe protocol, for the scripted
//! phone probe (`node scripts/phone-bridge-e2e-probe.mjs --no-relay
//! --host-cmd <this exe>`). The engine is whatever HTTP engine the `start`
//! frame's `target` names (the probe's fake engine), reached over loopback
//! with the launch token, as host.mjs did without a native proxy capability.
//!
//! Like host.mjs, the host provisions (or reads) this desktop's relay room on
//! the public companion relay. An owner file already beside the registry wins:
//! the probe writes `{"enabled":false}` for `--no-relay`, or its own fresh room.
//!
//! stdout carries frames only; the operator log goes to stderr.
use std::sync::Arc;

use codevalanche_phone_bridge::compose::host_line::serve_lines;
use codevalanche_phone_bridge::compose::{LoopbackHttpEngineFactory, PhoneBridgeComponents, PhoneBridgeOptions};
use codevalanche_phone_bridge::listener::{BlockingBridgeRuntime, SystemInterfaces};
use codevalanche_phone_bridge::relay::owner::COMPANION_RELAY_PUBLIC_ORIGIN;

fn main() {
    let mut options = PhoneBridgeOptions::new(Arc::new(LoopbackHttpEngineFactory));
    options.log = Arc::new(|message, detail| eprintln!("{message} {detail}"));
    options.relay_origin = Some(COMPANION_RELAY_PUBLIC_ORIGIN.to_owned());
    let components = Arc::new(PhoneBridgeComponents::new(options));
    let Ok(runtime) = BlockingBridgeRuntime::new(components, Arc::new(SystemInterfaces)) else {
        eprintln!("host_unavailable");
        std::process::exit(1);
    };
    serve_lines(runtime, std::io::stdin().lock(), std::io::stdout());
}
