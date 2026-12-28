use crate::{ipc, wire, ORIGIN};
use std::{ffi::OsStr, io};

fn is_native(origin: &OsStr) -> bool {
    origin == ORIGIN
}

/// The installed shell doubles as the host. A malformed native invocation must
/// never fall back to launching a desktop window.
pub fn try_host() -> Option<i32> {
    let origin = std::env::args_os().nth(1)?;
    if !origin.to_string_lossy().starts_with("chrome-extension://") {
        return None;
    }
    if !is_native(&origin) {
        return Some(1);
    }
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .and_then(|rt| rt.block_on(relay()));
    Some(if result.is_ok() { 0 } else { 1 })
}

async fn relay() -> io::Result<()> {
    let stream = match ipc::connect().await {
        Ok(stream) => stream,
        Err(_) => {
            return wire::write_native(
                io::stdout(),
                br#"{"v":1,"type":"hello","ok":false,"error":"broker_unavailable"}"#,
            )
        }
    };
    let (mut reader, mut writer) = tokio::io::split(stream);
    // Rust stdio on redirected Windows handles uses raw ReadFile / WriteFile
    // bytes, not CRT streams: no text-mode or LF/CRLF translation. Keep blocking
    // stdin on a detached thread so broker shutdown can still close the port.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(2);
    std::thread::Builder::new()
        .name("browser-native-input".into())
        .spawn(move || {
            let mut input = io::stdin().lock();
            while let Ok(bytes) = wire::read_native(&mut input) {
                if tx.blocking_send(bytes).is_err() {
                    break;
                }
            }
        })?;
    let from_browser = async {
        while let Some(bytes) = rx.recv().await {
            wire::forward_to_broker(&mut writer, &bytes).await?;
        }
        Ok(())
    };
    let to_browser = async {
        let mut output = io::stdout().lock();
        loop {
            let frame = wire::receive_from_broker(&mut reader).await?;
            wire::write_native(&mut output, &frame)?;
        }
    };
    tokio::select! {r=from_browser=>r,r=to_browser=>r}
}

#[test]
fn exact_origin_only() {
    assert!(is_native(OsStr::new(ORIGIN)));
    for other in [
        "chrome-extension://*/",
        ORIGIN.trim_end_matches('/'),
        &format!("{ORIGIN}more"),
    ] {
        assert!(!is_native(OsStr::new(other)));
    }
}
