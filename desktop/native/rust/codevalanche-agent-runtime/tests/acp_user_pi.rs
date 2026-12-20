//! L5i: Pi from the person's own install (there is no npx install from the app).
use codevalanche_agent_runtime::{
    acp_connections::{policy, verify},
    acp_setup::user_pi,
};
use serde_json::json;
use std::{collections::BTreeMap, path::Path};

fn executable(path: &Path) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}
fn package(folder: &Path, version: &str) -> std::path::PathBuf {
    std::fs::create_dir_all(folder.join("dist")).unwrap();
    std::fs::write(folder.join("package.json"), json!({"name":"@earendil-works/pi-coding-agent","version":version,"bin":{"pi":"dist/cli.js"}}).to_string()).unwrap();
    // npm makes a package's bin script executable; the global link points at it.
    executable(&folder.join("dist/cli.js"));
    folder.join("dist/cli.js")
}
fn env(bin: &Path) -> BTreeMap<String, String> {
    [("PATH".to_owned(), bin.to_string_lossy().into_owned())].into()
}

#[cfg(unix)]
#[test]
fn a_global_install_is_found_pinned_and_run_on_the_persons_node() {
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let bin = base.join("bin");
    executable(&bin.join("node"));
    let script = package(&base.join("lib/node_modules/@earendil-works/pi-coding-agent"), "1.3.0");
    std::os::unix::fs::symlink(&script, bin.join("pi")).unwrap();
    let found = user_pi::locate(&env(&bin)).expect("found");
    assert_eq!(found.node, bin.join("node"));
    assert_eq!(found.script, std::fs::canonicalize(&script).unwrap());

    let installation = user_pi::installation(&found).unwrap();
    assert_eq!(installation["distribution"], "user");
    assert_eq!(installation["integrity"], "user_install");
    assert_eq!(installation["source"], format!("{}@1.3.0", policy::PI_NAME));
    assert_eq!(installation["version"], "1.3.0");
    assert_eq!(installation["command"], bin.join("node").to_string_lossy().as_ref());
    assert_eq!(installation["args"][0], found.script.to_string_lossy().as_ref());
    // n10 NATIV (Pi V3 N2): Pi loads its own extensions, MCP, skills, prompt
    // templates and context files as in its CLI; only RPC mode and its own
    // "do not ask" are chosen by the app.
    let launch: Vec<&str> = installation["args"].as_array().unwrap().iter().skip(1).map(|a| a.as_str().unwrap()).collect();
    assert_eq!(launch, ["--mode", "rpc", "--no-approve"]);
    // The connection is allowed to run, and the script is re-hashed before a launch.
    assert!(policy::dedicated_artifact_allowed("dedicated:pi", Some(&installation)));
    let args: Vec<String> = installation["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap().to_owned()).collect();
    let command = installation["command"].as_str().unwrap();
    verify::assert_executable(&base.join("profile"), command, &args, Some(&installation)).unwrap();
    std::fs::write(&script, "console.log('changed')\n").unwrap();
    assert_eq!(verify::assert_executable(&base.join("profile"), command, &args, Some(&installation)), Err("acp_installation_changed"));
    // A launch that names another script is not the one pinned.
    let mut other = args.clone();
    other[0] = base.join("elsewhere.js").to_string_lossy().into_owned();
    assert_eq!(verify::assert_executable(&base.join("profile"), command, &other, Some(&installation)), Err("acp_installation_changed"));
}

#[cfg(unix)]
#[test]
fn the_version_the_person_installed_is_accepted() {
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let bin = base.join("bin");
    executable(&bin.join("node"));
    let script = package(&base.join("lib/node_modules/@earendil-works/pi-coding-agent"), "1.4.0");
    std::os::unix::fs::symlink(&script, bin.join("pi")).unwrap();
    let found = user_pi::locate(&env(&bin)).expect("any installed version is accepted");
    assert_eq!(found.version, "1.4.0");
    let installation = user_pi::installation(&found).unwrap();
    assert_eq!(installation["source"], format!("{}@1.4.0", policy::PI_NAME));
    assert!(policy::dedicated_artifact_allowed("dedicated:pi", Some(&installation)));
    let other = tempfile::tempdir().unwrap();
    assert!(user_pi::locate(&env(other.path())).is_none(), "no pi on PATH");
}

#[cfg(unix)]
#[test]
fn without_a_node_there_is_nothing_to_run_it_on() {
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let bin = base.join("bin");
    let script = package(&base.join("lib/node_modules/@earendil-works/pi-coding-agent"), "1.3.0");
    std::fs::create_dir_all(&bin).unwrap();
    std::os::unix::fs::symlink(&script, bin.join("pi")).unwrap();
    assert!(user_pi::locate(&env(&bin)).is_none());
}

#[test]
fn a_shim_beside_its_node_modules_is_found_too() {
    // The Windows layout: `pi` (or `pi.cmd`) sits in the folder that holds `node_modules`.
    let dir = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let bin = base.join("npm");
    executable(&bin.join("node"));
    executable(&bin.join("pi"));
    let script = package(&bin.join("node_modules/@earendil-works/pi-coding-agent"), "1.3.0");
    let found = user_pi::locate(&env(&bin)).expect("found");
    assert_eq!(found.script, std::fs::canonicalize(script).unwrap());
}

#[test]
fn the_earlier_npx_install_and_the_persons_own_are_the_only_allowed_shapes() {
    let package = |version: &str| format!("{}@{version}", policy::PI_NAME);
    let own = json!({"agentId":"pi","version":"1.3.0","source":package("1.3.0"),"distribution":"user","integrity":"user_install"});
    assert!(policy::dedicated_artifact_allowed("dedicated:pi", Some(&own)));
    let npx = json!({"agentId":"pi","version":"1.3.0","source":package("1.3.0"),"distribution":"npx","installScripts":"disabled"});
    assert!(policy::dedicated_artifact_allowed("dedicated:pi", Some(&npx)));
    let newer = json!({"agentId":"pi","version":"2.0.1","source":package("2.0.1"),"distribution":"user","integrity":"user_install"});
    assert!(policy::dedicated_artifact_allowed("dedicated:pi", Some(&newer)), "the person's own version is not pinned");
    for bad in [
        json!({"agentId":"pi","version":"1.3.0","source":package("1.3.0"),"distribution":"user"}),
        json!({"agentId":"pi","version":"1.3.0","source":package("1.4.0"),"distribution":"user","integrity":"user_install"}),
        json!({"agentId":"pi","version":"1.3.0","source":"other","distribution":"user","integrity":"user_install"}),
        json!({"agentId":"pi","version":"","source":package(""),"distribution":"user","integrity":"user_install"}),
        json!({"agentId":"pi","version":"1.3.0","source":package("1.3.0"),"distribution":"uvx","integrity":"user_install"}),
    ] {
        assert!(!policy::dedicated_artifact_allowed("dedicated:pi", Some(&bad)), "{bad}");
    }
}
