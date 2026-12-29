// The separate Codex engine update, end to end on the native path the app
// ships: signed list -> download -> check -> trial start -> activation ->
// which program the next start runs. Every step is a process of its own, so
// each one is a restart of the app over the same profile.
//
// Real: the list check, the downloader, tar, the payload hashes, the trial
// start, the activation files and the choice of the program. The network is a
// server on this computer. Stood in for by the test (update_stand.rs): the
// signing keys, Authenticode and the bundled pin. The Codex programs are small
// stand-ins (a script; on Windows, where the engine update ships, a program made
// here with rustc), except in the test that names two real ones.
use crate::qualification::{manifest, packs, resolve_trusted_codex, update_stand, CliActivity, UpdateLeaseGate};
use crate::{storage, Context, HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport, Request, SecretCustody, TransportError};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ring::signature::{EcdsaKeyPair, Ed25519KeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING};
use serde_json::{json, Value};
use sha2::{Digest, Sha256, Sha512};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const PACK: &str = packs::windows_packs::CODEX;
const BUNDLED: &str = packs::windows_packs::CODEX_VERSION;
const STEP: &str = "engine-update-step.json";
/// The step and code the app was told when the trial start failed.
const TRIAL: &str = "engine-update-trial.json";
/// The exit status of a start that a test ended part way.
const ENDED: i32 = 73;
/// Where a start says which process it is.
const APP: &str = "engine-update-app";

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
/// `0.180.0` for 1, `0.181.0` for 2: always newer than the bundled Codex.
fn version(ahead: u64) -> String {
    let mut parts = BUNDLED.split('.').map(|n| n.parse::<u64>().unwrap());
    format!("{}.{}.0", parts.next().unwrap(), parts.next().unwrap() + ahead)
}

// ---------------------------------------------------------------- one start

/// Requests go to the test's server, by host and path; the product's own
/// transport refuses a loopback address, so it is not part of this proof.
struct Local(u16);
impl Local {
    fn send(&self, request: &HttpRequest) -> Result<ureq::Response, TransportError> {
        assert_eq!(request.purpose, "artifact_download");
        let path = request.url.strip_prefix("https://").expect("only HTTPS is asked for");
        let agent = ureq::AgentBuilder::new().redirects(0).timeout(Duration::from_secs(60)).build();
        let mut call = agent.get(&format!("http://127.0.0.1:{}/{path}", self.0));
        for (key, value) in &request.headers {
            call = call.set(key, value);
        }
        match call.call() {
            Ok(response) | Err(ureq::Error::Status(_, response)) => Ok(response),
            Err(_) => Err(TransportError::Upstream),
        }
    }
    fn headers(response: &ureq::Response) -> BTreeMap<String, String> {
        response.headers_names().into_iter().filter_map(|key| response.header(&key).map(|v| (key.clone(), v.to_owned()))).collect()
    }
}
impl HttpTransport for Local {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let response = self.send(&request)?;
        let (status, headers) = (response.status(), Self::headers(&response));
        let mut body = vec![];
        response.into_reader().read_to_end(&mut body).map_err(|_| TransportError::Upstream)?;
        Ok(HttpResponse { status, headers, body })
    }
    fn stream(&self, request: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
        let response = self.send(&request)?;
        Ok(HttpStreamResponse { status: response.status(), headers: Self::headers(&response), reader: Box::new(response.into_reader()) })
    }
}
struct NoSecrets;
impl SecretCustody for NoSecrets {
    fn available(&self) -> bool { false }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("none".into()) }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("none".into()) }
}
/// Answers "is Codex in use" from the step: before the download, then at the swap.
struct Runs {
    in_use: Mutex<std::vec::IntoIter<bool>>,
    ends_at_swap: bool,
}
impl CliActivity for Runs {
    fn in_use(&self, _: &Context, cli: &str) -> Result<bool, String> {
        assert_eq!(cli, "codex");
        let next = self.in_use.lock().unwrap().next();
        if self.ends_at_swap && next.is_none() {
            std::process::exit(ENDED);
        }
        Ok(next.unwrap_or(false))
    }
}

/// One start of the app over the profile it is run in. Without a step file
/// (an ordinary run of the suite) there is nothing to start.
#[test]
fn one_start_of_the_app() {
    let Ok(step) = fs::read(STEP) else { return };
    let step: Value = serde_json::from_slice(&step).unwrap();
    let root = std::env::current_dir().unwrap();
    fs::write(APP, std::process::id().to_string()).unwrap();
    let texts = |key: &str| step[key].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect::<Vec<_>>();
    update_stand::hold(update_stand::Stand {
        manifest_keys: texts("manifestKeys"),
        npm_key: step["npmKey"].as_str().unwrap().into(),
        signed_programs: texts("signedPrograms"),
        bundled_sha256: step["bundledSha256"].as_str().unwrap().into(),
    });
    let ends = step["endsBefore"].as_str().unwrap_or("");
    if !["", "swap", "answer"].contains(&ends) {
        storage::STOP_BEFORE.set(ends.into()).unwrap();
    }
    let resources = root.join("resources").to_string_lossy().into_owned();
    let mut env = BTreeMap::from([("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(), resources)]);
    if let Ok(windows) = std::env::var("SystemRoot") {
        env.insert("SystemRoot".into(), windows);
    }
    let mut ctx = Context::new(
        root.join("profile"),
        env,
        chrono::Utc::now().timestamp_millis(),
        Arc::new(Local(step["port"].as_u64().unwrap() as u16)),
        Arc::new(NoSecrets),
    )
    .unwrap();
    ctx.on_codex_trial_failed = Some(|failure| fs::write(TRIAL, json!([failure.step, failure.code]).to_string()).unwrap());
    let result = match step["do"].as_str().unwrap() {
        "start" => json!("started"),
        "refresh" => match manifest::refresh(&ctx) {
            Ok(newer) => json!(newer),
            Err(code) => json!(code),
        },
        "install" => {
            let in_use: Vec<bool> = serde_json::from_value(step["inUse"].clone()).unwrap();
            let activity = Runs {
                in_use: Mutex::new(if ends == "swap" { vec![false] } else { in_use }.into_iter()),
                ends_at_swap: ends == "swap",
            };
            let ends_after = ends == "answer";
            let service = super::RuntimePackService::with_authorities(
                Arc::new(super::NativePackPreparer),
                Arc::new(activity),
                Arc::new(UpdateLeaseGate::new()),
                Arc::new(move || if ends_after { std::process::exit(ENDED) }),
            );
            // The body the background update and the Settings button send.
            let body = json!({"action":"install","packId":PACK,"from":"manifest"});
            let response = service.handle(&ctx, &Request::new("POST", "/api/codevalanche-desktop/runtime-packs", body));
            let answer: Value = serde_json::from_slice(&response.body).unwrap();
            if response.status == 200 { json!("installed") } else { json!(format!("{} {}", response.status, answer["error"].as_str().unwrap())) }
        }
        other => panic!("{other}"),
    };
    let codex = resolve_trusted_codex(&ctx).expect("some Codex always runs");
    let said = Command::new(&codex.path).arg("--version").env_clear().env("PATH", "/usr/bin:/bin").env("HOME", &root).output().unwrap();
    let (_, offered, _) = manifest::codex_recommendation(&ctx, Some(&codex.version));
    let report = json!({
        "result": result, "source": codex.source, "version": codex.version, "path": codex.path,
        "says": String::from_utf8_lossy(&said.stdout).trim(), "damaged": codex.fallback_reason, "offered": offered,
    });
    fs::write("engine-update-report.json", report.to_string()).unwrap();
}

// -------------------------------------------------------------- the publisher

#[derive(Clone)]
struct Answer {
    status: u16,
    body: Vec<u8>,
    /// Bytes of the body sent before the connection closes.
    cut: usize,
    /// The connection stays open there instead, until the client is gone.
    stalls: bool,
}
impl Answer {
    fn whole(body: Vec<u8>) -> Self {
        Self { status: 200, cut: body.len(), body, stalls: false }
    }
}
#[derive(Default)]
struct Site {
    answers: Mutex<HashMap<String, Answer>>,
    /// Path and first byte asked for.
    asked: Mutex<Vec<(String, u64)>>,
}
fn serve(mut stream: TcpStream, site: &Site) -> std::io::Result<()> {
    let mut lines = BufReader::new(stream.try_clone()?).lines();
    let first = lines.next().transpose()?.unwrap_or_default();
    let path = first.split(' ').nth(1).unwrap_or("").to_owned();
    let mut start = 0u64;
    for line in lines {
        let line = line?.to_ascii_lowercase();
        if line.is_empty() { break; }
        if let Some(from) = line.strip_prefix("range: bytes=") {
            start = from.trim_end_matches('-').parse().unwrap();
        }
    }
    site.asked.lock().unwrap().push((path.clone(), start));
    // A release asset is served from another host, as GitHub does.
    if path.starts_with("/github.com/") {
        let to = format!("https://assets.example.test{}", path.trim_start_matches("/github.com"));
        return write!(stream, "HTTP/1.1 302 Found\r\nlocation: {to}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
    }
    let Some(answer) = site.answers.lock().unwrap().get(&path).cloned() else {
        return stream.write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
    };
    let (total, start) = (answer.body.len(), start as usize);
    let status = if start > 0 { 206 } else { answer.status };
    write!(stream, "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n", total - start)?;
    if start > 0 {
        write!(stream, "content-range: bytes {start}-{}/{total}\r\n", total - 1)?;
    }
    stream.write_all(b"\r\n")?;
    stream.write_all(&answer.body[start..answer.cut.max(start)])?;
    if answer.stalls {
        let _ = stream.read(&mut [0u8; 1]);
    }
    Ok(())
}

/// What the test publishes as a Codex release.
#[derive(Clone)]
struct Release {
    version: String,
    revision: u64,
    program: Vec<u8>,
    archive: Vec<u8>,
}
/// What a stand-in Codex does besides answering.
enum Quirk<'a> {
    None,
    /// Says its version and never starts as an app-server.
    NoServer,
    /// Kills the app that starts it, once: the file marks that it did.
    KillsTheApp(&'a Path),
    /// Carries this text, and does nothing with it.
    Carries(&'a str),
}
/// A stand-in Codex: `--version` and the two app-server answers the trial start asks for.
#[cfg(not(windows))]
fn program(version: &str, version_said: &str, quirk: Quirk) -> Vec<u8> {
    let extra = match quirk {
        Quirk::None => String::new(),
        Quirk::NoServer => "[ \"$1\" = --version ] || exit 3".into(),
        Quirk::KillsTheApp(mark) => format!("[ -e {0} ] || {{ : > {0}; kill -9 $PPID; }}", mark.display()),
        Quirk::Carries(text) => format!(": '{text}'"),
    };
    format!(
        "#!/bin/sh\n{extra}\nif [ \"$1\" = --version ]; then echo 'codex-cli {version_said}'; exit 0; fi\nwhile IFS= read -r line; do case \"$line\" in\n*'\"initialize\"'*) printf '{{\"id\":1,\"result\":{{\"userAgent\":\"stand-in\",\"codexHome\":\"%s\",\"platformFamily\":\"unix\",\"platformOs\":\"linux\"}}}}\\n' \"$CODEX_HOME\";;\n*'\"model/list\"'*) printf '{{\"id\":2,\"result\":{{\"data\":[{{\"id\":\"codex-{version}\"}}]}}}}\\n';;\nesac; done\n"
    )
    .into_bytes()
}
/// The same on Windows, where only a real program starts: one small executable,
/// made once, that reads what to say from the lines after its own end.
#[cfg(windows)]
fn program(version: &str, version_said: &str, quirk: Quirk) -> Vec<u8> {
    const SOURCE: &str = r#"
        use std::{env, fs, io::{self, BufRead, Write}, process::{exit, Command}};
        fn main() {
            let own = fs::read(env::current_exe().unwrap()).unwrap();
            let mark = b"\n== stand-in ==\n";
            let at = own.windows(mark.len()).rposition(|part| part == mark).unwrap() + mark.len();
            let text = String::from_utf8(own[at..].to_vec()).unwrap();
            let mut lines = text.lines();
            let mut next = || lines.next().unwrap_or("").to_owned();
            let (version, said, quirk, killed, app) = (next(), next(), next(), next(), next());
            if quirk == "kills" && fs::metadata(&killed).is_err() {
                fs::write(&killed, "").unwrap();
                let windows = env::var("SystemRoot").unwrap_or("C:\\Windows".into());
                let app = fs::read_to_string(app).unwrap();
                Command::new(windows + "\\System32\\taskkill.exe").args(["/F", "/PID", &app]).status().unwrap();
                exit(4);
            }
            if env::args().nth(1).as_deref() == Some("--version") {
                println!("codex-cli {said}");
                return;
            }
            if quirk == "no-server" { exit(3); }
            let home = env::var("CODEX_HOME").unwrap_or_default().replace('\\', "\\\\");
            for line in io::stdin().lock().lines() {
                let line = line.unwrap();
                if line.contains("\"initialize\"") {
                    println!("{{\"id\":1,\"result\":{{\"userAgent\":\"stand-in\",\"codexHome\":\"{home}\",\"platformFamily\":\"windows\",\"platformOs\":\"windows\"}}}}");
                } else if line.contains("\"model/list\"") {
                    println!("{{\"id\":2,\"result\":{{\"data\":[{{\"id\":\"codex-{version}\"}}]}}}}");
                }
                io::stdout().flush().unwrap();
            }
        }
    "#;
    static MADE: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    let made = MADE.get_or_init(|| {
        let dir = tempfile::tempdir().unwrap();
        let (source, made) = (dir.path().join("stand_in.rs"), dir.path().join("stand_in.exe"));
        fs::write(&source, SOURCE).unwrap();
        let rustc = std::env::var_os("RUSTC").unwrap_or("rustc".into());
        let status = Command::new(rustc).args(["--edition=2021", "-O", "-Cstrip=symbols", "-o"]).arg(&made).arg(&source).status();
        assert!(status.expect("rustc makes the stand-in Codex").success());
        fs::read(made).unwrap()
    });
    let quirk = match quirk {
        Quirk::None => "\n\n".into(),
        Quirk::NoServer => "no-server\n\n".into(),
        Quirk::KillsTheApp(mark) => format!("kills\n{}\n{}", mark.display(), mark.with_file_name(APP).display()),
        Quirk::Carries(text) => format!("\n\n\n{text}"),
    };
    [made.as_slice(), format!("\n== stand-in ==\n{version}\n{version_said}\n{quirk}\n").as_bytes()].concat()
}
/// Lets a file be run; on Windows its name already does.
fn runnable(_path: &Path) {
    #[cfg(unix)]
    fs::set_permissions(_path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
}
fn archive(program: &[u8]) -> Vec<u8> {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("package/vendor/x86_64-pc-windows-msvc/bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("codex.exe"), program).unwrap();
    runnable(&bin.join("codex.exe"));
    let tar = std::env::var_os("SystemRoot").filter(|_| cfg!(windows)).map_or("/usr/bin/tar".into(), |windows| PathBuf::from(windows).join("System32/tar.exe"));
    let made = Command::new(tar).arg("-czf").arg(dir.path().join("a.tgz")).arg("-C").arg(dir.path()).arg("package").status().unwrap();
    assert!(made.success());
    fs::read(dir.path().join("a.tgz")).unwrap()
}
impl Release {
    fn of(version: String, revision: u64, program: Vec<u8>) -> Self {
        let archive = archive(&program);
        Self { version, revision, program, archive }
    }
    fn new(ahead: u64) -> Self {
        let version = version(ahead);
        let program = program(&version, &version, Quirk::None);
        Self::of(version, 1000 + ahead, program)
    }
    fn url(&self) -> String {
        format!("/registry.npmjs.org/@openai/codex/-/codex-{}-win32-x64.tgz", self.version)
    }
}

struct Bench {
    dir: tempfile::TempDir,
    port: u16,
    site: Arc<Site>,
    owner: Ed25519KeyPair,
    npm: EcdsaKeyPair,
    signed_programs: Vec<String>,
    bundled: Vec<u8>,
}
/// What one start reported.
#[derive(Debug, PartialEq)]
struct Seen {
    result: Value,
    source: String,
    version: String,
    damaged: bool,
}
fn list_url() -> String {
    format!("/assets.example.test{}", manifest::URL.trim_start_matches("https://github.com"))
}
impl Bench {
    fn new() -> Self {
        Self::with_bundled(program(BUNDLED, BUNDLED, Quirk::None))
    }
    fn with_bundled(bundled: Vec<u8>) -> Self {
        let random = ring::rand::SystemRandom::new();
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("resources").join(packs::windows_packs::CODEX_BUNDLED_ENTRY);
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        fs::write(&bin, &bundled).unwrap();
        runnable(&bin);
        fs::create_dir_all(dir.path().join("profile")).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let site = Arc::new(Site::default());
        let served = site.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let site = served.clone();
                std::thread::spawn(move || serve(stream, &site));
            }
        });
        let owner = Ed25519KeyPair::from_pkcs8(Ed25519KeyPair::generate_pkcs8(&random).unwrap().as_ref()).unwrap();
        let document = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &random).unwrap();
        let npm = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, document.as_ref(), &random).unwrap();
        Self { dir, port, site, owner, npm, signed_programs: vec![], bundled }
    }
    fn root(&self, name: &str) -> PathBuf {
        self.dir.path().join("profile").join(name)
    }
    fn pointer(&self, which: &str) -> PathBuf {
        self.root(&format!("runtime-packs/{which}-{PACK}.json"))
    }
    fn payload(&self, release: &Release) -> PathBuf {
        self.root(&format!("runtime-packs/payloads/{PACK}-r{}", release.revision))
    }

    // Publishing.
    fn answer(&self, path: &str, answer: Answer) {
        self.site.answers.lock().unwrap().insert(path.into(), answer);
    }
    fn list(&self, revision: u64, release: &Release) -> Value {
        let row = json!({"file":"bin/codex.exe","sizeBytes":release.program.len(),"sha256":sha256(&release.program)});
        let descriptor = json!({
            "format":"codevalanche-runtime-pack/v1","packId":PACK,"engine":"OpenAI Codex CLI","engineVersion":release.version,
            "packRevision":release.revision,"os":["windows"],"arch":["x64"],"accelerators":["cpu"],"artifactFormats":["native-cli"],
            "operations":["codex"],"protocolVersions":[1],"entrypoint":"bin/codex.exe","payload":[row],
        })
        .to_string();
        let sha512 = B64.encode(Sha512::digest(&release.archive));
        let named = format!("{}-win32-x64", release.version);
        let statement = format!("@openai/codex@{named}:sha512-{sha512}");
        let npm = self.npm.sign(&ring::rand::SystemRandom::new(), statement.as_bytes()).unwrap();
        let time = |hours: i64| (chrono::Utc::now() + chrono::Duration::hours(hours)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        json!({
            "schema":"codevalanche.harness-manifest@1","revision":revision,"generatedAt":time(-1),"expiresAt":time(720),"channel":"recommended",
            "npmPins":{"schema":"codevalanche.cli-update.qualified-pins@1","generated":"2026-12-23","packages":[]},
            "codexPack":{"cliVersion":release.version,"descriptorSha256":sha256(descriptor.as_bytes()),"descriptor":descriptor,
                "executableSha256":sha256(&release.program),
                "archive":{"sizeBytes":release.archive.len(),"sha256":sha256(&release.archive),"sha512":sha512},
                "publisher":{"version":named,"npmSignature":B64.encode(npm.as_ref()),"thumbprintSha256":"ab".repeat(32)}},
        })
    }
    fn sign(key: &Ed25519KeyPair, list: &str) -> Vec<u8> {
        format!("{}\n", B64.encode(key.sign(format!("codevalanche.harness-manifest@1\n{list}").as_bytes()).as_ref())).into_bytes()
    }
    fn publish_list(&self, list: &Value) {
        let text = list.to_string();
        self.answer(&format!("{}.sig", list_url()), Answer::whole(Self::sign(&self.owner, &text)));
        self.answer(&list_url(), Answer::whole(text.into_bytes()));
    }
    fn publish(&mut self, revision: u64, release: &Release) {
        self.signed_programs.push(sha256(&release.program));
        self.publish_list(&self.list(revision, release));
        self.answer(&release.url(), Answer::whole(release.archive.clone()));
    }
    /// The first byte of every request for this release's archive, then forgets them.
    fn asked_for(&self, release: &Release) -> Vec<u64> {
        let mut asked = self.site.asked.lock().unwrap();
        let found = asked.iter().filter(|(path, _)| *path == release.url()).map(|(_, start)| *start).collect();
        asked.clear();
        found
    }

    // Starts of the app.
    fn spawn(&self, what: &str, more: Value) -> Child {
        let pem = |key: &Ed25519KeyPair| {
            let mut spki = vec![0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
            spki.extend_from_slice(key.public_key().as_ref());
            format!("-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n", B64.encode(spki))
        };
        let mut npm = B64.decode("MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE").unwrap();
        npm.pop();
        npm.extend_from_slice(self.npm.public_key().as_ref());
        let mut step = json!({
            "do":what,"port":self.port,"manifestKeys":[pem(&self.owner)],"npmKey":B64.encode(npm),
            "signedPrograms":self.signed_programs,"bundledSha256":sha256(&self.bundled),"inUse":[],"endsBefore":"",
        });
        step.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        fs::write(self.dir.path().join(STEP), step.to_string()).unwrap();
        let _ = fs::remove_file(self.dir.path().join("engine-update-report.json"));
        let name = module_path!().split_once("::").unwrap().1;
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &format!("{name}::one_start_of_the_app"), "--nocapture", "--test-threads=1"])
            .current_dir(self.dir.path())
            .stdout(Stdio::null())
            .spawn()
            .unwrap()
    }
    fn step(&self, what: &str, more: Value) -> Seen {
        assert!(self.spawn(what, more).wait().unwrap().success(), "{what} did not finish");
        let report: Value = serde_json::from_slice(&fs::read(self.dir.path().join("engine-update-report.json")).unwrap()).unwrap();
        let text = |key: &str| report[key].as_str().unwrap().to_owned();
        assert_eq!(text("says"), format!("codex-cli {}", text("version")), "the program itself says the version it was chosen as");
        Seen { result: report["result"].clone(), source: text("source"), version: text("version"), damaged: !report["damaged"].is_null() }
    }
    fn start(&self) -> Seen {
        self.step("start", json!({}))
    }
    fn refresh(&self) -> Value {
        self.step("refresh", json!({})).result
    }
    fn install(&self) -> Seen {
        self.step("install", json!({}))
    }
    fn ended(&self, more: Value) -> ExitStatus {
        self.spawn("install", more).wait().unwrap()
    }
    /// The files that decide what runs, and the list held.
    fn held(&self) -> Vec<Option<Vec<u8>>> {
        ["harness-manifest/high-water.json", "harness-manifest/accepted.json", "harness-manifest/accepted.sig"]
            .iter()
            .map(|name| self.root(name))
            .chain([self.pointer("active"), self.pointer("previous")])
            .map(|path| fs::read(path).ok())
            .collect()
    }
    /// What unfinished installs left on the disk (the empty lock files aside).
    fn left_over(&self) -> Vec<String> {
        let work = self.root("runtime-packs/work");
        let mut found: Vec<String> = fs::read_dir(&work).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("canary-")).collect();
        let mut stack = vec![work.join("runtime-pack-extract")];
        stack.push(work.join("runtime-pack-downloads"));
        while let Some(dir) = stack.pop() {
            for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
                if entry.path().is_dir() { stack.push(entry.path()) } else if !entry.file_name().to_string_lossy().ends_with(".lock") { found.push(entry.path().to_string_lossy().into_owned()) }
            }
        }
        found
    }
}
fn running(result: impl Into<Value>, release: &Release) -> Seen {
    Seen { result: result.into(), source: "active-pack".into(), version: release.version.clone(), damaged: false }
}
fn bundled(result: impl Into<Value>, damaged: bool) -> Seen {
    Seen { result: result.into(), source: "bundled".into(), version: BUNDLED.into(), damaged }
}
/// A profile whose Codex already came through one update, and the next release.
fn updated_once() -> (Bench, Release, Release) {
    let mut bench = Bench::new();
    let (current, next) = (Release::new(1), Release::new(2));
    bench.publish(5, &current);
    assert_eq!(bench.refresh(), true);
    assert_eq!(bench.install(), running("installed", &current));
    (bench, current, next)
}

// ------------------------------------------------------------------ the cases

#[test]
fn a_valid_offer_runs_only_once_installed_and_keeps_the_version_before() {
    let mut bench = Bench::new();
    let (first, second) = (Release::new(1), Release::new(2));
    assert_eq!(bench.start(), bundled("started", false));
    bench.publish(5, &first);
    assert_eq!(bench.step("refresh", json!({})), bundled(true, false), "an offer alone changes nothing that runs");
    assert_eq!(bench.install(), running("installed", &first));
    assert_eq!(bench.start(), running("started", &first), "a restart keeps it");
    bench.publish(6, &second);
    assert_eq!(bench.step("refresh", json!({})), running(true, &first));
    assert_eq!(bench.install(), running("installed", &second));
    assert_eq!(bench.start(), running("started", &second));
    let before: Value = serde_json::from_slice(&fs::read(bench.pointer("previous")).unwrap()).unwrap();
    assert_eq!(before["packRevision"], first.revision);
    assert_eq!(fs::read(bench.payload(&first).join("bin/codex.exe")).unwrap(), first.program, "the version before is still whole");
    assert_eq!(bench.left_over(), Vec::<String>::new());
}

#[test]
fn an_unavailable_list_changes_neither_the_list_held_nor_what_runs() {
    let (mut bench, current, next) = updated_once();
    bench.publish(6, &next);
    let held = bench.held();
    let (list, signature) = (list_url(), format!("{}.sig", list_url()));
    let good = bench.site.answers.lock().unwrap().clone();
    let absent = Answer { status: 404, ..Answer::whole(vec![]) };
    let broken = Answer { status: 503, ..Answer::whole(b"busy".to_vec()) };
    let mut cut = good[&list].clone();
    cut.cut = cut.body.len() / 2;
    for (name, path, answer) in [("no list", &list, absent.clone()), ("server error", &list, broken), ("connection lost", &list, cut), ("no signature", &signature, absent)] {
        bench.answer(path, answer);
        assert_eq!(bench.step("refresh", json!({})), running("harness_manifest_download_failed", &current), "{name}");
        assert_eq!(bench.held(), held, "{name}");
        bench.answer(path, good[path].clone());
    }
    let nowhere = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    assert_eq!(bench.step("refresh", json!({"port":nowhere})), running("harness_manifest_download_failed", &current), "no server");
    assert_eq!(bench.held(), held);
    assert_eq!(bench.start(), running("started", &current));
    assert_eq!(bench.refresh(), true, "the same list is taken once it can be read");
}

#[test]
fn a_list_this_app_does_not_recognise_changes_neither_the_list_held_nor_what_runs() {
    let (mut bench, current, next) = updated_once();
    let stranger = Bench::new();
    let same_revision = { let mut list = bench.list(5, &next); list["generatedAt"] = json!("2026-12-01T00:00:00Z"); list };
    bench.signed_programs.push(sha256(&next.program));
    bench.answer(&next.url(), Answer::whole(next.archive.clone()));
    let held = bench.held();
    let newer = bench.list(6, &next);
    let with = |key: &str, value: Value| { let mut list = newer.clone(); list[key] = value; list };
    let refused = |name: &str, code: &str| {
        assert_eq!(bench.step("refresh", json!({})), running(code, &current), "{name}");
        assert_eq!(bench.held()[..3], held[..3], "{name}");
        // The background update that follows still knows only the old list.
        assert_eq!(bench.install(), running("installed", &current), "{name}");
        assert_eq!(bench.asked_for(&next), Vec::<u64>::new(), "{name}: nothing of it is downloaded");
    };
    let signed_elsewhere = Bench::sign(&stranger.owner, &newer.to_string());
    bench.publish_list(&newer);
    bench.answer(&format!("{}.sig", list_url()), Answer::whole(signed_elsewhere));
    refused("another signer", "harness_manifest_signature_invalid");
    // The new list beside the signature of the old one, as between two uploads.
    bench.publish_list(&bench.list(5, &current));
    bench.answer(&list_url(), Answer::whole(newer.to_string().into_bytes()));
    refused("half published", "harness_manifest_signature_invalid");
    for (name, list, code) in [
        ("unknown schema", with("schema", json!("codevalanche.harness-manifest@2")), "harness_manifest_invalid"),
        ("unknown field", with("rollback", json!(true)), "harness_manifest_invalid"),
        ("expired", with("expiresAt", json!((chrono::Utc::now() - chrono::Duration::minutes(5)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true))), "harness_manifest_expired"),
        ("older revision", bench.list(4, &next), "harness_manifest_revision_rollback"),
        ("other bytes under the held revision", same_revision, "harness_manifest_revision_conflict"),
    ] {
        bench.publish_list(&list);
        refused(name, code);
    }
}

#[test]
fn an_interrupted_download_leaves_the_running_version_and_continues_where_it_stopped() {
    let (mut bench, current, _) = updated_once();
    // Bytes that do not compress, so that the archive has a middle.
    let mut noise = vec![0u8; 600_000];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut noise).unwrap();
    let text = B64.encode(&noise);
    let next = Release::of(version(2), 1002, program(&version(2), &version(2), Quirk::Carries(&text)));
    bench.publish(6, &next);
    assert_eq!(bench.refresh(), true);
    bench.asked_for(&next);
    let whole = Answer::whole(next.archive.clone());
    let kept = || {
        let staging = bench.root(&format!("runtime-packs/work/runtime-pack-downloads/{PACK}/staging"));
        fs::read_dir(staging).into_iter().flatten().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "part")).map(|e| fs::metadata(e.path()).map(|m| m.len()).unwrap_or(0)).max().unwrap_or(0)
    };
    // The connection is lost.
    let first = next.archive.len() / 3;
    bench.answer(&next.url(), Answer { cut: first, ..whole.clone() });
    assert_eq!(bench.install(), running("503 runtime_pack_offline", &current));
    assert_eq!(kept(), first as u64);
    assert_eq!(bench.start(), running("started", &current));
    // The app is killed while it downloads the rest.
    let second = next.archive.len() * 2 / 3;
    bench.answer(&next.url(), Answer { cut: second, stalls: true, ..whole.clone() });
    let mut app = bench.spawn("install", json!({}));
    let deadline = Instant::now() + Duration::from_secs(60);
    while kept() < second as u64 {
        assert!(Instant::now() < deadline, "the download continues");
        std::thread::park_timeout(Duration::from_millis(5));
    }
    app.kill().unwrap();
    app.wait().unwrap();
    assert_eq!(bench.start(), running("started", &current));
    // The next one asks only for what is missing.
    bench.answer(&next.url(), whole);
    assert_eq!(bench.install(), running("installed", &next));
    assert_eq!(bench.asked_for(&next), [0, first as u64, second as u64]);
    assert_eq!(bench.start(), running("started", &next));
    // Half of a version that a later one replaces does not stay on the disk.
    let (skipped, latest) = (Release::new(3), Release::new(4));
    bench.publish(7, &skipped);
    bench.answer(&skipped.url(), Answer { cut: 100, ..Answer::whole(skipped.archive.clone()) });
    assert_eq!(bench.refresh(), true);
    assert_eq!(bench.install(), running("503 runtime_pack_offline", &next));
    assert_eq!(bench.left_over().len(), 1);
    bench.publish(8, &latest);
    assert_eq!(bench.refresh(), true);
    assert_eq!(bench.install(), running("installed", &latest));
    assert_eq!(bench.left_over(), Vec::<String>::new());
}

#[test]
fn bytes_that_are_not_the_signed_ones_are_never_activated() {
    let (mut bench, current, next) = updated_once();
    bench.publish(6, &next);
    assert_eq!(bench.refresh(), true);
    let held = bench.held();
    let mut other = next.archive.clone();
    let middle = other.len() / 2;
    other[middle] ^= 1;
    let short = next.archive[..middle].to_vec();
    let refused = |bench: &Bench, name: &str, code: &str| {
        assert_eq!(bench.install(), running(code, &current), "{name}");
        assert_eq!(bench.held()[3..], held[3..], "{name}");
        assert!(!bench.payload(&next).exists(), "{name}");
        // Only the last refused download is kept, to be looked at.
        let left = bench.left_over();
        assert!(left.len() <= 1 && left.iter().all(|file| file.contains(".part.rejected-")), "{name}: {left:?}");
        assert_eq!(bench.start(), running("started", &current), "{name}");
    };
    for (name, bytes) in [("one byte differs", other.clone()), ("again", other), ("shorter than signed", short.clone())] {
        bench.answer(&next.url(), Answer::whole(bytes));
        refused(&bench, name, "503 archive_invalid");
    }
    bench.answer(&next.url(), Answer::whole(next.archive.clone()));

    // A signed archive that does not hold the signed program.
    let offer = |bench: &mut Bench, revision: u64, release: &Release| {
        bench.publish(revision, release);
        assert_eq!(bench.refresh(), true);
        bench.asked_for(release);
    };
    offer(&mut bench, 7, &Release { archive: archive(b"another program"), ..next.clone() });
    refused(&bench, "another program inside", "503 payload_invalid");
    offer(&mut bench, 8, &Release { archive: short, ..next.clone() });
    refused(&bench, "a cut archive", "503 extraction_failed");
    // Neither npm nor the publisher vouches for it.
    let mut list = bench.list(9, &next);
    list["codexPack"]["publisher"]["npmSignature"] = json!(B64.encode(b"no signature"));
    bench.publish_list(&list);
    assert_eq!(bench.refresh(), true);
    bench.asked_for(&next);
    refused(&bench, "npm did not sign it", "503 publisher_invalid");
    assert_eq!(bench.asked_for(&next), Vec::<u64>::new(), "refused before the download");
    offer(&mut bench, 10, &next);
    bench.signed_programs = vec![sha256(&current.program)];
    refused(&bench, "the program carries no publisher signature", "503 publisher_invalid");
    // The right bytes still install after all of that.
    bench.signed_programs.push(sha256(&next.program));
    assert_eq!(bench.install(), running("installed", &next));
    assert_eq!(bench.left_over(), Vec::<String>::new());
}

#[test]
fn a_version_that_does_not_start_is_not_activated() {
    let (mut bench, current, next) = updated_once();
    let says_another = program(&next.version, &version(7), Quirk::None);
    let never_answers = program(&next.version, &next.version, Quirk::NoServer);
    let held = bench.held();
    let told = bench.dir.path().join(TRIAL);
    for (n, (name, code, step, why)) in [("another version", says_another, "version", "version_mismatch"), ("no app-server", never_answers, "initialize", "codex_metadata_")].into_iter().enumerate() {
        bench.publish(6 + n as u64, &Release::of(next.version.clone(), next.revision, code));
        assert_eq!(bench.refresh(), true);
        assert_eq!(bench.install(), running("503 canary_failed", &current), "{name}");
        let failure: Value = serde_json::from_slice(&fs::read(&told).unwrap()).unwrap();
        assert!(failure[0] == step && failure[1].as_str().unwrap().starts_with(why), "{name}: {failure}");
        fs::remove_file(&told).unwrap();
        assert_eq!(bench.held()[3..], held[3..], "{name}");
        assert!(!bench.payload(&next).exists(), "{name}");
        assert_eq!(bench.start(), running("started", &current), "{name}");
    }
    // The corrected build of the same version installs.
    bench.publish(8, &next);
    assert_eq!(bench.refresh(), true);
    assert_eq!(bench.install(), running("installed", &next));
    assert!(!told.exists(), "a trial that passed tells nothing");
}

/// The app ends at each point of the activation. The next start runs a whole
/// version, the old one until the last write and the new one after it, and the
/// next update finishes the work and leaves nothing behind.
#[test]
fn a_crash_at_any_step_of_the_activation_leaves_a_whole_version_running() {
    let release = Release::new(2);
    let folder = format!("{PACK}-r{}", release.revision);
    let (list, signature) = (format!("{folder}.manifest.json"), format!("{folder}.manifest.json.sig"));
    let (previous, active) = (format!("previous-{PACK}.json"), format!("active-{PACK}.json"));
    for (point, activated) in [("trial start", false), ("swap", false), (&list, false), (&signature, false), (&previous, false), (&active, false), ("answer", true)] {
        let (mut bench, current, mut next) = updated_once();
        let killed = point == "trial start";
        if killed {
            // The trial start kills the app that made it, once.
            let mark = bench.dir.path().join("killed");
            next = Release::of(next.version.clone(), next.revision, program(&next.version, &next.version, Quirk::KillsTheApp(&mark)));
        }
        bench.publish(6, &next);
        assert_eq!(bench.refresh(), true);
        let status = bench.ended(if killed { json!({}) } else { json!({"endsBefore":point}) });
        // A killed process has no exit status on Linux; on Windows taskkill gives it 1.
        let end = if killed { cfg!(windows).then_some(1) } else { Some(ENDED) };
        assert_eq!(status.code(), end, "{point}: the app really ended there");
        assert_eq!(bench.start(), running("started", if activated { &next } else { &current }), "{point}");
        assert_eq!(bench.install(), running("installed", &next), "{point}");
        assert_eq!(bench.start(), running("started", &next), "{point}");
        assert_eq!(bench.left_over(), Vec::<String>::new(), "{point}");
    }
}

/// Installing the version already active, under a newer list, writes its two
/// proof files again. Ending between them must not take the version away.
#[test]
fn a_crash_while_reinstalling_the_active_version_keeps_it() {
    let (mut bench, current, _) = updated_once();
    bench.publish(6, &current);
    assert_eq!(bench.refresh(), true);
    let status = bench.ended(json!({"endsBefore":format!("{PACK}-r{}.manifest.json.sig", current.revision)}));
    assert_eq!(bench.start(), running("started", &current));
    // Either it ended there, or there was nothing to write.
    assert!([Some(ENDED), Some(0)].contains(&status.code()));
}

/// What the app offers as a way back: the Codex it ships. A damaged download is
/// not run and not patched over; the bundled one runs, and an install repairs it.
#[test]
fn a_damaged_update_gives_way_to_the_bundled_version_until_it_is_installed_again() {
    let (mut bench, _, next) = updated_once();
    bench.publish(6, &next);
    assert_eq!(bench.refresh(), true);
    assert_eq!(bench.install(), running("installed", &next));
    let (active, pointer) = (bench.payload(&next).join("bin/codex.exe"), bench.pointer("active"));
    let proof = PathBuf::from(format!("{}.manifest.json", bench.payload(&next).display()));
    let good = fs::read(&pointer).unwrap();
    let mut other = next.program.clone();
    *other.last_mut().unwrap() = b' ';
    for (name, path, bytes) in [
        ("one byte differs", &active, Some(other)),
        ("cut short", &active, Some(next.program[..20].to_vec())),
        ("program gone", &active, None),
        ("proof gone", &proof, None),
        ("torn activation file", &pointer, Some(good[..good.len() / 2].to_vec())),
    ] {
        match bytes {
            Some(bytes) => fs::write(path, bytes).unwrap(),
            None => fs::remove_file(path).unwrap(),
        }
        assert_eq!(bench.start(), bundled("started", true), "{name}");
        assert_eq!(bench.install(), running("installed", &next), "{name}: repaired");
        assert_eq!(bench.start(), running("started", &next), "{name}");
    }
}

/// A list cannot take the app back to an earlier Codex, even a correctly signed one.
#[test]
fn a_newer_list_with_an_earlier_codex_is_refused() {
    let (mut bench, current, next) = updated_once();
    bench.publish(6, &next);
    assert_eq!(bench.refresh(), true);
    assert_eq!(bench.install(), running("installed", &next));
    bench.publish(7, &current);
    assert_eq!(bench.refresh(), true);
    assert_eq!(bench.install(), running("503 rollback_refused", &next));
    assert_eq!(bench.start(), running("started", &next));
    let unsupported = Release::of("0.1.0".into(), 2000, program("0.1.0", "0.1.0", Quirk::None));
    bench.publish(8, &unsupported);
    assert_eq!(bench.refresh(), true);
    bench.asked_for(&unsupported);
    assert_eq!(bench.install(), running("503 rollback_refused", &next));
    assert_eq!(bench.asked_for(&unsupported), Vec::<u64>::new(), "refused before the download");
}

/// Other bytes under the revision already running are refused too, however they are signed.
#[test]
fn another_build_under_the_active_revision_is_refused() {
    let (mut bench, current, next) = updated_once();
    let fork = Release::of(next.version.clone(), current.revision, next.program.clone());
    bench.publish(6, &fork);
    assert_eq!(bench.refresh(), true);
    let held = bench.held();
    bench.asked_for(&fork);
    assert_eq!(bench.install(), running("503 rollback_refused", &current));
    assert_eq!(bench.held()[3..], held[3..], "what is active stays the same");
    assert_eq!(fs::read(bench.payload(&current).join("bin/codex.exe")).unwrap(), current.program);
    assert_eq!(bench.asked_for(&fork), Vec::<u64>::new(), "refused before the download");
    assert_eq!(bench.start(), running("started", &current));
}

/// Only the two approved packs can be asked for; no other name reaches a path or a download.
#[test]
fn a_pack_this_app_does_not_know_is_refused_before_any_file_or_download() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(dir.path().join("profile"), BTreeMap::new(), 1_700_000_000_000, Arc::new(Local(0)), Arc::new(NoSecrets)).unwrap();
    for id in ["unknown-pack", "x/../../../outside", ""] {
        let body = json!({"action":"install","packId":id});
        let response = super::RuntimePackService::new().handle(&ctx, &Request::new("POST", "/api/codevalanche-desktop/runtime-packs", body));
        let answer: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!((response.status, answer["error"].as_str().unwrap()), (400, "runtime_pack_not_approved"), "{id}");
    }
    assert!(!ctx.user_data.join("runtime-packs").exists());
}

/// The same path with two real Codex programs: the bundled version named by
/// `FN3_REAL_CODEX_BEFORE` and a newer one by `FN3_REAL_CODEX`, both without an
/// account. Each says its own version and passes the app's own trial start.
#[test]
fn two_real_codex_versions_install_and_give_way() {
    let named = |name: &str| std::env::var_os(name).map(|path| fs::read(path).unwrap());
    let (Some(newer), Some(shipped)) = (named("FN3_REAL_CODEX"), named("FN3_REAL_CODEX_BEFORE")) else {
        eprintln!("FN3_REAL_CODEX and FN3_REAL_CODEX_BEFORE are not set: name two Codex executables to run this test");
        return;
    };
    let mut bench = Bench::with_bundled(shipped);
    let said = Command::new(std::env::var_os("FN3_REAL_CODEX").unwrap()).arg("--version").output().unwrap().stdout;
    let version = String::from_utf8(said).unwrap().trim().trim_start_matches("codex-cli ").to_owned();
    let release = Release::of(version, 1001, newer);
    assert_eq!(bench.start(), bundled("started", false));
    bench.publish(5, &release);
    assert_eq!(bench.refresh(), true);
    bench.answer(&release.url(), Answer { cut: release.archive.len() / 2, ..Answer::whole(release.archive.clone()) });
    assert_eq!(bench.install(), bundled("503 runtime_pack_offline", false));
    bench.answer(&release.url(), Answer::whole(release.archive.clone()));
    assert_eq!(bench.install(), running("installed", &release));
    assert_eq!(bench.start(), running("started", &release));
    let program = bench.payload(&release).join("bin/codex.exe");
    fs::OpenOptions::new().append(true).open(&program).unwrap().write_all(b"x").unwrap();
    assert_eq!(bench.start(), bundled("started", true));
    assert_eq!(bench.install(), running("installed", &release));
}

/// One program kept open, asked which version it is.
struct Open(Child, BufReader<std::process::ChildStdout>);
impl Open {
    fn new(path: &Path) -> Self {
        let mut child = Command::new(path).arg("app-server").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let out = BufReader::new(child.stdout.take().unwrap());
        Self(child, out)
    }
    fn asked(&mut self) -> String {
        self.0.stdin.as_mut().unwrap().write_all(b"{\"id\":2,\"method\":\"model/list\"}\n").unwrap();
        let mut line = String::new();
        self.1.read_line(&mut line).unwrap();
        serde_json::from_str::<Value>(&line).unwrap()["result"]["data"][0]["id"].as_str().unwrap().to_owned()
    }
}
impl Drop for Open {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn a_request_in_progress_keeps_its_version_and_holds_the_change_back() {
    let (mut bench, current, next) = updated_once();
    let mut request = Open::new(&bench.payload(&current).join("bin/codex.exe"));
    let answers = format!("codex-{}", current.version);
    assert_eq!(request.asked(), answers);
    bench.publish(6, &next);
    assert_eq!(bench.refresh(), true);
    let held = bench.held();
    bench.asked_for(&next);
    // It runs when the update is asked for.
    assert_eq!(bench.step("install", json!({"inUse":[true]})), running("409 cli_update_cli_in_use", &current));
    assert_eq!(bench.asked_for(&next), Vec::<u64>::new(), "not even downloaded");
    // It started while the update was downloading.
    assert_eq!(bench.step("install", json!({"inUse":[false, true]})), running("409 cli_update_cli_in_use", &current));
    assert_eq!(bench.held(), held);
    assert_eq!(request.asked(), answers);
    assert_eq!(bench.start(), running("started", &current));
    assert_eq!(bench.asked_for(&next), [0]);
    // Idle: the version waiting is activated without a second download.
    assert_eq!(bench.install(), running("installed", &next));
    assert_eq!(bench.asked_for(&next), Vec::<u64>::new());
    assert_eq!(request.asked(), answers, "what already runs is not replaced under it");
    assert_eq!(fs::read(bench.payload(&current).join("bin/codex.exe")).unwrap(), current.program);
}
