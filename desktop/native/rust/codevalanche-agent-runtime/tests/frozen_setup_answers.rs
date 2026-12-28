//! Setting an agent up, against the removed TypeScript setup's recorded answers: a publisher's program unpacked,
//! an npm or uv package installed, the kept connection and its steps, and what a set-up agent says about itself.
#![cfg(unix)]
#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;
#[macro_use]
#[path = "support/recorded_calls.rs"]
mod recorded_calls;

use codevalanche_agent_runtime::{
    acp_connections::{store, writer},
    acp_setup::{artifact_install, dedicated_probe, distribution, flow, package_install},
};
use frozen::Frozen;
use recorded_calls::{list, text};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    io::Read,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};

fn here(path: &Path) -> &str {
    path.to_str().unwrap()
}
/// `value` with this run's own folders and ids under their recorded names.
fn renamed(value: &Value, names: &[(String, String)]) -> Value {
    let mut said = value.to_string();
    for (from, to) in names {
        said = said.replace(from, to);
    }
    serde_json::from_str(&said).unwrap()
}
fn read_json(path: &Path) -> Value {
    std::fs::read_to_string(path).ok().map_or(Value::Null, |said| serde_json::from_str(&said).unwrap())
}

/// Every file and folder under `root`, sorted, each file with the start of its sha256.
fn tree(root: &Path, under: &str, rows: &mut Vec<Value>) {
    let mut entries: Vec<_> = std::fs::read_dir(root).unwrap().map(Result::unwrap).collect();
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for entry in entries {
        let path = format!("{under}{}", entry.file_name().to_str().unwrap());
        if entry.file_type().unwrap().is_dir() {
            rows.push(json!({"path": path, "type": "dir"}));
            tree(&entry.path(), &format!("{path}/"), rows);
        } else {
            // The record names this run's folder, so its bytes are compared as a record, not as a sum.
            let sum = (path != "installation.json").then(|| format!("{:x}", Sha256::digest(std::fs::read(entry.path()).unwrap()))[..16].to_owned());
            rows.push(json!({"path": path, "type": "file", "sha256": sum}));
        }
    }
}
/// The recorded files without the second copy of the download, which today is not kept.
fn without_the_download(rows: &Value) -> Vec<Value> {
    let mut rows: Vec<Value> = rows.as_array().into_iter().flatten().filter(|row| row["path"] != ".downloaded-artifact").cloned().collect();
    rows.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    rows
}

#[test]
fn a_publishers_program_is_unpacked_as_recorded() {
    struct Recorded<'a>(&'a Value);
    impl artifact_install::Fetch for Recorded<'_> {
        fn get(&self, _: &str) -> Result<artifact_install::Response, String> {
            use base64::Engine as _;
            let body = self.0["body"].as_str().map(|body| {
                let packed = base64::engine::general_purpose::STANDARD.decode(body).unwrap();
                let mut bytes = vec![];
                flate2::read::GzDecoder::new(packed.as_slice()).read_to_end(&mut bytes).unwrap();
                Box::new(std::io::Cursor::new(bytes)) as Box<dyn Read + Send>
            });
            Ok(artifact_install::Response { ok: self.0["ok"] == true, content_length: self.0["contentLength"].as_str().map(str::to_owned), body })
        }
    }
    let fixture = recorded!("artifact-install-node.json");
    let mut out = Frozen::default();
    for case in list(&fixture["cases"]) {
        let (name, node) = (text(&case["name"]), &case["node"]);
        let temp = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(temp.path()).unwrap();
        let root = match text(&case["rootKind"]) {
            "relative" => PathBuf::from("acp-installs"),
            "symlink" => {
                std::fs::create_dir(base.join("real")).unwrap();
                std::os::unix::fs::symlink(base.join("real"), base.join("acp-installs")).unwrap();
                base.join("acp-installs")
            }
            _ => base.join("acp-installs"),
        };
        let done = artifact_install::Artifact::from_json(&case["pin"]).map_err(str::to_owned)
            .and_then(|pin| artifact_install::install(&root, &pin, &Recorded(&case["response"])));
        let (mut files, mut kept, mut answer) = (vec![], Value::Null, Value::Null);
        match &done {
            Ok(done) => {
                let own = [(here(&done.root).to_owned(), "<ROOT>".to_owned())];
                tree(&done.root, "", &mut files);
                kept = renamed(&read_json(&done.root.join("installation.json")), &own);
                answer = renamed(&done.record, &own);
                answer["commandMode"] = json!(format!("{:o}", std::fs::metadata(&done.command).unwrap().permissions().mode() & 0o777));
            }
            Err(_) if root.is_absolute() && root.is_dir() => {
                for folder in std::fs::read_dir(&root).unwrap().map(Result::unwrap) {
                    tree(&folder.path(), "", &mut files);
                }
            }
            Err(_) => {}
        }
        files.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
        let error = done.err();
        // A failure the old setup had no word for reached the person as this one.
        let recorded = if node["other"] == true { json!("acp_initialize_failed") } else { node["error"].clone() };
        let recorded_files = if node["error"].is_null() && node["other"] != true { &node["tree"] } else { &node["tree"][0]["contents"] };
        out.row(name, &json!([recorded, node["record"], node["file"], without_the_download(recorded_files)]), &json!([error, answer, kept, files]));
    }
    out.same();
}

#[test]
fn an_agents_package_is_installed_as_recorded() {
    struct Runner<'a>(&'a Value, RefCell<Vec<Value>>);
    impl package_install::InstallRunner for Runner<'_> {
        fn run(&self, command: &package_install::InstallCommand) -> Result<i32, String> {
            self.1.borrow_mut().push(json!({"command": command.command, "args": command.args, "cwd": command.cwd, "env": command.env}));
            for (path, said) in self.0["files"].as_object().unwrap() {
                let path = command.cwd.join(path);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, text(said)).unwrap();
            }
            Ok(self.0["exit"].as_i64().unwrap() as i32)
        }
    }
    let mut out = Frozen::default();
    for case in list(&recorded!("acp-setup-node.json")["packages"]) {
        let temp = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(temp.path()).unwrap();
        let (tools, root) = (base.join("tools"), base.join("acp-installs"));
        let program = |path: PathBuf| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        for name in ["node", "npm", "uv"] {
            if case["tools"][name] == true {
                program(tools.join(name));
            }
        }
        if case["tools"]["npm"] == true {
            program(tools.join("node_modules/npm/bin/npm-cli.js"));
        }
        let source = BTreeMap::from([("PATH".to_owned(), here(&tools).to_owned()), ("SystemRoot".to_owned(), "C:\\Windows".to_owned()), ("LANG".to_owned(), "C".to_owned())]);
        let entry = &case["entry"];
        let chosen = distribution::select(entry, "linux", "x64");
        let package = package_install::Package { id: text(&entry["id"]), version: text(&entry["version"]), distribution: &chosen };
        let runner = Runner(&case["effects"], RefCell::default());
        let done = package_install::install(&root, &package, &source, &runner);
        let folders: Vec<PathBuf> = std::fs::read_dir(&root).into_iter().flatten().map(|entry| entry.unwrap().path())
            .filter(|path| path.file_name().unwrap().to_str().unwrap().starts_with(text(&entry["id"]))).collect();
        let mut names = vec![(here(&tools).to_owned(), "<tools>".to_owned())];
        names.extend(folders.first().map(|folder| (here(folder).to_owned(), "<install>".to_owned())));
        let kept = folders.first().map_or(Value::Null, |folder| read_json(&folder.join("installation.json")));
        let (error, answer) = done.map_or_else(|error| (Some(error), Value::Null), |done| (None, done.installation));
        let native = renamed(&json!([error, answer, *runner.1.borrow(), kept, folders.len()]), &names);
        out.row(text(&case["name"]), &json!([case["error"], case["result"], case["calls"], case["record"], case["folders"]]), &native);
    }
    out.same();
}

/// The setup's doors, answering as recorded and keeping what was asked.
struct Doors<'a> {
    deps: &'a Value,
    probes: Cell<usize>,
    calls: RefCell<Vec<Value>>,
}
impl Doors<'_> {
    fn installed(&self) -> Result<flow::Installed, String> {
        let install = &self.deps["install"];
        if let Some(error) = install["error"].as_str() {
            return Err(error.to_owned());
        }
        Ok(flow::Installed {
            command: text(&install["command"]).to_owned(), args: serde_json::from_value(install["args"].clone()).unwrap(),
            environment: serde_json::from_value(install["environment"].clone()).unwrap(), installation: install["installation"].clone(),
        })
    }
}
impl flow::Dependencies for Doors<'_> {
    fn platform(&self) -> (&str, &str) {
        ("linux", "x64")
    }
    fn dedicated(&self, agent_id: &str) -> Option<flow::Dedicated> {
        let agent = &self.deps["dedicated"][agent_id];
        agent.is_object().then(|| flow::Dedicated { id: text(&agent["id"]).into(), label: text(&agent["label"]).into(), protocol: text(&agent["protocol"]).into() })
    }
    fn install_dedicated(&self, agent: &flow::Dedicated, _: &Path) -> Result<flow::Installed, String> {
        self.calls.borrow_mut().push(json!({"call": "installDedicated", "agent": agent.id}));
        self.installed()
    }
    fn registry(&self) -> Option<flow::Registry> {
        self.calls.borrow_mut().push(json!({"call": "registry"}));
        let registry = &self.deps["registry"];
        registry.is_object().then(|| flow::Registry { entries: list(&registry["entries"]).clone(), revision: text(&registry["revision"]).to_owned() })
    }
    fn install(&self, entry: &Value, _: &Path) -> Result<flow::Installed, String> {
        self.calls.borrow_mut().push(json!({"call": "install", "entry": entry["id"]}));
        self.installed()
    }
    fn probe(&self, launch: &Value, home: &Path, authentication: Option<(&str, &str)>, installation: Option<&Value>) -> Result<Value, String> {
        let authentication = authentication.map(|(agent, method)| json!({"agentId": agent, "methodId": method}));
        self.calls.borrow_mut().push(json!({"call": "probe", "launch": launch, "home": home, "authentication": authentication, "installation": installation}));
        let probes = list(&self.deps["probes"]);
        let probe = &probes[self.probes.get().min(probes.len() - 1)];
        self.probes.set(self.probes.get() + 1);
        probe["error"].as_str().map_or_else(|| Ok(probe.clone()), |error| Err(error.to_owned()))
    }
}

/// The kept connections, step by step: each step's answer, the doors it went through and the file it left.
fn kept_connections(area: &str) -> Frozen {
    let mut out = Frozen::default();
    for case in list(&recorded!("acp-setup-node.json")[area]) {
        let name = text(&case["name"]);
        let temp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        let file = root.join("acp-connections.json");
        let mut seed = case["seed"].clone();
        if case["sweep"] == true {
            // Recorded only as it was left: the first connection was still being installed when the app ended.
            seed = case["file"].clone();
            for (key, value) in [("state", json!("installing")), ("revision", json!(1)), ("error", Value::Null)] {
                seed["entries"][0][key] = value;
            }
        }
        if seed.is_object() {
            std::fs::write(&file, seed.to_string()).unwrap();
        }
        let seeded = seed.to_string();
        let doors = Doors { deps: &case["deps"], probes: Cell::new(0), calls: RefCell::default() };
        let mut ids: Vec<String> = vec![];
        for (at, row) in case["steps"].as_array().into_iter().flatten().enumerate() {
            let step = &row["step"];
            let id = |said: &Value| {
                let said = said.as_str().unwrap_or_default();
                said.strip_prefix('c').and_then(|n| n.parse::<usize>().ok()).and_then(|n| ids.get(n - 1).cloned()).unwrap_or_else(|| said.to_owned())
            };
            let (reference, revision) = (id(&step["ref"]), step["revision"].as_u64().unwrap_or_default());
            let mut input = step["input"].clone();
            if input["connectionId"].is_string() {
                input["connectionId"] = json!(id(&input["connectionId"]));
            }
            let home = root.join("acp-homes").join(input["connectionId"].as_str().unwrap_or("none"));
            if step["expectHome"] == true {
                std::fs::create_dir_all(&home).unwrap();
            }
            let answer = match text(&step["op"]) {
                "create" => writer::create(&root, &input).map_err(|e| e.to_string()),
                "update" => writer::update(&root, &reference, revision, &step["change"]).map_err(|e| e.to_string()),
                "remove" => writer::remove(&root, &reference, revision).map_err(|e| e.to_string()),
                "get" => store::get(&root, &reference).map(|row| row.unwrap_or_default()).map_err(str::to_owned),
                "list" => store::list(&root).map(|rows| json!(rows.len())).map_err(str::to_owned),
                "connect" => flow::connect(&root, &input, &doors),
                "manage" => flow::manage(&root, &input, &doors),
                other => panic!("{other}"),
            };
            // A connection whose setup failed is only in the file, so new ids are read from there.
            for new in read_json(&file)["entries"].as_array().into_iter().flatten().filter_map(|entry| entry["connectionId"].as_str()) {
                if !seeded.contains(new) && !ids.iter().any(|known| known == new) {
                    ids.push(new.to_owned());
                }
            }
            let error = answer.as_ref().err().map(|error| if area == "flows" { flow::public_code(error, true) } else { error.clone() });
            let mut native = json!([answer.ok(), error]);
            let mut recorded = json!([row["result"], row["error"]]);
            if row["homeExists"].is_boolean() {
                native.as_array_mut().unwrap().push(json!(home.exists()));
                recorded.as_array_mut().unwrap().push(row["homeExists"].clone());
            }
            out.row(&format!("{name} step {}", at + 1), &recorded, &renamed(&native, &named(&ids, &root)));
        }
        if case["sweep"] == true {
            writer::sweep_interrupted(&root);
        }
        let native = json!([*doors.calls.borrow(), read_json(&file)]);
        out.row(&format!("{name} doors and file"), &json!([case["calls"].as_array().cloned().unwrap_or_default(), case["file"]]), &renamed(&native, &named(&ids, &root)));
    }
    out
}
fn named(ids: &[String], root: &Path) -> Vec<(String, String)> {
    let ids = ids.iter().enumerate().map(|(at, id)| (id.clone(), format!("<c{}>", at + 1)));
    ids.chain([(here(root).to_owned(), "<root>".to_owned())]).collect()
}
#[test]
fn a_kept_connection_changes_as_recorded() {
    kept_connections("writer").same();
}
#[test]
fn an_agent_is_connected_step_by_step_as_recorded() {
    kept_connections("flows").same();
}

/// OpenCode, Pi and Muse are played by the scripted programs beside the actor fixture.
#[test]
fn a_set_up_agent_is_read_as_recorded() {
    let built = PathBuf::from(std::env::var_os("FN3_ACTOR_FIXTURE").expect("build and set FN3_ACTOR_FIXTURE"));
    let mut out = Frozen::default();
    for case in list(&recorded!("dedicated-probe-node.json")["cases"]) {
        let agent = text(&case["agent"]);
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT")).unwrap();
        let base = std::fs::canonicalize(temp.path()).unwrap();
        let (home, program) = (base.join("home"), base.join("agent"));
        std::fs::create_dir(&home).unwrap();
        for file in list(&case["seed"]) {
            let path = home.join(text(&file["path"]));
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text(&file["content"])).unwrap();
        }
        // The script is read from beside the program, so each case gets its own name for it.
        let fixture = built.with_file_name(format!("fn3_{agent}_probe"));
        std::fs::hard_link(&fixture, &program).or_else(|_| std::fs::copy(&fixture, &program).map(|_| ())).unwrap();
        std::fs::write(base.join(format!("fn3-{agent}-script.json")), case["script"].to_string()).unwrap();
        let mut launch = case["launch"].clone();
        if case["command"] == "exits" {
            // Gone after the first line it is sent; OpenCode is sent none.
            let ends = base.join("ends");
            std::fs::write(&ends, "#!/bin/sh\nread -r line\n").unwrap();
            std::fs::set_permissions(&ends, std::fs::Permissions::from_mode(0o755)).unwrap();
            launch["command"] = json!(if agent == "opencode" { "/bin/true" } else { here(&ends) });
        } else {
            launch["command"] = json!(program);
        }
        let shown = RefCell::new(vec![]);
        let open = |url: &str, instructions: Option<&str>, _: bool| {
            shown.borrow_mut().push(json!({"url": url, "instructions": instructions}));
            case["open"]["throws"].as_str().map_or(Ok(()), |code| Err(code.to_owned()))
        };
        let (source, cancelled) = (BTreeMap::from([("PATH".to_owned(), "/usr/bin:/bin".to_owned())]), AtomicBool::new(false));
        let asked = &case["authentication"];
        let read = dedicated_probe::probe(&launch, &dedicated_probe::Input {
            home: &home, source: &source, authentication: asked.is_object().then(|| (text(&asked["agentId"]), text(&asked["methodId"]))),
            cancelled: &cancelled, open_authentication_url: (!case["open"].is_null()).then_some(&open), check_session: true,
        });
        let answer = match read {
            Ok(mut observed) => {
                let fields = observed.as_object_mut().unwrap();
                fields.remove("observedAt").unwrap();
                // Newer than the recording: the thinking levels of each model. None of these agents name any.
                assert!(fields.remove("thoughtLevels").is_none_or(|levels| levels == json!({})));
                json!({"observed": observed})
            }
            Err(error) => json!({"error": error}),
        };
        let names = [(here(&home).to_owned(), "$CWD".to_owned())];
        out.row(text(&case["name"]), &json!([case["node"], case["shown"]]), &renamed(&json!([answer, *shown.borrow()]), &names));
    }
    out.same();
}
