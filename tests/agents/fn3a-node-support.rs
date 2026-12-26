//! Test-only Node locator. CI may supply an explicit exact-version runtime.
use std::{path::PathBuf, process::Command, sync::OnceLock};
#[allow(dead_code)]
pub fn native_binary(directory: &std::path::Path, name: &str) -> PathBuf {
    let preferred = directory.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
    let alternate = directory.join(if cfg!(windows) {
        name.to_string()
    } else {
        format!("{name}.exe")
    });
    if preferred.is_file() || !alternate.is_file() {
        preferred
    } else {
        alternate
    }
}
pub fn node_path() -> PathBuf {
    static NODE: OnceLock<PathBuf> = OnceLock::new();
    NODE.get_or_init(|| {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let local = root.join(".fn3a-tools/node-v24.24.0-win-x64/node.exe");
        let candidate = std::env::var_os("FN3A_NODE")
            .or_else(|| std::env::var_os("FN3A_NODE_EXE"))
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                if local.is_file() {
                    local
                } else {
                    PathBuf::from("node")
                }
            });
        let mut command = Command::new(&candidate);
        command.arg("--version");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let output = command.output().unwrap_or_else(|error| {
            panic!("Node 24.24.0 required; set FN3A_NODE or FN3A_NODE_EXE: {error}")
        });
        assert!(output.status.success(), "Node runtime version probe failed");
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            "v24.24.0",
            "FN-3a differential tests require exact Node 24.24.0"
        );
        candidate
    })
    .clone()
}
