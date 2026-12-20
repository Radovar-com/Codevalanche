//! Shared input contract for the two F7 R3 test processes.
use serde_json::Value;
use std::{fs, path::PathBuf};

pub struct R3 {
    pub manifest: Value,
    pub root: PathBuf,
    pub witness: PathBuf,
}

impl R3 {
    pub fn open() -> Self {
        let manifest: Value = serde_json::from_slice(
            &fs::read(std::env::var_os("F7_R3_MANIFEST").expect("R3 manifest path")).unwrap(),
        )
        .unwrap();
        assert_eq!(manifest["assignedTo"], "Sol14");
        assert_eq!(
            manifest["product"],
            "e533718bb6aed52859a8335769a9819697dd7536"
        );
        assert_eq!(
            manifest["fixtureCommit"],
            "7607a8bb02d78c61acca8a3c9576e5daa8538f1c"
        );
        assert_eq!(manifest["syntheticAccountId"], "acct-a");
        assert_eq!(manifest["appTranscriptMessages"], 2);
        assert_eq!(manifest["firstTurn"]["model"], "gpt-5.5");
        assert_eq!(manifest["firstTurn"]["permission"], ":read-only");
        let root = PathBuf::from(manifest["root"].as_str().unwrap());
        assert_eq!(manifest["writableScope"].as_str(), root.to_str());
        assert!(root.is_absolute() && fs::symlink_metadata(&root).unwrap().is_dir());
        assert_eq!(
            root.parent().and_then(|p| p.file_name()).unwrap(),
            "f7-m14-reprovision-writable",
        );
        assert_eq!(
            manifest["ownApplicationHome"].as_str(),
            root.join("app/providers/codex-subscription").to_str()
        );
        assert_eq!(
            manifest["syntheticTerminalHome"].as_str(),
            root.join("terminal/.codex").to_str()
        );
        let witness =
            PathBuf::from(std::env::var_os("F7_R3_WITNESS").expect("R3 witness directory"));
        assert!(witness.is_absolute() && witness.is_dir());
        assert!(!fs::canonicalize(&witness)
            .unwrap()
            .starts_with(fs::canonicalize(&root).unwrap()));
        Self {
            manifest,
            root,
            witness,
        }
    }
}
