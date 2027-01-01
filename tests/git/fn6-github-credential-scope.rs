// The GitHub token travels as a header of one repository's address. Real Git runs here
// against loopback servers that stand in for github.com and for another host.
use std::io::{BufRead, BufReader, Write};

type Heard = Arc<Mutex<Vec<(String, Option<String>)>>>;
/// Answers every request the same way, and keeps its path and its credential.
struct Loopback {
    address: std::net::SocketAddr,
    heard: Heard,
    ended: Arc<AtomicBool>,
    serving: Option<std::thread::JoinHandle<()>>,
}
impl Loopback {
    /// Sends the caller to `location`, or says there is nothing here.
    fn start(location: Option<String>) -> Self {
        Self::answering(match location {
            Some(to) => format!("302 Found\r\nLocation: {to}"),
            None => "404 Not Found".into(),
        })
    }
    fn answering(answer: String) -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (heard, ended) = (Heard::default(), Arc::new(AtomicBool::new(false)));
        let (kept, stop) = (heard.clone(), ended.clone());
        let serving = std::thread::spawn(move || {
            for stream in listener.incoming() {
                if stop.load(Ordering::SeqCst) { break }
                let mut stream = stream.unwrap();
                let mut lines = BufReader::new(stream.try_clone().unwrap()).lines().map_while(Result::ok);
                let Some(first) = lines.next() else { continue };
                let credential = lines.take_while(|line| !line.is_empty())
                    .filter_map(|line| line.split_once(':').map(|(name, value)| (name.to_owned(), value.trim().to_owned())))
                    .find(|(name, _)| name.eq_ignore_ascii_case("authorization")).map(|(_, value)| value);
                kept.lock().unwrap().push((first.split(' ').nth(1).unwrap_or_default().to_owned(), credential));
                let _ = stream.write_all(format!("HTTP/1.1 {answer}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes());
            }
        });
        Self { address, heard, ended, serving: Some(serving) }
    }
    fn url(&self) -> String { format!("http://{}", self.address) }
    fn heard(&self) -> Vec<(String, Option<String>)> { std::mem::take(&mut *self.heard.lock().unwrap()) }
}
impl Drop for Loopback {
    fn drop(&mut self) {
        self.ended.store(true, Ordering::SeqCst);
        let _ = std::net::TcpStream::connect(self.address);
        let _ = self.serving.take().unwrap().join();
    }
}
const REMOTE: [&str; 5] = ["clone", "fetch", "push", "ls-remote", "config"];
/// Sends what the app would send to github.com to `host`; the addresses are the only change.
fn stands_for_github(process: &Scripted, host: String) {
    *process.before_command.lock().unwrap() = Some(Arc::new(move |spec: &CommandSpec, cancel: &AtomicBool| {
        if !bare_args(spec).first().is_some_and(|name| REMOTE.contains(name)) { return None }
        let mut spec = spec.clone();
        for value in spec.args.iter_mut().chain(spec.env.values_mut()) { *value = value.replace("https://github.com", &host) }
        // Git on Windows opens no connection without it, and the fixture passes no environment.
        if let Ok(folder) = std::env::var("SystemRoot") { spec.env.insert("SystemRoot".into(), folder); }
        Some(NativeProcessService.run(&spec, cancel))
    }));
}

#[test]
fn the_token_goes_to_its_repository_alone_and_never_after_a_redirect() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let other = Loopback::start(None);
    let req = request(&m, "POST", "pull-requests", &Value::Null);
    let head = fixture_git(root, &["rev-parse", "HEAD"]);
    let refspec = format!("{head}:refs/heads/topic");
    let import = root.join("import");
    fs::create_dir(&import).unwrap();
    for elsewhere in [format!("{}/octo/repo.git", other.url()), "/octo/other.git".into()] {
        let github = Loopback::start(Some(format!("{elsewhere}/info/refs?service=git-upload-pack")));
        stands_for_github(&process, github.url());
        // The checkout asks for more than the app allows, at the address the token is for.
        fixture_git(root, &["config", "--file", ".git/config", &format!("http.{}/.followRedirects", github.url()), "true"]);
        fixture_git(root, &["config", "--file", ".git/config", &format!("url.{}/.insteadOf", other.url()), &format!("{}/octo/", github.url())]);
        let url = "https://github.com/octo/repo.git";
        for args in [vec!["push", "--porcelain", url, &refspec], vec!["fetch", "--no-tags", url, "main"], vec!["ls-remote", "--heads", url]] {
            let out = transport::remote_git(&ctx, &req, root, &args, "octo/repo").unwrap();
            assert_ne!(out.exit_code, Some(0), "{args:?}");
            let heard = github.heard();
            assert_eq!(heard.len(), 1, "{args:?}: {heard:?}");
            assert!(heard[0].0.starts_with("/octo/repo.git/info/refs"), "{heard:?}");
            assert!(heard[0].1.as_deref().is_some_and(|value| value.starts_with("Basic ")), "{heard:?}");
        }
        let args = ["clone", "--depth", "1", "--no-tags", "--single-branch", "--", url, "checkout"];
        assert_ne!(transport::git(&ctx, &req, &import, &args, Some("octo/repo"), 120000).unwrap().exit_code, Some(0));
        let heard = github.heard();
        assert!(heard.len() == 1 && heard[0].1.is_some(), "clone: {heard:?}");
        assert!(other.heard().is_empty());
    }
    // An address that is not the repository's gets the request without the token.
    let github = Loopback::start(None);
    stands_for_github(&process, github.url());
    for address in ["/octo/other.git", "/octo/repo.git-other", "/octo/repo", "/other/repo.git"] {
        let url = format!("https://github.com{address}");
        transport::remote_git(&ctx, &req, root, &["ls-remote", &url], "octo/repo").unwrap();
        let heard = github.heard();
        assert!(!heard.is_empty() && heard.iter().all(|(_, credential)| credential.is_none()), "{address}: {heard:?}");
    }
    transport::remote_git(&ctx, &req, root, &["ls-remote", &format!("{}/octo/repo.git", other.url())], "octo/repo").unwrap();
    let heard = other.heard();
    assert!(!heard.is_empty() && heard.iter().all(|(_, credential)| credential.is_none()), "{heard:?}");
}

#[test]
fn the_token_is_not_for_another_host_that_looks_like_github() {
    let (_t, ctx, m, _) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let req = request(&m, "GET", "pull-requests", &Value::Null);
    let sent = |url: &str| {
        let out = transport::remote_git(&ctx, &req, root, &["config", "--get-urlmatch", "http.extraHeader", url], "octo/repo").unwrap();
        !out.stdout.trim().is_empty()
    };
    assert!(sent("https://github.com/octo/repo.git") && sent("https://github.com/octo/repo.git/info/refs"));
    for url in ["http://github.com/octo/repo.git", "https://github.com:8443/octo/repo.git", "https://github.com.example.invalid/octo/repo.git",
        "https://www.github.com/octo/repo.git", "https://example.invalid/octo/repo.git", "https://github.com/octo/other.git"] {
        assert!(!sent(url), "{url}");
    }
}

/// GitHub refuses the token: Git then looks for another credential, and what the checkout
/// names for that is a program of the project's own.
#[test]
fn a_program_the_checkout_names_for_credentials_never_runs_and_the_token_is_not_left_behind() {
    let (_t, ctx, m, process) = fixture();
    let root = Path::new(m["rootDir"].as_str().unwrap());
    let github = Loopback::answering("401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"GitHub\"".into());
    stands_for_github(&process, github.url());
    let ran = root.join("ran");
    let program = format!("!echo ran >>'{}'; :", ran.to_string_lossy().replace('\\', "/"));
    let ask = root.join("ask.sh");
    fs::write(&ask, format!("#!/bin/sh\necho ran >>'{}'\n", ran.display())).unwrap();
    #[cfg(unix)]
    fs::set_permissions(&ask, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    fixture_git(root, &["config", "--file", ".git/config", "extensions.worktreeConfig", "true"]);
    for file in [".git/config", ".git/config.worktree"] {
        fixture_git(root, &["config", "--file", file, "credential.helper", &program]);
        fixture_git(root, &["config", "--file", file, "core.askPass", &ask.to_string_lossy()]);
        fixture_git(root, &["config", "--file", file, "remote.origin.pushurl", "https://example.invalid/octo/repo.git"]);
    }
    // The bait works: Git started in the checkout itself does run the project's program.
    let _ = std::process::Command::new(git_exe()).args(["ls-remote", &format!("{}/octo/repo.git", github.url())])
        // The credential program of this computer stays out of it: it would open a sign-in window and wait.
        .current_dir(root).env("GIT_TERMINAL_PROMPT", "0").env("GIT_CONFIG_NOSYSTEM", "1").env("GCM_INTERACTIVE", "never").output().unwrap();
    assert!(ran.exists());
    fs::remove_file(&ran).unwrap();
    github.heard();
    let (req, url) = (request(&m, "POST", "pull-requests", &Value::Null), "https://github.com/octo/repo.git");
    let refspec = format!("{}:refs/heads/topic", fixture_git(root, &["rev-parse", "HEAD"]));
    process.calls.lock().unwrap().clear();
    for args in [vec!["push", "--porcelain", "--force-with-lease=refs/heads/topic:", url, &refspec], vec!["fetch", "--no-tags", url, "main"], vec!["ls-remote", "--heads", url]] {
        let out = transport::remote_git(&ctx, &req, root, &args, "octo/repo").unwrap();
        assert_ne!(out.exit_code, Some(0), "{args:?}");
        let heard = github.heard();
        assert!(!heard.is_empty() && heard.iter().all(|(path, _)| path.starts_with("/octo/repo.git/")), "{args:?}: {heard:?}");
        assert!(!ran.exists(), "{args:?}");
    }
    let secret = process.calls.lock().unwrap().iter().find_map(|call| call.env.get("GIT_CONFIG_VALUE_0").cloned()).unwrap();
    let secret = secret.rsplit(' ').next().unwrap().to_owned();
    assert!(process.calls.lock().unwrap().iter().all(|call| call.args.iter().all(|arg| !arg.contains(&secret))));
    // Nor does the repository made for the transfer stay on the disk.
    let left = fs::read_dir(ctx.private_dir("git").unwrap()).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).filter(|name| name.starts_with("r-")).collect::<Vec<_>>();
    assert!(left.is_empty(), "{left:?}");
}
