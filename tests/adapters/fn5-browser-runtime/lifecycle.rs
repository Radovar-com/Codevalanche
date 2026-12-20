use super::native_test_fixture::Fixture;
use super::*;

#[cfg(windows)]
fn owned_processes(root: &Path) -> Vec<u32> {
    use std::os::windows::process::CommandExt;
    let output=std::process::Command::new("powershell.exe").args(["-NoProfile","-NonInteractive","-WindowStyle","Hidden","-Command",r#"$owned = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:CODEVALANCHE_TEST_BROWSER_ROOT) } | ForEach-Object { [uint32]$_.ProcessId }); ConvertTo-Json -InputObject $owned -Compress"#]).env("CODEVALANCHE_TEST_BROWSER_ROOT",root).creation_flags(0x08000000).output().unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}
#[cfg(unix)]
fn owned_processes(root: &Path) -> Vec<u32> {
    let output = std::process::Command::new("ps")
        .args(["-axo", "pid=,args="])
        .output()
        .unwrap();
    assert!(output.status.success());
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .filter(|line| line.contains(root.to_str().unwrap()))
        .filter_map(|line| line.split_whitespace().next()?.parse().ok())
        .collect()
}
#[test]
fn failed_first_navigation_reaps_unregistered_owned_browser() {
    let fixture = Fixture::new();
    let root = fixture.root.path().join("browser-temp");
    assert!(owned_processes(&root).is_empty());
    let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = socket.local_addr().unwrap().port();
    drop(socket);
    fixture.authority.publish_launch(PreviewLaunch {
        tenant_id: "local-dev".into(),
        workspace_id: "cws_preview".into(),
        launch_id: "first-load-failure".into(),
        url: format!("http://127.0.0.1:{port}/"),
        status: "running".into(),
    });
    let answer = fixture.raw_call("observe", json!({}));
    assert_ne!(answer.status, 200);
    assert!(
        !fixture.authority.generations.lock().unwrap().is_empty(),
        "browser launch must have completed before the injected first-load failure"
    );
    assert!(fixture.authority.sessions.lock().unwrap().is_empty());
    let deadline = Instant::now() + Duration::from_secs(3);
    while !owned_processes(&root).is_empty() {
        assert!(
            Instant::now() < deadline,
            "unregistered Chromium survived its failed first load"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}
#[test]
fn idle_expiry_reaps_the_owned_browser_without_another_browser_command() {
    let fixture = Fixture::new();
    fixture.call("observe", json!({})).unwrap();
    let slot = fixture
        .authority
        .sessions
        .lock()
        .unwrap()
        .values()
        .next()
        .unwrap()
        .clone();
    let pid = {
        let mut session = slot.lock().unwrap();
        let pid = session.browser.process_id();
        session.updated = Instant::now() - Duration::from_secs(601);
        pid
    };
    let weak = Arc::downgrade(&slot);
    drop(slot);
    let deadline = Instant::now() + Duration::from_secs(5);
    while codevalanche_browser_cdp::process_is_alive(pid)
        || !fixture.authority.sessions.lock().unwrap().is_empty()
        || weak.upgrade().is_some()
    {
        assert!(
            Instant::now() < deadline,
            "idle sweep did not release its session/process without another command"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}
