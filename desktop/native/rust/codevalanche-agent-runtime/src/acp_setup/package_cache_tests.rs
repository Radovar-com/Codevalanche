//! Synthetic package runner. No network, package manager or agent process.
use crate::acp_setup::{distribution::Distribution, package_install::*};
use std::path::Path;
use sha2::Digest;
use std::fs;

struct Fixture(i32);

impl InstallRunner for Fixture {
    fn run(&self, command: &InstallCommand) -> Result<i32, String> {
        let cache = Path::new(&command.env["npm_config_cache"]);
        assert_eq!(cache, command.cwd.join("cache"));
        let data = vec![3; 1024 * 1024];
        let key = format!("{:x}", sha2::Sha512::digest(&data));
        let content = cache
            .join("_cacache/content-v2/sha512")
            .join(&key[..2])
            .join(&key[2..4]);
        fs::create_dir_all(&content).unwrap();
        fs::write(content.join(&key[4..]), &data).unwrap();
        fs::write(content.join("notes.txt"), "preserve").unwrap();
        fs::write(cache.join("foreign.tmp"), "preserve").unwrap();
        let package = command.cwd.join("node_modules/fixture");
        fs::create_dir_all(&package).unwrap();
        fs::write(
            package.join("package.json"),
            br#"{"name":"fixture","version":"1","bin":"cli.js"}"#,
        )
        .unwrap();
        fs::write(package.join("cli.js"), "offline entry").unwrap();
        Ok(self.0)
    }
}

#[test]
fn disk_budget_npm_install_discards_only_its_one_shot_content() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    fs::create_dir_all(bin.join("node_modules/npm/bin")).unwrap();
    for file in ["node.exe", "npm.cmd", "node_modules/npm/bin/npm-cli.js"] {
        fs::write(bin.join(file), "never executed").unwrap();
    }
    let source = Env::from([("PATH".into(), bin.display().to_string())]);
    let distribution = Distribution::Npx {
        package: "fixture@1".into(),
        args: Vec::new(),
        env: Env::new(),
    };
    let package = Package {
        id: "fixture",
        version: "1",
        distribution: &distribution,
    };
    let root = dir.path().join("acp-installs");
    for status in [0, 1, 0, 1] {
        let result = install(&root, &package, &source, &Fixture(status));
        assert_eq!(result.is_ok(), status == 0);
    }
    let mut retained = 0;
    for item in fs::read_dir(&root).unwrap().flatten() {
        let install = item.path();
        assert_eq!(
            fs::read(install.join("node_modules/fixture/cli.js")).unwrap(),
            b"offline entry"
        );
        assert_eq!(
            fs::read(install.join("cache/foreign.tmp")).unwrap(),
            b"preserve"
        );
        let content = install.join("cache/_cacache/content-v2/sha512");
        let child = |dir: &Path| fs::read_dir(dir).unwrap().next().unwrap().unwrap().path();
        let leaf = child(&child(&content));
        assert_eq!(fs::read(leaf.join("notes.txt")).unwrap(), b"preserve");
        retained += fs::read_dir(leaf)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().len() == 124)
            .map(|e| e.metadata().unwrap().len())
            .sum::<u64>();
    }
    eprintln!("4 one-shot npm caches: {retained} payload bytes retained");
    assert_eq!(retained, 0);
}
