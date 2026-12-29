//! How to start the person's own Gemini or Kimi CLI. Nothing here ships or
//! downloads a runtime: a CLI that is a JavaScript package entry runs on the
//! `node` the person has on `PATH`, and one that is a program runs as itself.
//! No credential is read.
//!
//! The resolution order is Node's (`resolveCodevalancheDesktopGeminiCliExecutable`):
//! `CODEVALANCHE_<ID>_CLI_PATH`, then the npm global launcher, then `PATH`.
use crate::{trim_ecma, Context};
use std::path::{Path, PathBuf};

/// What to spawn: `program` followed by `prefix_args`, then the caller's own arguments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CliLaunch {
    pub program: PathBuf,
    pub prefix_args: Vec<String>,
}

use codevalanche_platform::launch::usable;

fn on_path(ctx: &Context, command: &str) -> Option<PathBuf> {
    codevalanche_platform::launch::on_path(|key| ctx.env(key), command)
}

/// The `node` the person runs, found on `PATH`; never one the app carries.
pub fn user_node(ctx: &Context) -> Option<PathBuf> {
    on_path(ctx, codevalanche_platform::executable!("node")).or_else(|| on_path(ctx, "node"))
}

/// What the person named in `CODEVALANCHE_<ID>_CLI_PATH`.
fn named<'a>(ctx: &'a Context, cli_id: &str) -> Option<&'a str> {
    ctx.env(&format!("CODEVALANCHE_{}_CLI_PATH", cli_id.to_ascii_uppercase())).map(trim_ecma).filter(|value| !value.is_empty())
}
/// The person named a program and it is not there.
pub(super) fn named_and_missing(ctx: &Context, cli_id: &str) -> bool {
    named(ctx, cli_id).is_some() && executable(ctx, cli_id).is_none()
}

/// The CLI's file in Node's order. An override that names nothing stays unresolved:
/// the person pointed at a file, and no other is chosen in its place.
fn executable(ctx: &Context, cli_id: &str) -> Option<PathBuf> {
    if let Some(configured) = named(ctx, cli_id) {
        let configured_path = PathBuf::from(configured);
        return if configured_path.is_absolute() {
            usable(&configured_path).then_some(configured_path)
        } else {
            on_path(ctx, configured)
        };
    }
    codevalanche_platform::launch::npm_global(|key| ctx.env(key).map(trim_ecma), cli_id)
        .or_else(|| on_path(ctx, cli_id))
}

fn javascript(path: &Path) -> bool {
    path.extension().and_then(|extension| extension.to_str()).is_some_and(|extension| ["js", "mjs", "cjs"].contains(&extension.to_ascii_lowercase().as_str()))
}

/// How to start `cli_id` (`"gemini"` or `"kimi"`), or `None` when it is not installed
/// or is a JavaScript entry and the person has no `node`. A JavaScript entry the person
/// pointed at runs on their `node`; anything else (a native program, npm's launcher link
/// or Windows shim) runs as itself, exactly as their terminal would start it.
pub fn official_cli_launch(ctx: &Context, cli_id: &str) -> Option<CliLaunch> {
    if !["gemini", "kimi"].contains(&cli_id) {
        return None;
    }
    let found = executable(ctx, cli_id)?;
    if javascript(&found) {
        return Some(CliLaunch { program: user_node(ctx)?, prefix_args: vec![found.to_string_lossy().into_owned()] });
    }
    Some(CliLaunch { program: found, prefix_args: vec![] })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::BTreeMap, sync::Arc};
    struct NoCustody;
    impl crate::SecretCustody for NoCustody {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err(String::new())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err(String::new())
        }
    }
    fn context(root: &Path, env: &[(&str, String)]) -> Context {
        let env: BTreeMap<String, String> = env.iter().map(|(k, v)| ((*k).to_owned(), v.clone())).collect();
        let transport = crate::transport::NativeTransport::from_environment(&env).unwrap();
        Context::new(root.join("profile"), env, 0, Arc::new(transport), Arc::new(NoCustody)).unwrap()
    }
    fn file(path: &Path, text: &str) -> PathBuf {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
        path.to_path_buf()
    }
    fn text(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    #[cfg(unix)]
    #[test]
    fn the_override_then_the_npm_global_then_path_and_never_an_app_node() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let node = file(&root.join("usr/bin/node"), "#!/bin/sh\n");
        let on_path = file(&root.join("usr/bin/gemini"), "#!/bin/sh\n");
        let path = text(&root.join("usr/bin"));
        // PATH alone: the program itself.
        let ctx = context(&root, &[("PATH", path.clone())]);
        assert_eq!(official_cli_launch(&ctx, "gemini"), Some(CliLaunch { program: on_path.clone(), prefix_args: vec![] }));
        assert_eq!(official_cli_launch(&ctx, "kimi"), None);
        assert_eq!(official_cli_launch(&ctx, "codex"), None);
        // The npm global launcher: it runs as itself, as the person's terminal would.
        let prefix = root.join("npm-prefix");
        let package = prefix.join("lib/node_modules/@google/gemini-cli");
        file(&package.join("package.json"), r#"{"name":"@google/gemini-cli","version":"0.1.0","bin":{"gemini":"dist/index.js"}}"#);
        let entry = file(&package.join("dist/index.js"), "console.log(1)");
        std::fs::create_dir_all(prefix.join("bin")).unwrap();
        std::os::unix::fs::symlink(&entry, prefix.join("bin/gemini")).unwrap();
        let ctx = context(&root, &[("PATH", path.clone()), ("npm_config_prefix", text(&prefix))]);
        assert_eq!(official_cli_launch(&ctx, "gemini"), Some(CliLaunch { program: prefix.join("bin/gemini"), prefix_args: vec![] }));
        // The override wins over both, and an override that names nothing is not replaced.
        let own = file(&root.join("own/gemini"), "#!/bin/sh\n");
        let ctx = context(&root, &[("PATH", path.clone()), ("npm_config_prefix", text(&prefix)), ("CODEVALANCHE_GEMINI_CLI_PATH", text(&own))]);
        assert_eq!(official_cli_launch(&ctx, "gemini"), Some(CliLaunch { program: own, prefix_args: vec![] }));
        let ctx = context(&root, &[("PATH", path.clone()), ("CODEVALANCHE_GEMINI_CLI_PATH", text(&root.join("missing/gemini")))]);
        assert_eq!(official_cli_launch(&ctx, "gemini"), None);
        // A relative override is looked up on PATH.
        let ctx = context(&root, &[("PATH", path.clone()), ("CODEVALANCHE_GEMINI_CLI_PATH", "gemini".into())]);
        assert_eq!(official_cli_launch(&ctx, "gemini"), Some(CliLaunch { program: on_path, prefix_args: vec![] }));
        // A JavaScript entry without a node of the person's own is not launched, and no app-carried node stands in.
        let bundled = file(&root.join("app/node"), "#!/bin/sh\n");
        let js = file(&root.join("own/kimi.js"), "console.log(1)");
        let ctx = context(&root, &[("PATH", text(&root.join("empty"))), ("CODEVALANCHE_KIMI_CLI_PATH", text(&js)), ("CODEVALANCHE_DESKTOP_NODE_EXECUTABLE", text(&bundled))]);
        assert_eq!(official_cli_launch(&ctx, "kimi"), None);
        let ctx = context(&root, &[("PATH", path), ("CODEVALANCHE_KIMI_CLI_PATH", text(&js))]);
        assert_eq!(official_cli_launch(&ctx, "kimi"), Some(CliLaunch { program: node, prefix_args: vec![text(&js)] }));
    }

}
