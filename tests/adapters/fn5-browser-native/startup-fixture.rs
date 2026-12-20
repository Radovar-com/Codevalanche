//! Test-only process: accepts the owned profile argument, announces its PID,
//! and deliberately never publishes DevTools. No browser/SDK/Node is invoked.
fn main() {
    let profile = std::env::args()
        .find_map(|arg| {
            arg.strip_prefix("--user-data-dir=")
                .map(std::path::PathBuf::from)
        })
        .expect("owned fixture profile");
    let pending = profile.join("fn5-startup-fixture.pid.tmp");
    std::fs::write(&pending, std::process::id().to_string()).unwrap();
    std::fs::rename(pending, profile.join("fn5-startup-fixture.pid")).unwrap();
    loop {
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
}
