//! The person's own signed-in `agy` becomes a connection by itself
//! (`acp_setup::auto_antigravity`), against the scripted ACP agent copied in as
//! `agy.exe`. Needs FN3_ACP_FIXTURE (or FN3_ACTOR_FIXTURE) and FN3_TEST_ROOT.
use codevalanche_agent_runtime::acp_connections::{store, verify, writer};
use codevalanche_agent_runtime::acp_setup::auto_antigravity::{adopt, Skipped, REQUEST_ID};
use codevalanche_agent_runtime::acp_setup::flow::{Dedicated, Dependencies, Env, Fail, Installed, Registry};
use codevalanche_agent_runtime::acp_setup::probe::{probe, Input};
use codevalanche_agent_runtime::acp_setup::user_antigravity::{self, UserAntigravity};
use serde_json::{json, Value};
use std::{
    cell::Cell,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};

const LINK: &str = "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=s1";

fn fixture() -> PathBuf {
    match std::env::var_os("FN3_ACP_FIXTURE") {
        Some(path) => path.into(),
        None => PathBuf::from(std::env::var_os("FN3_ACTOR_FIXTURE").expect("build and set FN3_ACTOR_FIXTURE"))
            .with_file_name(format!("fn3_acp_agent_probe{}", std::env::consts::EXE_SUFFIX)),
    }
}

struct Pc {
    root: PathBuf,
    agy: PathBuf,
    source: Env,
    probes: Cell<usize>,
    downloads: Cell<usize>,
}
impl Pc {
    fn new(temp: &Path, signed_in: bool) -> Self {
        let bin = temp.join("agy").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let agy = bin.join(if cfg!(windows) { "agy.exe" } else { "agy" });
        std::fs::copy(fixture(), &agy).unwrap();
        let mut source: Env = std::env::vars().filter(|(k, _)| k.eq_ignore_ascii_case("SystemRoot") || k.eq_ignore_ascii_case("PATH")).collect();
        source.insert("FN3_ACP_AUTH".into(), json!([{"id":"oauth-personal","name":"Log in with Google"}]).to_string());
        if !signed_in {
            source.insert("FN3_ACP_SIGN_IN_LINK".into(), LINK.into());
        }
        std::fs::create_dir_all(temp.join("profile")).unwrap();
        Pc { root: temp.join("profile"), agy, source, probes: Cell::new(0), downloads: Cell::new(0) }
    }
    fn own(&self) -> Installed {
        Installed {
            command: self.agy.to_string_lossy().into_owned(),
            args: vec!["acp".into()],
            environment: Env::new(),
            installation: user_antigravity::installation(&UserAntigravity { command: self.agy.clone(), version: "1.5.13".into() }),
        }
    }
}
impl Dependencies for Pc {
    fn platform(&self) -> (&str, &str) {
        ("win32", "x64")
    }
    fn dedicated(&self, agent_id: &str) -> Option<Dedicated> {
        (agent_id == "antigravity").then(|| Dedicated { id: "antigravity".into(), label: "Antigravity".into(), protocol: "acp".into() })
    }
    fn install_dedicated(&self, _: &Dedicated, _: &Path) -> Result<Installed, Fail> {
        self.downloads.set(self.downloads.get() + 1);
        Ok(self.own())
    }
    fn registry(&self) -> Option<Registry> {
        None
    }
    fn install(&self, _: &Value, _: &Path) -> Result<Installed, Fail> {
        Err("acp_setup_unavailable".into())
    }
    fn probe(&self, launch: &Value, home: &Path, authentication: Option<(&str, &str)>, installation: Option<&Value>) -> Result<Value, Fail> {
        self.probes.set(self.probes.get() + 1);
        let args: Vec<String> = launch["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_owned)).collect();
        verify::assert_executable(&self.root, launch["command"].as_str().unwrap_or_default(), &args, installation)?;
        let cancelled = AtomicBool::new(false);
        probe(launch, &Input { home, source: &self.source, check_session: true, authentication, cancelled: &cancelled, open_authentication_url: None })
    }
}
fn temp() -> tempfile::TempDir {
    tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap()
}
fn rows(pc: &Pc) -> Vec<Value> {
    store::read_all(&pc.root).unwrap_or_default()
}

#[test]
fn a_signed_in_agy_on_the_pc_becomes_a_ready_connection_once_with_nothing_downloaded() {
    let dir = temp();
    let pc = Pc::new(dir.path(), true);
    let connection = adopt(&pc.root, pc.own(), &pc).unwrap().expect("connected by itself");
    let [row] = &rows(&pc)[..] else { panic!("one connection") };
    assert_eq!(row["connectionId"], connection.as_str());
    assert_eq!((&row["agentId"], &row["label"], &row["state"]), (&json!("dedicated:antigravity"), &json!("Antigravity"), &json!("initialized")));
    assert_eq!(row["probe"]["sessionCreated"], true);
    assert_eq!(row["probe"]["authenticatedMethodId"], "oauth-personal");
    assert_eq!(row["launch"]["command"], pc.agy.to_string_lossy().as_ref());
    assert_eq!(row["installation"]["distribution"], "user");
    assert_eq!(row["enabledForNewRuns"], true, "selectable in the chat agent picker");
    // The row the TS projection test reads (tests/codevalanche-connections-ai-antigravity-auto.test.mts).
    if let Some(out) = std::env::var_os("CODEVALANCHE_AUTO_ANTIGRAVITY_ROW") {
        std::fs::write(out, serde_json::to_string_pretty(row).unwrap()).unwrap();
    }
    // Asked for again (every start): nothing more happens, not even a check.
    let probes = pc.probes.get();
    assert_eq!(adopt(&pc.root, pc.own(), &pc).unwrap(), Err(Skipped::AlreadyDecided));
    assert_eq!(pc.probes.get(), probes);
    assert_eq!(rows(&pc).len(), 1);
}

#[test]
fn a_connection_the_person_removed_is_never_added_back() {
    let dir = temp();
    let pc = Pc::new(dir.path(), true);
    let connection = adopt(&pc.root, pc.own(), &pc).unwrap().unwrap();
    let revision = rows(&pc)[0]["revision"].as_u64().unwrap();
    writer::remove(&pc.root, &connection, revision).unwrap();
    assert_eq!(adopt(&pc.root, pc.own(), &pc).unwrap(), Err(Skipped::AlreadyDecided));
    assert!(store::list(&pc.root).unwrap().is_empty());
    assert!(rows(&pc).iter().all(|row| row["requestId"] == REQUEST_ID && row["detached"] == true));
}

#[test]
fn a_signed_out_agy_adds_nothing_and_leaves_connect_to_settings() {
    let dir = temp();
    let pc = Pc::new(dir.path(), false);
    assert_eq!(adopt(&pc.root, pc.own(), &pc).unwrap(), Err(Skipped::SignedOut));
    assert!(rows(&pc).is_empty());
    assert_eq!(pc.downloads.get(), 0);
}

#[test]
fn an_existing_antigravity_connection_or_a_downloaded_build_is_left_alone() {
    let dir = temp();
    let pc = Pc::new(dir.path(), true);
    writer::create(&pc.root, &json!({"requestId":"00000000-0000-4000-8000-000000000042","agentId":"dedicated:antigravity","label":"Mine","registryRevision":null})).unwrap();
    assert_eq!(adopt(&pc.root, pc.own(), &pc).unwrap(), Err(Skipped::AlreadyDecided));
    let other = temp();
    let pc = Pc::new(other.path(), true);
    let mut pinned = pc.own();
    pinned.installation = json!({"agentId":"antigravity","integrity":"verified_publisher_checksum"});
    assert_eq!(adopt(&pc.root, pinned, &pc).unwrap(), Err(Skipped::NotOwnInstall));
    assert_eq!((pc.probes.get(), pc.downloads.get()), (0, 0));
}

/// The real thing, on a PC with Antigravity installed and signed in (Maintainer's): set
/// CODEVALANCHE_REAL_AGY_PROOF to a file and the real `agy` is connected by itself
/// in a scratch profile; the stored row is written there. Skipped otherwise.
#[test]
fn the_real_signed_in_agy_on_this_pc_is_connected_by_itself_with_its_models() {
    let Some(out) = std::env::var_os("CODEVALANCHE_REAL_AGY_PROOF") else { return };
    let env: Env = std::env::vars().collect();
    let found = user_antigravity::locate(&env).expect("agy installed on this PC");
    let dir = temp();
    let mut pc = Pc::new(dir.path(), true);
    pc.agy = found.command.clone();
    pc.source = env;
    let connection = adopt(&pc.root, pc.own(), &pc).unwrap().expect("signed in with Google on this PC");
    let row = rows(&pc).into_iter().find(|r| r["connectionId"] == connection.as_str()).unwrap();
    assert_eq!(row["probe"]["sessionCreated"], true);
    assert_eq!(row["probe"]["authenticatedMethodId"], "oauth-personal");
    std::fs::write(out, serde_json::to_string_pretty(&row).unwrap()).unwrap();
}
