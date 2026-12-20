use codevalanche_browser_cdp::{process_is_alive, Browser, Cancellation, LaunchOptions};
use std::{
    fs,
    path::Path,
    thread,
    time::{Duration, Instant},
};

#[test]
fn cancellation_during_real_startup_reaps_the_owned_process_without_devtools() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../scratchpad/fn5/temp");
    fs::create_dir_all(&root).unwrap();
    let retained = tempfile::tempdir_in(root).unwrap().keep();
    let profile = retained.join("profile");
    let pid_path = profile.join("fn5-startup-fixture.pid");
    let devtools = profile.join("DevToolsActivePort");
    let cancel = Cancellation::default();
    let token = cancel.clone();
    let worker = thread::spawn(move || {
        Browser::launch_with_cancel(
            LaunchOptions {
                executable: Path::new(env!("CARGO_BIN_EXE_fn5-startup-no-devtools-fixture")).into(),
                profile_dir: profile,
                headless: true,
                width: 480,
                height: 360,
                allowed_origin: None,
                download_dir: None,
            },
            &token,
        )
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    while !pid_path.exists() && !worker.is_finished() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    let pid = fs::read_to_string(&pid_path)
        .ok()
        .and_then(|s| s.parse::<u32>().ok());
    let alive_before = pid.is_some_and(process_is_alive);
    let published = devtools.exists();
    let started = Instant::now();
    cancel.cancel();
    let result = worker.join().expect("startup worker must settle");
    let elapsed = started.elapsed();
    let error = match result {
        Err(error) => error,
        Ok(mut browser) => {
            browser.close().unwrap();
            panic!("fixture must never publish a browser")
        }
    };
    assert!(
        alive_before,
        "the actual owned fixture process must be running before cancellation"
    );
    assert!(!published);
    assert_eq!(error.code, "BrowserActionCancelled");
    assert!(
        elapsed < Duration::from_secs(2),
        "cancellation did not settle promptly: {elapsed:?}"
    );
    let pid = pid.unwrap();
    assert!(
        !process_is_alive(pid),
        "owned startup process leaked after cancellation"
    );
    eprintln!("Startup fixture PID {pid}: alive before cancel=true, alive after cancel=false, no DevTools, cancel/reap={elapsed:?}; retained {}",retained.display());
}
