//! Real OOP diagnostics and network-idle parity; popup is a separate Page.
use crate::{Browser, Cancellation, LaunchOptions};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    net::TcpListener,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[test]
fn oop_child_diagnostics_and_network_idle_match_source_and_exclude_popup_subtrees() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../scratchpad/fn5/frames/diagnostics-source");
    let baseline: Value = serde_json::from_str(include_str!(
        "../fn5-browser-native/oop-diagnostics-baseline.json"
    ))
    .unwrap();
    assert_eq!(baseline["captured"], true);
    let main = fs::read(root.join("main.html")).unwrap();
    let popup = fs::read(root.join("popup.html")).unwrap();
    let leaf = fs::read(root.join("leaf-main.html")).unwrap();
    let popup_leaf = fs::read(root.join("leaf-popup.html")).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let stopped = Arc::new(AtomicBool::new(false));
    let stop = stopped.clone();
    let popup_failures = Arc::new(Mutex::new(0usize));
    let count = popup_failures.clone();
    let delay = baseline["slowDelayMs"].as_u64().unwrap();
    let server = thread::spawn(move || {
        let mut requests = vec![];
        while !stop.load(Ordering::Acquire) {
            if let Ok((mut socket, _)) = listener.accept() {
                socket.set_nonblocking(false).unwrap();
                let main = main.clone();
                let popup = popup.clone();
                let leaf = leaf.clone();
                let popup_leaf = popup_leaf.clone();
                let count = count.clone();
                requests.push(thread::spawn(move||{socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();let mut data=vec![];let mut buffer=[0;2048];while !data.windows(4).any(|part|part==b"\r\n\r\n"){match socket.read(&mut buffer){Ok(0)|Err(_)=>return,Ok(n)=>data.extend_from_slice(&buffer[..n])}if data.len()>16384{return}}let request=String::from_utf8_lossy(&data);let path=request.split_whitespace().nth(1).unwrap_or("/");if path.starts_with("/failed"){if path.contains("kind=popup"){*count.lock().unwrap()+=1;}return}let body=if path.starts_with("/slow"){thread::sleep(Duration::from_millis(delay));b"slow".to_vec()}else if path=="/popup"{popup}else if path.starts_with("/leaf?kind=popup"){popup_leaf}else if path.starts_with("/leaf?"){leaf}else{main};let _=write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len());let _=socket.write_all(&body);}));
            } else {
                thread::sleep(Duration::from_millis(2));
            }
        }
        for request in requests {
            request.join().unwrap();
        }
    });
    let result = (|| -> Result<(), Box<dyn std::error::Error>> {
        let profile = root.join(format!(
            "native-profile-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
        ));
        let mut browser = Browser::launch(LaunchOptions {
            executable: std::env::var_os("FN5_FRAME_CHROMIUM")
                .expect("full pinned Chromium required for OOP")
                .into(),
            profile_dir: profile,
            headless: true,
            width: 800,
            height: 600,
            allowed_origin: Some(origin.clone()),
            download_dir: None,
        })?;
        let cancel = Cancellation::default();
        let started = Instant::now();
        browser
            .navigate(&origin, &cancel)
            .inspect_err(|error| eprintln!("OOP stage navigate: {error}"))?;
        browser.wait_network_idle(&cancel).inspect_err(|error| {
            eprintln!("OOP stage idle: {error}; pending {:?}", browser.cdp.network)
        })?;
        let elapsed = started.elapsed();
        let (console, network) = browser.diagnostics();
        let network = network
            .iter()
            .map(|line| line.replace(&origin, "<origin>"))
            .collect::<Vec<_>>();
        eprintln!(
            "Native OOP console={console:?}, failures={network:?}, idle={elapsed:?}, targets={}",
            browser.cdp.frame_sessions.len()
        );
        assert!(
            !browser.cdp.frame_sessions.is_empty(),
            "actual OOP targets required"
        );
        assert_eq!(json!(console), baseline["main"]["console"]);
        assert_eq!(json!(network), baseline["main"]["network"]);
        assert!(
            elapsed >= Duration::from_millis(baseline["minimumIdleMs"].as_u64().unwrap()),
            "network idle ignored the OOP slow request"
        );
        browser.set_command_policy(
            &json!({"mode":"allow_same_origin","decidedBy":"fixture"}),
            None,
        );
        browser.click("#open", &cancel)?;
        browser.pump_events(Duration::from_millis(delay + 700), &cancel)?;
        assert!(
            *popup_failures.lock().unwrap() > 0,
            "popup child must really emit its failing request"
        );
        let (console, network) = browser.diagnostics();
        let network = network
            .iter()
            .map(|line| line.replace(&origin, "<origin>"))
            .collect::<Vec<_>>();
        assert_eq!(
            json!({"console":console,"network":network}),
            baseline["afterPopup"],
            "separate popup frame leaked into the main Page diagnostics"
        );
        browser.close()?;
        Ok(())
    })();
    stopped.store(true, Ordering::Release);
    server.join().unwrap();
    result.unwrap();
}
