// Included as browser-cdp unit tests so this corpus can assert that an opaque
// target actually reached an attached OOP session without a product debug API.
// No deletion: every profile and fixture is retained under the explicit corpus.
use crate::{Browser, Cancellation, LaunchOptions};
use serde_json::Value;
use std::{
    fs,
    io::{Read, Write},
    net::TcpListener,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

fn corpus() -> PathBuf {
    let supplied=PathBuf::from(std::env::var_os("FN5_FRAME_BASELINE_DIR").expect("run the paused Node frame baseline first; set FN5_FRAME_BASELINE_DIR to its retained directory"));
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../scratchpad/fn5/frames")
        .canonicalize()
        .unwrap();
    let supplied = supplied.canonicalize().unwrap();
    assert!(
        supplied.starts_with(root),
        "frame tests accept only the synthetic worktree corpus"
    );
    supplied
}

#[test]
fn native_frames_match_real_source_for_opaque_nested_shadow_transformed_and_trusted_events() {
    let root = corpus();
    let html = fs::read(root.join("fixture.html")).unwrap();
    let baseline: Value =
        serde_json::from_slice(&fs::read(root.join("baseline.json")).unwrap()).unwrap();
    assert!(
        !baseline["oopFrames"].as_array().unwrap().is_empty(),
        "source corpus did not exercise OOP frames"
    );
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", server.local_addr().unwrap());
    server.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let handle = thread::spawn(move || {
        while !stopped.load(Ordering::Acquire) {
            if let Ok((mut socket, _)) = server.accept() {
                // On Windows it is non-blocking like the listener: a request still on its way was then not
                // read, and closing the connection on it aborted the page.
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(1)))
                    .unwrap();
                let mut request = [0; 4096];
                let _ = socket.read(&mut request);
                let headers=format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",html.len());
                let _ = socket.write_all(headers.as_bytes());
                let _ = socket.write_all(&html);
            } else {
                thread::sleep(Duration::from_millis(5));
            }
        }
    });
    let result = (|| -> Result<(), Box<dyn std::error::Error>> {
        let profile = root.join(format!(
            "rust-profile-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
        ));
        let executable=std::env::var_os("FN5_FRAME_CHROMIUM").or_else(||std::env::var_os("FN5_CHROMIUM")).expect("set FN5_FRAME_CHROMIUM to the pinned synthetic full Chromium for real OOP coverage");
        let mut browser = Browser::launch(LaunchOptions {
            executable: executable.into(),
            profile_dir: profile,
            headless: true,
            width: 900,
            height: 700,
            allowed_origin: Some(origin.clone()),
            download_dir: None,
        })?;
        let cancel = Cancellation::default();
        let mut oop_seen = false;
        for case in baseline["results"].as_array().unwrap() {
            browser.navigate(&origin, &cancel)?;
            eprintln!("Native frame case {}", case["name"]);
            let outcome = browser.click(case["nativeSelector"].as_str().unwrap(), &cancel);
            if case["expected"]["ok"] == false {
                assert_eq!(
                    outcome.unwrap_err().code,
                    case["expected"]["code"].as_str().unwrap(),
                    "Source outcome must remain identical: {case}"
                );
                continue;
            }
            outcome?;
            let hit = browser.evaluate("window.frameHits.at(-1)", &cancel)?;
            assert_eq!(hit["id"], case["id"], "frame case {case}");
            assert_eq!(hit["trusted"], case["trusted"], "frame case {case}");
            let x = hit["x"].as_f64().unwrap();
            let y = hit["y"].as_f64().unwrap();
            assert!(
                x >= 0. && y >= 0.,
                "trusted event was mapped outside its frame: {hit}"
            );
            oop_seen |= !browser.cdp.frame_sessions.is_empty();
        }
        assert!(oop_seen,"native corpus must exercise actual registered iframe CDP sessions; opaque DOM evidence alone is insufficient");
        browser.navigate(&origin, &cancel)?;
        browser.fill(
            "#opaque >> internal:control=enter-frame >> #editor",
            "opaque input",
            &cancel,
        )?;
        assert_eq!(
            browser.evaluate("window.frameInputs.at(-1).value", &cancel)?,
            "opaque input"
        );
        browser.click_json_selector(baseline["rawSelectorJson"].as_str().unwrap(), &cancel)?;
        assert_eq!(
            browser.evaluate("window.frameHits.at(-1).id", &cancel)?,
            "action"
        );
        for case in baseline["invalidCases"].as_array().unwrap() {
            let selector = case["selector"].as_str().unwrap();
            assert_eq!(
                browser.click(selector, &cancel).unwrap_err().code,
                case["code"].as_str().unwrap(),
                "{selector}"
            );
        }
        // Navigation replaces the frame document but not its selector. The
        // second action must use the replacement world's object and context.
        browser.evaluate("document.querySelector('#opaque').srcdoc='<button id=changed onclick=\"top.postMessage({fn5FrameHit:{id:this.id,trusted:event.isTrusted}},`*`)\">Replacement</button>'",&cancel)?;
        browser.click(
            "#opaque >> internal:control=enter-frame >> #changed",
            &cancel,
        )?;
        assert_eq!(
            browser.evaluate("window.frameHits.at(-1).id", &cancel)?,
            "changed"
        );
        browser.evaluate("document.querySelector('#opaque').remove()", &cancel)?;
        let cancellation = Cancellation::default();
        let timed = cancellation.clone();
        let timer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(60));
            timed.cancel()
        });
        let failure = browser
            .wait_for_selector(
                "#opaque >> internal:control=enter-frame >> #changed",
                Duration::from_secs(2),
                &cancellation,
            )
            .unwrap_err();
        timer.join().unwrap();
        assert_eq!(failure.code, "BrowserActionCancelled");
        browser.close()?;
        Ok(())
    })();
    stop.store(true, Ordering::Release);
    handle.join().unwrap();
    result.unwrap();
}
