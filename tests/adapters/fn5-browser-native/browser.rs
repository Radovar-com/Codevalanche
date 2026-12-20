use codevalanche_browser_cdp::{Browser, Cancellation, LaunchOptions};
use serde_json::json;
use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

fn fixture_server() -> (String, Arc<AtomicBool>, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let done = Arc::new(AtomicBool::new(false));
    let stop = done.clone();
    let handle = thread::spawn(move || {
        while !stop.load(Ordering::Acquire) {
            if let Ok((mut socket, _)) = listener.accept() {
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(1)))
                    .unwrap();
                let mut request = [0; 8192];
                let n = socket.read(&mut request).unwrap_or(0);
                let request = String::from_utf8_lossy(&request[..n]);
                if request.starts_with("GET /hang ") {
                    continue;
                }
                let (headers, body) = if request.starts_with("GET /download ") {
                    ("Content-Type: text/plain\r\nContent-Disposition: attachment; filename=fixture.txt\r\n","FN-5 download\n")
                } else {
                    (
                        "Content-Type: text/html; charset=utf-8\r\n",
                        include_str!("../fn5-browser-fixture.html"),
                    )
                };
                let reply=format!("HTTP/1.1 200 OK\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
                let _ = socket.write_all(reply.as_bytes());
            } else {
                thread::sleep(Duration::from_millis(5));
            }
        }
    });
    (origin, done, handle)
}

#[test]
fn native_browser_preserves_real_actions_and_png_pixels_without_node() {
    let executable = std::env::var_os("FN5_CHROMIUM")
        .expect("set FN5_CHROMIUM to the existing Chromium executable");
    let profile = tempfile::tempdir().unwrap();
    let (origin, stop, server) = fixture_server();
    let result = (|| -> Result<(), Box<dyn std::error::Error>> {
        let mut browser = Browser::launch(LaunchOptions {
            executable: executable.into(),
            profile_dir: profile.path().join("profile"),
            headless: true,
            width: 480,
            height: 360,
            allowed_origin: Some(origin.clone()),
            download_dir: Some(profile.path().join("downloads")),
        })?;
        let cancel = Cancellation::default();
        browser.navigate(&origin, &cancel)?;
        assert_eq!(
            browser.evaluate("document.title", &cancel)?,
            json!("FN-5 browser fixture")
        );
        let baseline =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../audit/FN-5/baseline");
        for (name, full_page) in [("viewport.png", false), ("full-page.png", true)] {
            let actual = browser.screenshot(full_page, &cancel)?;
            assert_pixels(&std::fs::read(baseline.join(name))?, &actual, 0.001);
        }
        browser.click("#save", &cancel)?;
        assert_eq!(
            browser.evaluate("document.querySelector('#result').textContent", &cancel)?,
            json!("Salvat")
        );
        browser.fill("#name", "Țară și browser", &cancel)?;
        assert_eq!(
            browser.evaluate("document.querySelector('#name').value", &cancel)?,
            json!("Țară și browser")
        );
        browser.click("#deep button", &cancel)?;
        browser.click("#shadow-save", &cancel)?;
        browser.click("iframe >>> #framed", &cancel)?;
        browser.begin_command();
        browser.click("#dialog", &cancel)?;
        assert_eq!(
            browser.evaluate("document.querySelector('#result').textContent", &cancel)?,
            json!("Refuzat")
        );
        assert_eq!(browser.dialogs().len(), 2);
        assert!(!browser
            .accessibility(&cancel)?
            .as_array()
            .unwrap()
            .is_empty());
        let previous_generation = browser.document_generation();
        browser.evaluate(
            "history.pushState({}, '', '/client-navigation'); true",
            &cancel,
        )?;
        assert!(
            browser.document_generation() > previous_generation,
            "page-driven navigation must invalidate the old snapshot generation"
        );
        browser.navigate(&format!("{origin}/next"), &cancel)?;
        assert!(browser.history("back", &cancel)?);
        browser.begin_command();
        browser.set_command_policy(&serde_json::Value::Null,Some(&json!({"granted":true,"grantedBy":"fixture","reason":"explicit test authorization"})));
        browser.click("#download", &cancel)?;
        let download = browser.wait_for_download(Duration::from_secs(5), &cancel)?;
        let path = std::path::Path::new(download["filePath"].as_str().unwrap());
        assert_eq!(
            path.file_name().unwrap(),
            download["guid"].as_str().unwrap()
        );
        assert_eq!(std::fs::read_to_string(path)?, "FN-5 download\n");
        let pid = browser.process_id();
        browser.close()?;
        assert!(!codevalanche_browser_cdp::process_is_alive(pid));
        Ok(())
    })();
    stop.store(true, Ordering::Release);
    server.join().unwrap();
    result.unwrap();
}

#[test]
fn cancelling_an_unresolved_page_command_reaps_the_owned_browser() {
    let executable = std::env::var_os("FN5_CHROMIUM").expect("set FN5_CHROMIUM");
    let profile = tempfile::tempdir().unwrap();
    let mut browser = Browser::launch(LaunchOptions {
        executable: executable.into(),
        profile_dir: profile.path().join("profile"),
        headless: true,
        width: 480,
        height: 360,
        allowed_origin: None,
        download_dir: None,
    })
    .unwrap();
    let pid = browser.process_id();
    let cancel = Cancellation::default();
    let signal = cancel.clone();
    let worker = thread::spawn(move || {
        thread::sleep(Duration::from_millis(120));
        signal.cancel();
    });
    let start = std::time::Instant::now();
    let error = browser.evaluate("while(true){}", &cancel).unwrap_err();
    assert_eq!(error.code, "BrowserActionCancelled");
    assert!(start.elapsed() < Duration::from_secs(2));
    worker.join().unwrap();
    assert_eq!(
        browser.evaluate("1+1", &Cancellation::default()).unwrap(),
        json!(2)
    );
    drop(browser);
    assert!(!codevalanche_browser_cdp::process_is_alive(pid));
}

#[test]
fn a_same_origin_redirect_cannot_send_a_request_to_another_listener() {
    let executable = std::env::var_os("FN5_CHROMIUM").expect("set FN5_CHROMIUM");
    let profile = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let forbidden = TcpListener::bind("127.0.0.1:0").unwrap();
    forbidden.set_nonblocking(true).unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let destination = format!("http://{}/private", forbidden.local_addr().unwrap());
    let server = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut request = [0; 8192];
        socket.read(&mut request).unwrap();
        write!(socket,"HTTP/1.1 302 Found\r\nLocation: {destination}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
    });
    let mut browser = Browser::launch(LaunchOptions {
        executable: executable.into(),
        profile_dir: profile.path().join("profile"),
        headless: true,
        width: 480,
        height: 360,
        allowed_origin: Some(origin.clone()),
        download_dir: None,
    })
    .unwrap();
    assert!(browser.navigate(&origin, &Cancellation::default()).is_err());
    server.join().unwrap();
    assert_eq!(
        forbidden.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

fn assert_pixels(expected: &[u8], actual: &[u8], threshold: f64) {
    fn decode(bytes: &[u8]) -> (u32, u32, Vec<u8>) {
        let mut decoder = png::Decoder::new(bytes);
        decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
        let mut reader = decoder.read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size()];
        let info = reader.next_frame(&mut pixels).unwrap();
        pixels.truncate(info.buffer_size());
        let channels = info.color_type.samples();
        let mut rgba = Vec::new();
        for p in pixels.chunks(channels) {
            rgba.extend_from_slice(&[p[0], p[1], p[2], if channels == 4 { p[3] } else { 255 }]);
        }
        (info.width, info.height, rgba)
    }
    let (ew, eh, e) = decode(expected);
    let (aw, ah, a) = decode(actual);
    assert_eq!((aw, ah), (ew, eh), "capture dimensions");
    let changed = e.chunks(4).zip(a.chunks(4)).filter(|(e, a)| e != a).count();
    let ratio = changed as f64 / (ew * eh) as f64;
    eprintln!("different pixels {changed}/{} ({ratio:.6})", ew * eh);
    assert!(
        ratio <= threshold,
        "pixel ratio {ratio} exceeds {threshold}"
    );
}
