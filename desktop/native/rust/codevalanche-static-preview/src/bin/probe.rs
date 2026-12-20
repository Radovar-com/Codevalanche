//! Opt-in evidence probe. The production library never launches this process.
use codevalanche_static_preview::StaticPreviewServer;
use std::io::{self, BufRead, Write};

fn main() -> io::Result<()> {
    let mut args = std::env::args().skip(1);
    let root = args
        .next()
        .ok_or_else(|| io::Error::other("missing synthetic root"))?;
    let port = args
        .next()
        .unwrap_or_else(|| "0".into())
        .parse::<u16>()
        .map_err(io::Error::other)?;
    let launch_id = args.next().unwrap_or_default();
    let mut server = StaticPreviewServer::start(root, port, launch_id)?;
    println!(
        "[codevalanche-static-preview] ready http://127.0.0.1:{}",
        server.port()
    );
    io::stdout().flush()?;
    let _ = io::stdin().lock().lines().next();
    server.shutdown()
}
