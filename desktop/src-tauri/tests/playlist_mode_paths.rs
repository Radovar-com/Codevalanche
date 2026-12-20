#[path = "../src/playlist_mode/paths.rs"]
mod paths;
use std::{fs, path::PathBuf};

fn fixture() -> PathBuf {
    let root = PathBuf::from(std::env::var_os("APPDATA").unwrap())
        .join("creator-desktop-test/contracts")
        .join(format!(
            "paths-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
    fs::create_dir_all(&root).unwrap();
    root
}

#[test]
fn instance_lease_is_exclusive_and_released_without_deleting_files() {
    let root = fixture();
    let first = paths::lock_instance(&root).unwrap();
    assert!(paths::lock_instance(&root).is_err());
    drop(first);
    assert!(paths::lock_instance(&root).is_ok());
    assert!(root.join("control/app.lock").is_file());
}

#[test]
fn runner_execution_lease_does_not_block_the_owned_app_lease() {
    let root=fixture();fs::create_dir_all(root.join("control")).unwrap();
    let mut options=std::fs::OpenOptions::new();options.create(true).truncate(false).read(true).write(true);
    #[cfg(windows)]{use std::os::windows::fs::OpenOptionsExt;options.share_mode(0);}
    let _runner=options.open(root.join("control/execution.lock")).unwrap();
    assert!(paths::lock_instance(&root).is_ok(),"runner's legitimate execution lease blocked its own app");
}

#[test]
fn profile_link_check_needs_only_metadata_even_for_a_locked_browser_cache_file() {
    let root=fixture();let live=root.join("live");fs::create_dir_all(&live).unwrap();
    let mut options=std::fs::OpenOptions::new();options.create(true).truncate(false).read(true).write(true);
    #[cfg(windows)]{use std::os::windows::fs::OpenOptionsExt;options.share_mode(0);}
    let _cache=options.open(live.join("browser-cache-lock")).unwrap();
    assert!(paths::inspect(&live,true).is_ok(),"metadata guard unnecessarily requested file contents");
}

#[cfg(windows)]
#[test]
fn an_existing_junction_in_the_live_profile_is_refused_before_any_write() {
    use std::os::windows::process::CommandExt;
    let root = fixture();
    let target = root.join("target");
    let live = root.join("live");
    fs::create_dir_all(&target).unwrap();
    fs::create_dir_all(&live).unwrap();
    let output=std::process::Command::new("powershell.exe").args(["-NoProfile","-NonInteractive","-Command",
        "New-Item -ItemType Junction -Path $env:CV_PLAYLIST_LINK -Target $env:CV_PLAYLIST_TARGET | Out-Null"])
        .env("CV_PLAYLIST_LINK",live.join("escape")).env("CV_PLAYLIST_TARGET",&target)
        .creation_flags(0x08000000).output().unwrap();
    assert!(output.status.success(), "junction fixture creation failed");
    assert!(paths::inspect(&live, true).is_err());
    assert!(!target.join("unexpected").exists());
}

#[test]
fn an_existing_hardlink_in_the_profile_cannot_expose_another_file() {
    let root = fixture();
    let live = root.join("live");
    fs::create_dir_all(&live).unwrap();
    let original = root.join("outside-profile.json");
    fs::write(&original, b"fixture-original").unwrap();
    fs::hard_link(&original, live.join("settings.json")).unwrap();
    assert!(
        paths::inspect(&live, true).is_err(),
        "shared inode accepted in isolated profile"
    );
    assert!(fs::read(&original).unwrap() == b"fixture-original");
}
