// Stop a separate process inside the real Studio PATCH handler, after the
// bytes reach the sibling stage but before the destination is replaced.
use super::*;
use codevalanche_fs_journal::io_scope::{Observer, Scope};
use std::io::{self, BufRead, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

const CHILD: &str = "CV_UI_SAVE_TEST_CHILD";
const PATCH: &str = r#"{"sidebarCollapsed":true}"#;

struct Pause(PathBuf);
impl Observer for Pause {
    fn transfer(
        &self,
        _: &str,
        _: &Path,
        _: u64,
        write: bool,
        requested: usize,
        transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
    ) -> io::Result<usize> {
        let n = transfer(requested)?;
        if write && !self.0.exists() {
            fs::write(&self.0, b"ready")?;
            writeln!(io::stdout(), "studio-stage-ready")?;
            io::stdin().read_exact(&mut [0])?;
        }
        Ok(n)
    }
    fn replaced(&self, _: &Path) {}
    fn operation(&self, _: &str, _: &'static str) {}
}

fn child(root: &Path) -> Child {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", std::thread::current().name().unwrap()])
        .env(CHILD, root.file_name().unwrap())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let output = io::BufReader::new(child.stdout.take().unwrap());
    let (signal, staged) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in output.lines().map_while(Result::ok) {
            if line.ends_with("studio-stage-ready") {
                let _ = signal.send(());
            }
        }
    });
    staged.recv_timeout(Duration::from_secs(30)).expect("child failed to stage Studio preferences");
    assert!(child.try_wait().unwrap().is_none(), "child exited before publication");
    assert_eq!(fs::read(root.join("ready")).unwrap(), b"ready");
    child
}

fn stage_in_child() -> bool {
    let Ok(name) = std::env::var(CHILD) else {
        return false;
    };
    let suffix = name.strip_prefix("astra119-app-state-").unwrap();
    assert!(suffix.bytes().all(|b| b.is_ascii_digit() || b == b'-'));
    let root = std::env::temp_dir().join(name);
    let observer = Scope::new(Arc::new(Pause(root.join("ready"))), "studio");
    let result = Scope::run(Some(observer), || {
        handle(&root, "tenant", "user", "PATCH", PATCH, NOW)
    });
    assert_eq!(result["status"], 200);
    true
}

// Release the staged writer only when the second PATCH actually misses the lease.
struct ReleaseOnContention(std::sync::Mutex<Option<std::process::ChildStdin>>);

impl Observer for ReleaseOnContention {
    fn transfer(
        &self,
        _: &str,
        _: &Path,
        _: u64,
        _: bool,
        requested: usize,
        transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
    ) -> io::Result<usize> {
        transfer(requested)
    }

    fn replaced(&self, _: &Path) {}

    fn operation(&self, _: &str, name: &'static str) {
        if name == "studio_ui_state_would_block" {
            if let Some(mut resume) = self.0.lock().unwrap().take() {
                resume.write_all(b"!").unwrap();
            }
        }
    }
}

#[test]
fn two_processes_merge_disjoint_preferences() {
    if stage_in_child() {
        return;
    }
    let f = Fixture::new();
    f.seed(&empty());
    let mut first = child(&f.0);
    let resume = first.stdin.take().unwrap();
    let release = Arc::new(ReleaseOnContention(std::sync::Mutex::new(Some(resume))));
    let second = Scope::run(Some(Scope::new(release.clone(), "second")), || {
        f.call("PATCH", json!({"rendererPreferences":{"theme":"dark"}}))
    });
    let contended = release.0.lock().unwrap().is_none();
    drop(release); // Close stdin even if no contention was observed.
    assert!(first.wait().unwrap().success());
    assert_eq!(second["status"], 200);
    let reopened = &f.call("GET", Value::Null)["body"]["studioUiState"];
    assert_eq!(reopened["sidebarCollapsed"], true);
    assert_eq!(reopened["rendererPreferences"]["theme"], "dark");
    assert!(contended, "second PATCH never observed a busy Studio UI state lease");
}

#[test]
fn kill_before_publication_preserves_previous_preferences_and_allows_retry() {
    if stage_in_child() {
        return;
    }
    let f = Fixture::new();
    let mut previous = empty();
    previous["rendererPreferences"] = json!({"theme":"dark"});
    f.seed(&previous);
    let before = fs::read(f.current()).unwrap();
    let mut interrupted = child(&f.0);
    assert_eq!(fs::read(f.current()).unwrap(), before);
    interrupted.kill().unwrap();
    assert!(!interrupted.wait().unwrap().success());
    assert_eq!(fs::read(f.current()).unwrap(), before);
    assert_eq!(f.call("GET", Value::Null), success(previous.clone()));
    let retry = f.call("PATCH", json!({"sidebarCollapsed":true}));
    previous["sidebarCollapsed"] = json!(true);
    assert_eq!(retry, success(previous.clone()));
    assert_eq!(f.call("GET", Value::Null), success(previous));
}

#[test]
fn one_stalled_profile_does_not_block_an_independent_profile() {
    use std::sync::{mpsc, Mutex};

    struct Stalled {
        ready: mpsc::Sender<()>,
        resume: Mutex<mpsc::Receiver<()>>,
    }
    impl Observer for Stalled {
        fn transfer(
            &self,
            _: &str,
            _: &Path,
            offset: u64,
            write: bool,
            requested: usize,
            transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
        ) -> io::Result<usize> {
            if write && offset == 0 {
                self.ready.send(()).unwrap();
                self.resume
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(30))
                    .unwrap();
            }
            transfer(requested)
        }
        fn replaced(&self, _: &Path) {}
        fn operation(&self, _: &str, _: &'static str) {}
    }

    let stalled = Fixture::new();
    let independent = Fixture::new();
    let (ready, waiting) = mpsc::channel();
    let (resume, permit) = mpsc::channel();
    let (done, completed) = mpsc::channel();
    let pause = Arc::new(Stalled {
        ready,
        resume: Mutex::new(permit),
    });
    std::thread::scope(|scope| {
        let first = scope.spawn(|| {
            Scope::run(Some(Scope::new(pause, "slow")), || {
                stalled.call("PATCH", json!({"sidebarCollapsed":true}))
            })
        });
        waiting.recv_timeout(Duration::from_secs(30)).unwrap();
        scope.spawn(|| {
            done.send(independent.call("PATCH", json!({"sidebarCollapsed":true})))
                .unwrap();
        });
        let result = completed.recv_timeout(Duration::from_secs(3));
        resume.send(()).unwrap();
        assert_eq!(first.join().unwrap()["status"], 200);
        assert_eq!(result.expect("unrelated save was blocked")["status"], 200);
    });
    let reopened = independent.call("GET", Value::Null);
    assert_eq!(reopened["body"]["studioUiState"]["sidebarCollapsed"], true);
}
